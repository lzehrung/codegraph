import { describe, it, expect } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  clearImportResolutionCaches,
  collectGraph,
  findReferences,
  goToDefinition,
  SymbolKind,
} from "../src/index.js";
import {
  loadNearestTsconfigFor,
  loadWorkspaceConfig,
  resolveGoImportPath,
  resolveImportSpecifier,
  resolvePathLikeModule,
  resolvePythonModule,
  resolveSpecifier,
  resolveWorkspacePackage,
} from "../src/util.js";
import { loadPhpComposerConfig } from "../src/util/resolution/php-composer.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { resolveExport, resolveModuleExports } from "../src/indexer/navigation-resolve.js";
import { getCompilationUnitPeers } from "../src/indexer/compilation-units.js";
import { createTestIndexFromFiles } from "./test-utils.js";
import { mkTmpDir, tryCreateDirectorySymlink } from "./helpers/filesystem.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";

describe("Import Resolution", () => {
  it("should resolve .js imports to .ts source files", async () => {
    const root = await mkTmpDir("dg-resolve-js-ts-");

    // Create a TypeScript file that exports a function
    const utilsContent = `export function helper() { return 42; }\n`;
    await fsp.writeFile(path.join(root, "utils.ts"), utilsContent, "utf8");

    // Create a TypeScript file that imports using .js extension (ESM style)
    const mainContent = `import { helper } from './utils.js';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.ts"), mainContent, "utf8");

    const index = await buildProjectIndex(root);

    // Find the main module
    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.ts"));
    const utilsFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("utils.ts"));

    expect(mainFile).toBeDefined();
    expect(utilsFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    expect(mainModule).toBeDefined();
    expect(mainModule!.imports.length).toBe(1);

    // The import should resolve to the .ts file, not be marked as external
    const helperImport = mainModule!.imports[0];
    expect(helperImport!.kind).toBe("named");
    expect(helperImport!.from).toBe("./utils.js");
    expect(typeof helperImport!.resolved).toBe("string");
    expect((helperImport!.resolved as string).replace(/\\/g, "/")).toBe(
      path.join(root, "utils.ts").replace(/\\/g, "/"),
    );
  });

  it("should resolve .jsx imports to .tsx source files", async () => {
    const root = await mkTmpDir("dg-resolve-jsx-tsx-");
    const buttonFile = path.join(root, "components", "Button.tsx");
    const appFile = path.join(root, "App.tsx");

    await fsp.mkdir(path.dirname(buttonFile), { recursive: true });
    await fsp.writeFile(buttonFile, "export function Button() { return null; }\n", "utf8");
    await fsp.writeFile(
      appFile,
      'import { Button } from "./components/Button.jsx";\nexport function App() { return <Button />; }\n',
      "utf8",
    );

    const resolved = await resolveSpecifier(appFile, "./components/Button.jsx", root);

    expect(resolved).toBe(buttonFile.replace(/\\/g, "/"));

    const index = await buildProjectIndex(root);
    const normalizedApp = appFile.replace(/\\/g, "/");
    const normalizedButton = buttonFile.replace(/\\/g, "/");
    const appModule = index.byFile.get(fileIdentityKey(normalizedApp));
    const buttonImport = appModule?.imports[0];

    expect(buttonImport?.from).toBe("./components/Button.jsx");
    expect(buttonImport?.resolved).toBe(normalizedButton);
  });

  it("should resolve .mjs imports to .mts source files", async () => {
    const root = await mkTmpDir("dg-resolve-mjs-mts-");

    const utilsContent = `export function helper() { return 42; }\n`;
    await fsp.writeFile(path.join(root, "utils.mts"), utilsContent, "utf8");

    const mainContent = `import { helper } from './utils.mjs';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.mts"), mainContent, "utf8");

    const index = await buildProjectIndex(root);

    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.mts"));
    const utilsFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("utils.mts"));

    expect(mainFile).toBeDefined();
    expect(utilsFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    const helperImport = mainModule!.imports[0];
    expect(typeof helperImport!.resolved).toBe("string");
    expect((helperImport!.resolved as string).replace(/\\/g, "/")).toBe(
      path.join(root, "utils.mts").replace(/\\/g, "/"),
    );
  });

  it("should resolve .cjs imports to .cts source files", async () => {
    const root = await mkTmpDir("dg-resolve-cjs-cts-");

    const utilsContent = `export function helper() { return 42; }\n`;
    await fsp.writeFile(path.join(root, "utils.cts"), utilsContent, "utf8");

    const mainContent = `import { helper } from './utils.cjs';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.cts"), mainContent, "utf8");

    const index = await buildProjectIndex(root);

    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.cts"));
    const utilsFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("utils.cts"));

    expect(mainFile).toBeDefined();
    expect(utilsFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    const helperImport = mainModule!.imports[0];
    expect(typeof helperImport!.resolved).toBe("string");
    expect((helperImport!.resolved as string).replace(/\\/g, "/")).toBe(
      path.join(root, "utils.cts").replace(/\\/g, "/"),
    );
  });

  it("should still resolve regular .js files when they exist", async () => {
    const root = await mkTmpDir("dg-resolve-actual-js-");

    // Create an actual .js file
    const utilsContent = `export function helper() { return 42; }\n`;
    await fsp.writeFile(path.join(root, "utils.js"), utilsContent, "utf8");

    const mainContent = `import { helper } from './utils.js';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.js"), mainContent, "utf8");

    const index = await buildProjectIndex(root);

    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.js"));
    const utilsFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("utils.js"));

    expect(mainFile).toBeDefined();
    expect(utilsFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    const helperImport = mainModule!.imports[0];
    expect(typeof helperImport!.resolved).toBe("string");
    expect(helperImport!.resolved).toBe(path.join(root, "utils.js").replace(/\\/g, "/"));
  });

  it("resolves extensionless TypeScript imports whose basenames contain dots", async () => {
    const root = await mkTmpDir("cg-resolve-dotted-basename-");
    try {
      const sourceFile = path.join(root, "statement-fund-col-groups.model.ts");
      const importerFile = path.join(root, "statement-config.model.ts");
      await fsp.writeFile(sourceFile, "export enum FundColGroupType { BreakOut }\n", "utf8");
      await fsp.writeFile(
        importerFile,
        'import { FundColGroupType } from "./statement-fund-col-groups.model";\n',
        "utf8",
      );

      const resolved = await resolveSpecifier(importerFile, "./statement-fund-col-groups.model", root);

      expect(resolved).toBe(sourceFile.replace(/\\/g, "/"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves directory imports to index files instead of directory paths", async () => {
    const root = await mkTmpDir("dg-resolve-directory-index-");
    const mainFile = path.join(root, "main.ts");
    const indexFile = path.join(root, "foo", "index.ts");

    await fsp.mkdir(path.dirname(indexFile), { recursive: true });
    await fsp.writeFile(indexFile, "export const value = 1;\n", "utf8");
    await fsp.writeFile(mainFile, 'import { value } from "./foo";\nexport const doubled = value * 2;\n', "utf8");

    const resolved = await resolveSpecifier(mainFile, "./foo", root);

    expect(resolved).toBe(indexFile.replace(/\\/g, "/"));

    const normalizedMain = mainFile.replace(/\\/g, "/");
    const normalizedIndex = indexFile.replace(/\\/g, "/");
    const projectIndex = await buildProjectIndex(root);
    const mainModule = projectIndex.byFile.get(fileIdentityKey(normalizedMain));
    const fooImport = mainModule?.imports[0];

    expect(fooImport?.resolved).toBe(normalizedIndex);
  });

  it("should mark as external when neither .js nor .ts file exists", async () => {
    const root = await mkTmpDir("dg-resolve-external-");

    // Create a file that imports a non-existent module
    const mainContent = `import { helper } from './nonexistent.js';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.ts"), mainContent, "utf8");

    const index = await buildProjectIndex(root);

    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.ts"));
    expect(mainFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    const helperImport = mainModule!.imports[0];
    const resolved = helperImport!.resolved;
    expect(typeof resolved).toBe("object");
    if (typeof resolved !== "object" || resolved === null || !("external" in resolved)) {
      throw new Error("expected an unresolved external import");
    }
    expect(resolved.external).toBe("./nonexistent.js");
  });

  it("does not resolve workspace packages to package directories without an entry file", async () => {
    const root = await mkTmpDir("dg-resolve-workspace-no-entry-");
    const packageDir = path.join(root, "packages", "no-entry");
    const appFile = path.join(root, "app.ts");

    await fsp.mkdir(packageDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/*"] }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "@scope/no-entry" }, null, 2),
      "utf8",
    );
    await fsp.writeFile(appFile, 'import value from "@scope/no-entry";\nexport const result = value;\n', "utf8");

    const workspaceConfig = await loadWorkspaceConfig(root);

    await expect(resolveWorkspacePackage("@scope/no-entry", workspaceConfig)).resolves.toBeNull();

    const resolved = await resolveSpecifier(appFile, "@scope/no-entry", root, undefined, workspaceConfig);

    expect(typeof resolved).toBe("object");
    if (typeof resolved !== "string") {
      expect(resolved.external).toBe("@scope/no-entry");
    }

    const projectIndex = await buildProjectIndex(root);
    expect(projectIndex.byFile.has(fileIdentityKey(packageDir))).toBe(false);
  });

  it("keys root-relative import resolution by project root", async () => {
    const rootA = await mkTmpDir("dg-resolve-cache-root-a-");
    const rootB = await mkTmpDir("dg-resolve-cache-root-b-");
    const fromFile = path.join(await mkTmpDir("dg-resolve-cache-from-"), "main.ts");
    const targetA = path.join(rootA, "target.ts");
    const targetB = path.join(rootB, "target.ts");

    clearImportResolutionCaches();
    await fsp.writeFile(targetA, "export const value = 'a';\n", "utf8");
    await fsp.writeFile(targetB, "export const value = 'b';\n", "utf8");

    await expect(resolveSpecifier(fromFile, "/target", rootA)).resolves.toBe(targetA.replace(/\\/g, "/"));
    await expect(resolveSpecifier(fromFile, "/target", rootB)).resolves.toBe(targetB.replace(/\\/g, "/"));
  });

  it("keys Python module resolution by project root", async () => {
    const rootA = await mkTmpDir("dg-resolve-python-cache-root-a-");
    const rootB = await mkTmpDir("dg-resolve-python-cache-root-b-");
    const fromFile = path.join(await mkTmpDir("dg-resolve-python-cache-from-"), "main.py");
    const targetA = path.join(rootA, "target.py");
    const targetB = path.join(rootB, "target.py");

    clearImportResolutionCaches();
    await fsp.writeFile(targetA, "VALUE = 'a'\n", "utf8");
    await fsp.writeFile(targetB, "VALUE = 'b'\n", "utf8");

    await expect(resolvePythonModule(rootA, fromFile, "target", 0)).resolves.toBe(targetA.replace(/\\/g, "/"));
    await expect(resolvePythonModule(rootB, fromFile, "target", 0)).resolves.toBe(targetB.replace(/\\/g, "/"));
  });

  it("does not resolve tsconfig path aliases to directories without entry files", async () => {
    const root = await mkTmpDir("dg-resolve-tsconfig-directory-");
    const appFile = path.join(root, "src", "app.ts");
    const packageDir = path.join(root, "src", "pkg");

    await fsp.mkdir(packageDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@pkg": ["src/pkg"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(appFile, 'import value from "@pkg";\nexport const result = value;\n', "utf8");

    const { matchPath } = await loadNearestTsconfigFor(appFile, root);

    expect(matchPath).toBeDefined();

    const resolved = await resolveSpecifier(appFile, "@pkg", root, matchPath);

    expect(typeof resolved).toBe("object");
    if (typeof resolved !== "string") {
      expect(resolved.external).toBe("@pkg");
    }
  });

  it("skips a directory named tsconfig.json and still loads paths from a parent file", async () => {
    const root = await mkTmpDir("dg-resolve-tsconfig-named-dir-");
    const srcDir = path.join(root, "src");
    const appFile = path.join(srcDir, "app.ts");
    const aliasFile = path.join(srcDir, "alias.ts");

    await fsp.mkdir(path.join(srcDir, "tsconfig.json"), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@alias": ["src/alias.ts"] },
        },
      }),
      "utf8",
    );
    await fsp.writeFile(aliasFile, "export const value = 1;\n", "utf8");
    await fsp.writeFile(appFile, 'import { value } from "@alias";\nexport const result = value;\n', "utf8");

    clearImportResolutionCaches();
    const { matchPath } = await loadNearestTsconfigFor(appFile, root);
    expect(matchPath).toBeDefined();
    const resolvedAlias = await resolveSpecifier(appFile, "@alias", root, matchPath);
    expect(String(resolvedAlias).replace(/\\/g, "/")).toBe(aliasFile.replace(/\\/g, "/"));
  });

  it("does not resolve node_modules packages to package directories without entry files", async () => {
    const root = await mkTmpDir("dg-resolve-node-modules-no-entry-");
    const appFile = path.join(root, "app.ts");
    const packageDir = path.join(root, "node_modules", "no-entry");

    await fsp.mkdir(packageDir, { recursive: true });
    await fsp.writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: "no-entry" }, null, 2), "utf8");
    await fsp.writeFile(appFile, 'import value from "no-entry";\nexport const result = value;\n', "utf8");

    const resolved = await resolveSpecifier(appFile, "no-entry", root, undefined, undefined, {
      resolveNodeModules: true,
    });

    expect(typeof resolved).toBe("object");
    if (typeof resolved !== "string") {
      expect(resolved.external).toBe("no-entry");
    }
  });

  it("prefers workspace and node_modules packages over an in-root JavaScript path-like shadow", async () => {
    const root = await mkTmpDir("dg-resolve-js-package-shadow-");
    const sourceFile = path.join(root, "src", "main.ts");
    const projectShadow = path.join(root, "lodash", "fp.ts");
    const workspaceEntry = path.join(root, "packages", "lodash", "src", "fp.ts");
    const nodeModulesEntry = path.join(root, "node_modules", "lodash", "fp.js");
    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(path.dirname(projectShadow), { recursive: true });
    await fsp.mkdir(path.dirname(workspaceEntry), { recursive: true });
    await fsp.mkdir(path.dirname(nodeModulesEntry), { recursive: true });
    await fsp.writeFile(sourceFile, 'import { fp } from "lodash/fp";\nexport { fp };\n', "utf8");
    await fsp.writeFile(projectShadow, "export const fp = 'project';\n", "utf8");
    await fsp.writeFile(workspaceEntry, "export const fp = 'workspace';\n", "utf8");
    await fsp.writeFile(nodeModulesEntry, "export const fp = 'node_modules';\n", "utf8");
    await fsp.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/*"] }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(root, "packages", "lodash", "package.json"),
      JSON.stringify({ name: "lodash", exports: { "./fp": "./src/fp.ts" } }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(root, "node_modules", "lodash", "package.json"),
      JSON.stringify({ name: "lodash", exports: { "./fp": "./fp.js" } }),
      "utf8",
    );

    const workspaceConfig = await loadWorkspaceConfig(root);
    await expect(
      resolveSpecifier(sourceFile, "lodash/fp", root, undefined, workspaceConfig, { resolveNodeModules: true }),
    ).resolves.toBe(workspaceEntry);
    await expect(
      resolveSpecifier(sourceFile, "lodash/fp", root, undefined, undefined, { resolveNodeModules: true }),
    ).resolves.toBe(nodeModulesEntry.replace(/\\/g, "/"));
  });

  it("should handle detailed symbol graph with .js imports to .ts files", async () => {
    const root = await mkTmpDir("dg-resolve-detailed-");

    const utilsContent = `export function helper() { return 42; }\n`;
    await fsp.writeFile(path.join(root, "utils.ts"), utilsContent, "utf8");

    const mainContent = `import { helper } from './utils.js';\nexport function main() { return helper(); }\n`;
    await fsp.writeFile(path.join(root, "main.ts"), mainContent, "utf8");

    const { buildProjectIndex, buildSymbolGraphDetailed } = await import("../src/index.js");
    const index = await buildProjectIndex(root);
    const symbolGraph = await buildSymbolGraphDetailed(index);

    // Find the main and helper functions in the symbol graph
    const mainFile = path.join(root, "main.ts").replace(/\\/g, "/");
    const utilsFile = path.join(root, "utils.ts").replace(/\\/g, "/");

    const nodes = [...symbolGraph.nodes.values()];
    const mainFunc = nodes.find((n) => n.file === mainFile && n.name === "main");
    const helperFunc = nodes.find((n) => n.file === utilsFile && n.name === "helper");

    expect(mainFunc).toBeDefined();
    expect(helperFunc).toBeDefined();

    // There should be a "uses" edge from main to helper
    const usesEdge = symbolGraph.edges.find(
      (e) => e.from === mainFunc!.id && e.to === helperFunc!.id && e.label === "uses",
    );
    expect(usesEdge).toBeDefined();
  });

  it("treats URL-like specifiers as external without filesystem probing", async () => {
    const root = await mkTmpDir("dg-resolve-url-like-");
    const main = path.join(root, "main.ts");
    await fsp.writeFile(main, "export const x = 1\n", "utf8");

    const resolved = await resolveSpecifier(main, "https://cdn.example.com/lib.js", root);

    expect(typeof resolved).toBe("object");
    if (typeof resolved !== "string") {
      expect(resolved.external).toBe("https://cdn.example.com/lib.js");
    }
  });

  it("does not resolve source-language imports to graph-only document files", async () => {
    const root = await mkTmpDir("dg-resolve-doc-regression-");
    await fsp.writeFile(path.join(root, "main.ts"), 'import guide from "./guide";\nexport const x = guide;\n', "utf8");
    await fsp.writeFile(path.join(root, "guide.md"), "# guide\n", "utf8");

    const index = await buildProjectIndex(root);
    const mainFile = Array.from(index.byFile.keys()).find((f) => f.endsWith("main.ts"));

    expect(mainFile).toBeDefined();

    const mainModule = index.byFile.get(mainFile!);
    const guideImport = mainModule?.imports[0];

    expect(guideImport).toBeDefined();
    expect(typeof guideImport?.resolved).toBe("object");
    if (guideImport?.resolved && typeof guideImport.resolved !== "string") {
      expect(guideImport.resolved.external).toBe("./guide");
    }
  });

  it("preserves authored graph-only specifiers for unresolved index imports", async () => {
    const root = await mkTmpDir("dg-resolve-graph-only-unresolved-");
    const pageFile = path.join(root, "page.md");

    await fsp.writeFile(pageFile, "[Raw HTML](raw.html#section)\n", "utf8");

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));
    const rawImport = pageModule?.imports[0];

    expect(pageModule).toBeDefined();
    expect(rawImport).toBeDefined();
    expect(rawImport?.from).toBe("raw.html#section");
    expect(typeof rawImport?.resolved).toBe("object");
    if (rawImport?.resolved && typeof rawImport.resolved !== "string") {
      expect(rawImport.resolved.external).toBe("raw.html#section");
    }
  });

  it("drops ambiguous asciidoc xrefs when they do not resolve to a file", async () => {
    const root = await mkTmpDir("dg-resolve-adoc-anchor-only-");
    const pageFile = path.join(root, "page.adoc");

    await fsp.writeFile(pageFile, "xref:local-anchor[]\n", "utf8");

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedPage]);
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));

    expect(graph.edges).toHaveLength(0);
    expect(pageModule).toBeDefined();
    expect(pageModule?.imports).toHaveLength(0);
  });

  it("resolves tsconfig path aliases for mdx static imports", async () => {
    const root = await mkTmpDir("dg-resolve-mdx-alias-");
    const componentFile = path.join(root, "src", "components", "Card.tsx");
    const pageFile = path.join(root, "page.mdx");

    await fsp.mkdir(path.dirname(componentFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["src/*"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(componentFile, "export default function Card() { return null; }\n", "utf8");
    await fsp.writeFile(pageFile, 'import Card from "@/components/Card";\n', "utf8");

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const normalizedComponent = componentFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedPage, normalizedComponent]);
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedComponent,
      ),
    ).toBe(true);
    expect(pageModule?.imports.some((imp) => imp.resolved === normalizedComponent)).toBe(true);
  });

  it("resolves tsconfig path aliases for astro frontmatter imports", async () => {
    const root = await mkTmpDir("dg-resolve-astro-alias-");
    const layoutFile = path.join(root, "src", "components", "Layout.astro");
    const pageFile = path.join(root, "page.astro");

    await fsp.mkdir(path.dirname(layoutFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["src/*"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(layoutFile, "<slot />\n", "utf8");
    await fsp.writeFile(
      pageFile,
      ["---", 'import Layout from "@/components/Layout";', "---", "<Layout />"].join("\n"),
      "utf8",
    );

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const normalizedLayout = layoutFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedPage, normalizedLayout]);
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedLayout,
      ),
    ).toBe(true);
    expect(pageModule?.imports.some((imp) => imp.resolved === normalizedLayout)).toBe(true);
  });

  it("prefers graph-only document extensions for extensionless rst targets", async () => {
    const root = await mkTmpDir("dg-resolve-rst-prefer-doc-");
    const indexFile = path.join(root, "index.rst");
    const apiDocFile = path.join(root, "api.rst");
    const apiMarkdownFile = path.join(root, "api.md");
    const apiSourceFile = path.join(root, "api.ts");

    await fsp.writeFile(indexFile, ["Docs", "====", "", ".. toctree::", "", "   api"].join("\n"), "utf8");
    await fsp.writeFile(apiDocFile, "API docs\n========\n", "utf8");
    await fsp.writeFile(apiMarkdownFile, "# API\n", "utf8");
    await fsp.writeFile(apiSourceFile, "export const api = 1;\n", "utf8");

    const normalizedIndex = indexFile.replace(/\\/g, "/");
    const normalizedApiDoc = apiDocFile.replace(/\\/g, "/");
    const normalizedApiMarkdown = apiMarkdownFile.replace(/\\/g, "/");
    const normalizedApiSource = apiSourceFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [
      normalizedIndex,
      normalizedApiDoc,
      normalizedApiMarkdown,
      normalizedApiSource,
    ]);
    const index = await buildProjectIndex(root);
    const indexModule = index.byFile.get(fileIdentityKey(normalizedIndex));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiDoc,
      ),
    ).toBe(true);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiSource,
      ),
    ).toBe(false);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiMarkdown,
      ),
    ).toBe(false);

    expect(indexModule?.imports.some((imp) => imp.resolved === normalizedApiDoc)).toBe(true);
  });

  it("prefers graph-only document extensions for titled rst toctree targets", async () => {
    const root = await mkTmpDir("dg-resolve-rst-titled-");
    const indexFile = path.join(root, "index.rst");
    const apiDocFile = path.join(root, "api.rst");
    const apiMarkdownFile = path.join(root, "api.md");
    const apiSourceFile = path.join(root, "api.ts");

    await fsp.writeFile(
      indexFile,
      ["Docs", "====", "", ".. toctree::", "", "   API Reference <api>"].join("\n"),
      "utf8",
    );
    await fsp.writeFile(apiDocFile, "API docs\n========\n", "utf8");
    await fsp.writeFile(apiMarkdownFile, "# API\n", "utf8");
    await fsp.writeFile(apiSourceFile, "export const api = 1;\n", "utf8");

    const normalizedIndex = indexFile.replace(/\\/g, "/");
    const normalizedApiDoc = apiDocFile.replace(/\\/g, "/");
    const normalizedApiMarkdown = apiMarkdownFile.replace(/\\/g, "/");
    const normalizedApiSource = apiSourceFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [
      normalizedIndex,
      normalizedApiDoc,
      normalizedApiMarkdown,
      normalizedApiSource,
    ]);
    const index = await buildProjectIndex(root);
    const indexModule = index.byFile.get(fileIdentityKey(normalizedIndex));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiDoc,
      ),
    ).toBe(true);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiSource,
      ),
    ).toBe(false);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiMarkdown,
      ),
    ).toBe(false);

    expect(indexModule?.imports.some((imp) => imp.resolved === normalizedApiDoc)).toBe(true);
  });

  it("prefers graph-only document extensions for extensionless asciidoc targets", async () => {
    const root = await mkTmpDir("dg-resolve-adoc-prefer-doc-");
    const indexFile = path.join(root, "index.adoc");
    const apiDocFile = path.join(root, "api.adoc");
    const apiMarkdownFile = path.join(root, "api.md");
    const apiSourceFile = path.join(root, "api.ts");

    await fsp.writeFile(indexFile, "xref:api[API]\n", "utf8");
    await fsp.writeFile(apiDocFile, "= API\n", "utf8");
    await fsp.writeFile(apiMarkdownFile, "# API\n", "utf8");
    await fsp.writeFile(apiSourceFile, "export const api = 1;\n", "utf8");

    const normalizedIndex = indexFile.replace(/\\/g, "/");
    const normalizedApiDoc = apiDocFile.replace(/\\/g, "/");
    const normalizedApiMarkdown = apiMarkdownFile.replace(/\\/g, "/");
    const normalizedApiSource = apiSourceFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [
      normalizedIndex,
      normalizedApiDoc,
      normalizedApiMarkdown,
      normalizedApiSource,
    ]);
    const index = await buildProjectIndex(root);
    const indexModule = index.byFile.get(fileIdentityKey(normalizedIndex));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiDoc,
      ),
    ).toBe(true);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiSource,
      ),
    ).toBe(false);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedIndex && edge.to.type === "file" && edge.to.path === normalizedApiMarkdown,
      ),
    ).toBe(false);

    expect(indexModule?.imports.some((imp) => imp.resolved === normalizedApiDoc)).toBe(true);
  });

  it("keeps mdx static imports resolving to source files before markdown siblings", async () => {
    const root = await mkTmpDir("dg-resolve-mdx-source-before-doc-");
    const pageFile = path.join(root, "page.mdx");
    const componentFile = path.join(root, "Card.tsx");
    const markdownFile = path.join(root, "Card.md");

    await fsp.writeFile(pageFile, 'import Card from "./Card";\n\n<Card />\n', "utf8");
    await fsp.writeFile(componentFile, "export default function Card() { return null; }\n", "utf8");
    await fsp.writeFile(markdownFile, "# Card\n", "utf8");

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const normalizedComponent = componentFile.replace(/\\/g, "/");
    const normalizedMarkdown = markdownFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedPage, normalizedComponent, normalizedMarkdown]);
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedComponent,
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedMarkdown,
      ),
    ).toBe(false);
    expect(pageModule?.imports.some((imp) => imp.resolved === normalizedComponent)).toBe(true);
  });

  it("keeps astro frontmatter imports resolving to astro components before markdown siblings", async () => {
    const root = await mkTmpDir("dg-resolve-astro-source-before-doc-");
    const pageFile = path.join(root, "page.astro");
    const componentFile = path.join(root, "Layout.astro");
    const markdownFile = path.join(root, "Layout.md");

    await fsp.writeFile(pageFile, ["---", 'import Layout from "./Layout";', "---", "<Layout />"].join("\n"), "utf8");
    await fsp.writeFile(componentFile, "<slot />\n", "utf8");
    await fsp.writeFile(markdownFile, "# Layout\n", "utf8");

    const normalizedPage = pageFile.replace(/\\/g, "/");
    const normalizedComponent = componentFile.replace(/\\/g, "/");
    const normalizedMarkdown = markdownFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedPage, normalizedComponent, normalizedMarkdown]);
    const index = await buildProjectIndex(root);
    const pageModule = index.byFile.get(fileIdentityKey(normalizedPage));

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedComponent,
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedPage && edge.to.type === "file" && edge.to.path === normalizedMarkdown,
      ),
    ).toBe(false);
    expect(pageModule?.imports.some((imp) => imp.resolved === normalizedComponent)).toBe(true);
  });

  it("resolves tsconfig path aliases for tsx dependency graphs", async () => {
    const root = await mkTmpDir("dg-resolve-tsx-alias-");
    const buttonFile = path.join(root, "src", "components", "Button.tsx");
    const appFile = path.join(root, "App.tsx");

    await fsp.mkdir(path.dirname(buttonFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["src/*"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(buttonFile, "export function Button() { return null; }\n", "utf8");
    await fsp.writeFile(
      appFile,
      'import { Button } from "@/components/Button";\nexport function App() { return <Button />; }\n',
      "utf8",
    );

    const normalizedApp = appFile.replace(/\\/g, "/");
    const normalizedButton = buttonFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [normalizedApp, normalizedButton]);

    expect(
      graph.edges.some(
        (edge) => edge.from === normalizedApp && edge.to.type === "file" && edge.to.path === normalizedButton,
      ),
    ).toBe(true);
  });

  it("resolves PHP PSR-4 imports declared in composer.json", async () => {
    const root = await mkTmpDir("dg-resolve-php-psr4-");
    const srcDir = path.join(root, "src", "Domain");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "Service.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      serviceFile,
      ["<?php", "", "namespace App\\Domain;", "", "class Service {}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use App\\Domain\\Service;", "", "$service = new Service();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("resolves PHP autoload-dev PSR-4 imports declared in composer.json", async () => {
    const root = await mkTmpDir("dg-resolve-php-autoload-dev-");
    const srcDir = path.join(root, "dev-tools");
    const consumerFile = path.join(root, "consumer.php");
    const toolFile = path.join(srcDir, "Harness.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ "autoload-dev": { "psr-4": { "Dev\\": "dev-tools/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(toolFile, ["<?php", "", "namespace Dev;", "", "class Harness {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use Dev\\Harness;", "", "$tool = new Harness();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 13,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(toolFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("merges duplicate PHP PSR-4 prefixes across autoload and autoload-dev", async () => {
    const root = await mkTmpDir("dg-resolve-php-autoload-merge-");
    const srcDir = path.join(root, "src", "Domain");
    const devDir = path.join(root, "dev-tools", "Testing");
    const prodConsumerFile = path.join(root, "prod-consumer.php");
    const devConsumerFile = path.join(root, "dev-consumer.php");
    const serviceFile = path.join(srcDir, "Service.php");
    const harnessFile = path.join(devDir, "Harness.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(devDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify(
        {
          autoload: { "psr-4": { "App\\": "src/" } },
          "autoload-dev": { "psr-4": { "App\\": "dev-tools/" } },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(
      serviceFile,
      ["<?php", "", "namespace App\\Domain;", "", "class Service {}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      harnessFile,
      ["<?php", "", "namespace App\\Testing;", "", "class Harness {}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      prodConsumerFile,
      ["<?php", "", "use App\\Domain\\Service;", "", "$service = new Service();", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      devConsumerFile,
      ["<?php", "", "use App\\Testing\\Harness;", "", "$tool = new Harness();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const prodResult = await goToDefinition(index, {
      file: prodConsumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });
    const devResult = await goToDefinition(index, {
      file: devConsumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 13,
    });

    expect(prodResult.status).toBe("ok");
    if (prodResult.status === "ok") {
      expect(prodResult.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
    }
    expect(devResult.status).toBe("ok");
    if (devResult.status === "ok") {
      expect(devResult.definition.file).toBe(harnessFile.replace(/\\/g, "/"));
    }
  });

  it("resolves PHP PSR-0 imports that use underscores in the class name portion", async () => {
    const root = await mkTmpDir("dg-resolve-php-psr0-");
    const decoyDir = path.join(root, "aaa-decoy");
    const libDir = path.join(root, "lib", "Utils");
    const consumerFile = path.join(root, "consumer.php");
    const decoyFile = path.join(decoyDir, "StringHelper.php");
    const legacyFile = path.join(libDir, "StringHelper.php");

    await fsp.mkdir(decoyDir, { recursive: true });
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-0": { Legacy_: "lib/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(decoyFile, ["<?php", "", "class Legacy_Utils_StringHelper {}", ""].join("\n"), "utf8");
    await fsp.writeFile(legacyFile, ["<?php", "", "class Legacy_Utils_StringHelper {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use Legacy_Utils_StringHelper;", "", "$helper = new Legacy_Utils_StringHelper();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const consumerModule = index.byFile.get(fileIdentityKey(consumerFile.replace(/\\/g, "/")));
    const helperImport = consumerModule?.imports.find(
      (entry) => entry.kind === "named" && entry.local === "Legacy_Utils_StringHelper",
    );

    expect(helperImport?.resolved).toBe(legacyFile.replace(/\\/g, "/"));

    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(legacyFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("resolves PHP classmap entries for global-namespace classes", async () => {
    const root = await mkTmpDir("dg-resolve-php-classmap-");
    const legacyDir = path.join(root, "legacy");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(legacyDir, "LegacyService.php");

    await fsp.mkdir(legacyDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["legacy/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(serviceFile, ["<?php", "", "class LegacyService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use LegacyService;", "", "$service = new LegacyService();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("does not resolve PHP symbols outside Composer classmap boundaries", async () => {
    const root = await mkTmpDir("dg-resolve-php-classmap-boundary-");
    const legacyDir = path.join(root, "legacy");
    const otherDir = path.join(root, "other");
    const consumerFile = path.join(root, "consumer.php");
    const allowedServiceFile = path.join(otherDir, "AllowedService.php");
    const legacyServiceFile = path.join(legacyDir, "LegacyService.php");

    await fsp.mkdir(legacyDir, { recursive: true });
    await fsp.mkdir(otherDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["other/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(allowedServiceFile, ["<?php", "", "class AllowedService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(legacyServiceFile, ["<?php", "", "class LegacyService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use LegacyService;", "", "$service = new LegacyService();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("not_found");
  });

  it("resolves PHP __DIR__ include expressions", async () => {
    const root = await mkTmpDir("dg-resolve-php-dir-include-");
    const consumerFile = path.join(root, "consumer.php");
    const helpersFile = path.join(root, "helpers.php");

    await fsp.writeFile(
      helpersFile,
      ["<?php", "", "function helper_from_dir(): string", "{", "    return 'ok';", "}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "require __DIR__ . '/helpers.php';", "", "$value = helper_from_dir();", ""].join("\n"),
      "utf8",
    );

    const consumerPath = consumerFile.replace(/\\/g, "/");
    const helpersPath = helpersFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [consumerPath, helpersPath]);
    expect(
      graph.edges.some((edge) => edge.from === consumerPath && edge.to.type === "file" && edge.to.path === helpersPath),
    ).toBe(true);

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerPath,
      line: 5,
      column: 12,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(helpersPath);
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("resolves PHP relative include strings that start with ./", async () => {
    const root = await mkTmpDir("dg-resolve-php-relative-include-");
    const consumerFile = path.join(root, "consumer.php");
    const helpersFile = path.join(root, "helpers.php");

    await fsp.writeFile(
      helpersFile,
      ["<?php", "", "function helper_from_relative(): string", "{", "    return 'ok';", "}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "require './helpers.php';", "", "$value = helper_from_relative();", ""].join("\n"),
      "utf8",
    );

    const consumerPath = consumerFile.replace(/\\/g, "/");
    const helpersPath = helpersFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [consumerPath, helpersPath]);
    expect(
      graph.edges.some((edge) => edge.from === consumerPath && edge.to.type === "file" && edge.to.path === helpersPath),
    ).toBe(true);

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerPath,
      line: 5,
      column: 12,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(helpersPath);
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("resolves case-variant fully-qualified PHP class references without use statements", async () => {
    const root = await mkTmpDir("dg-resolve-php-qualified-");
    const srcDir = path.join(root, "src", "Domain");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "Service.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      serviceFile,
      ["<?php", "", "namespace App\\Domain;", "", "class Service {}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(consumerFile, ["<?php", "", "$service = new aPp\\dOmAiN\\sErViCe();", ""].join("\n"), "utf8");

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 3,
      column: 27,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("resolves fully-qualified PHP static class references without use statements", async () => {
    const root = await mkTmpDir("dg-resolve-php-qualified-static-");
    const srcDir = path.join(root, "src", "Domain");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "Service.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      serviceFile,
      [
        "<?php",
        "",
        "namespace App\\Domain;",
        "",
        "class Service",
        "{",
        "    public static function make(): self",
        "    {",
        "        return new self();",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(consumerFile, ["<?php", "", "$service = App\\Domain\\Service::make();", ""].join("\n"), "utf8");

    const consumerPath = consumerFile.replace(/\\/g, "/");
    const servicePath = serviceFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [consumerPath, servicePath]);
    expect(
      graph.edges.some((edge) => edge.from === consumerPath && edge.to.type === "file" && edge.to.path === servicePath),
    ).toBe(true);

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerPath,
      line: 3,
      column: 23,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(servicePath);
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("does not create PHP class dependency edges from quoted fully-qualified names", async () => {
    const root = await mkTmpDir("dg-resolve-php-qualified-string-");
    const consumerFile = path.join(root, "consumer.php");

    await fsp.writeFile(consumerFile, ["<?php", "", 'echo "new App\\\\Domain\\\\Service()";', ""].join("\n"), "utf8");

    const consumerPath = consumerFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [consumerPath]);
    expect(graph.edges).toHaveLength(0);
  });

  it("resolves PHP function imports to functions even when classes share the same basename", async () => {
    const root = await mkTmpDir("dg-resolve-php-function-kind-");
    const srcDir = path.join(root, "src", "Collision");
    const consumerFile = path.join(root, "consumer.php");
    const classFile = path.join(srcDir, "Thing.php");
    const functionFile = path.join(srcDir, "ThingFunction.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      classFile,
      ["<?php", "", "namespace App\\Collision;", "", "class Thing {}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      functionFile,
      ["<?php", "", "namespace App\\Collision;", "", "function Thing(): string", "{", "    return 'ok';", "}", ""].join(
        "\n",
      ),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use function App\\Collision\\Thing;", "", "$value = Thing();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 10,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(functionFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("does not index PHP methods as top-level functions for Composer symbol resolution", async () => {
    const root = await mkTmpDir("dg-resolve-php-method-pollution-");
    const srcDir = path.join(root, "src", "Domain");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "Service.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      serviceFile,
      [
        "<?php",
        "",
        "class Service",
        "{",
        "    public function make(): string",
        "    {",
        "        return 'ok';",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use function make;", "", "$value = make();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 10,
    });

    expect(result.status).toBe("not_found");
  });

  it("does not index PHP declarations that only appear inside comments", async () => {
    const root = await mkTmpDir("dg-resolve-php-comment-pollution-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(root, "consumer.php");
    const commentOnlyFile = path.join(srcDir, "CommentOnly.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      commentOnlyFile,
      ["<?php", "", "// function GhostHelper() {}", "/** class PhantomClass {} */", "echo 'placeholder';", ""].join(
        "\n",
      ),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use function GhostHelper;", "", "$value = GhostHelper();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 10,
    });

    expect(result.status).toBe("not_found");
  });

  it("indexes PHP declarations that share a line with attributes", async () => {
    const root = await mkTmpDir("dg-resolve-php-attributes-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "AttrService.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(serviceFile, ["<?php", "", "#[Route('/attr')] class AttrService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use AttrService;", "", "$service = new AttrService();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("prefers namespace-level PHP const imports over class constants", async () => {
    const root = await mkTmpDir("dg-resolve-php-const-kind-");
    const srcDir = path.join(root, "src", "Domain");
    const consumerFile = path.join(root, "consumer.php");
    const classFile = path.join(srcDir, "AClass.php");
    const constFile = path.join(srcDir, "ZConst.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      classFile,
      [
        "<?php",
        "",
        "namespace App\\Domain;",
        "",
        "class AClass",
        "{",
        "    public const NAME = 'class';",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      constFile,
      ["<?php", "", "namespace App\\Domain;", "", "const NAME = 'namespace';", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use const App\\Domain\\NAME;", "", "$value = NAME;", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 10,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(constFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(5);
    }
  });

  it("does not index PHP const initializer identifiers as constants", async () => {
    const root = await mkTmpDir("dg-resolve-php-const-initializer-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(root, "consumer.php");
    const constFile = path.join(srcDir, "Constants.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(constFile, ["<?php", "", "const REAL_NAME = VALUE_ALIAS;", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use const VALUE_ALIAS;", "", "$value = VALUE_ALIAS;", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 12,
    });

    expect(result.status).toBe("not_found");
  });

  it("resolves PHP imports from bracketed namespace blocks later in the same file", async () => {
    const root = await mkTmpDir("dg-resolve-php-bracketed-namespace-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(root, "consumer.php");
    const libraryFile = path.join(srcDir, "Library.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      libraryFile,
      [
        "<?php",
        "",
        "namespace App\\One {",
        "    class FirstService {}",
        "}",
        "",
        "namespace App\\Two {",
        "    class SecondService {}",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use App\\Two\\SecondService;", "", "$service = new SecondService();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 17,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(libraryFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(8);
    }
  });

  it("resolves PHP namespace-relative references inside later bracketed namespace blocks", async () => {
    const root = await mkTmpDir("dg-resolve-php-namespace-relative-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(srcDir, "consumer.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      consumerFile,
      [
        "<?php",
        "",
        "namespace App\\One {",
        "    class FirstService {}",
        "}",
        "",
        "namespace App\\Two {",
        "    class SecondService {}",
        "",
        "    $service = new namespace\\SecondService();",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 10,
      column: 31,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(consumerFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(8);
    }
  });

  it("resolves cross-file PHP namespace-relative references inside later bracketed namespace blocks", async () => {
    const root = await mkTmpDir("dg-resolve-php-namespace-relative-cross-file-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(srcDir, "consumer.php");
    const libraryFile = path.join(srcDir, "Library.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      libraryFile,
      [
        "<?php",
        "",
        "namespace App\\One {",
        "    class FirstService {}",
        "}",
        "",
        "namespace App\\Two {",
        "    class SecondService {}",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      [
        "<?php",
        "",
        "namespace App\\One {",
        "    class Placeholder {}",
        "}",
        "",
        "namespace App\\Two {",
        "    $service = new namespace\\SecondService();",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 8,
      column: 31,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(libraryFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(8);
    }
  });

  it("clears cached PHP Composer autoload surfaces when import caches reset", async () => {
    const root = await mkTmpDir("dg-resolve-php-autoload-cache-clear-");
    const srcDir = path.join(root, "src");
    const consumerFile = path.join(root, "consumer.php");
    const serviceFile = path.join(srcDir, "NewService.php");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { classmap: ["src/"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use NewService;", "", "$service = new NewService();", ""].join("\n"),
      "utf8",
    );

    let index = await buildProjectIndex(root);
    let result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });
    expect(result.status).toBe("not_found");

    await fsp.writeFile(serviceFile, ["<?php", "", "class NewService {}", ""].join("\n"), "utf8");

    clearImportResolutionCaches();
    index = await buildProjectIndex(root);
    result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(serviceFile.replace(/\\/g, "/"));
      expect(result.definition.range.start.line).toBe(3);
    }
  });

  it("does not resolve PHP symbols excluded from Composer classmaps", async () => {
    const root = await mkTmpDir("dg-resolve-php-classmap-exclude-");
    const includedDir = path.join(root, "src", "Included");
    const excludedDir = path.join(root, "src", "Excluded");
    const consumerFile = path.join(root, "consumer.php");
    const visibleFile = path.join(includedDir, "VisibleService.php");
    const hiddenFile = path.join(excludedDir, "HiddenService.php");

    await fsp.mkdir(includedDir, { recursive: true });
    await fsp.mkdir(excludedDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify(
        {
          autoload: {
            classmap: ["src/"],
            "exclude-from-classmap": ["/src/Excluded/"],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fsp.writeFile(visibleFile, ["<?php", "", "class VisibleService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(hiddenFile, ["<?php", "", "class HiddenService {}", ""].join("\n"), "utf8");
    await fsp.writeFile(
      consumerFile,
      ["<?php", "", "use HiddenService;", "", "$service = new HiddenService();", ""].join("\n"),
      "utf8",
    );

    const index = await buildProjectIndex(root);
    const composerConfig = await loadPhpComposerConfig(path.join(root, "composer.json"));
    const result = await goToDefinition(index, {
      file: consumerFile.replace(/\\/g, "/"),
      line: 5,
      column: 16,
    });

    expect(composerConfig?.classmapExcludePrefixes).toContain(path.join(root, "src", "Excluded").replace(/\\/g, "/"));
    expect(result.status).toBe("not_found");
  });

  it("uses PHP autoload.files entries as symbol sources without implicit dependency edges", async () => {
    const root = await mkTmpDir("dg-resolve-php-autoload-files-");
    const bootstrapDir = path.join(root, "bootstrap");
    const consumerFile = path.join(root, "consumer.php");
    const bootstrapFile = path.join(bootstrapDir, "functions.php");

    await fsp.mkdir(bootstrapDir, { recursive: true });
    await fsp.writeFile(
      path.join(root, "composer.json"),
      JSON.stringify({ autoload: { files: ["bootstrap/functions.php"] } }, null, 2),
      "utf8",
    );
    await fsp.writeFile(
      bootstrapFile,
      ["<?php", "", "function shared_helper(): string", "{", "    return 'ok';", "}", ""].join("\n"),
      "utf8",
    );
    await fsp.writeFile(consumerFile, ["<?php", "", "$value = shared_helper();", ""].join("\n"), "utf8");

    const consumerPath = consumerFile.replace(/\\/g, "/");
    const bootstrapPath = bootstrapFile.replace(/\\/g, "/");
    const graph = await collectGraph(root, [consumerPath, bootstrapPath]);
    expect(
      graph.edges.some(
        (edge) => edge.from === consumerPath && edge.to.type === "file" && edge.to.path === bootstrapPath,
      ),
    ).toBe(byEngine("the file where a PHP class should be", false, true));

    const index = await buildProjectIndex(root);
    const result = await goToDefinition(index, {
      file: consumerPath,
      line: 3,
      column: 12,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.definition.file).toBe(bootstrapPath);
      expect(result.definition.range.start.line).toBe(3);
    }
  });
  it("confines relative, root-relative, and tsconfig alias targets to the project root", async () => {
    const parent = await mkTmpDir("dg-resolve-root-confinement-");
    const root = path.join(parent, "nested");
    const sourceFile = path.join(root, "src", "main.ts");
    const outsideFile = path.join(parent, "outside.ts");

    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.writeFile(sourceFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(outsideFile, "export const outside = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@outside/*": ["../*"] } } }),
      "utf8",
    );

    await expect(resolveSpecifier(sourceFile, "../../outside", root)).resolves.toEqual({ external: "../../outside" });
    await expect(resolveSpecifier(sourceFile, "/../outside", root)).resolves.toEqual({ external: "/../outside" });

    const { matchPath } = await loadNearestTsconfigFor(sourceFile, root);
    await expect(resolveSpecifier(sourceFile, "@outside/outside", root, matchPath)).resolves.toEqual({
      external: "@outside/outside",
    });
  });

  it("does not inherit parent tsconfig aliases through a nested project root or extends chain", async () => {
    const parent = await mkTmpDir("dg-resolve-tsconfig-root-boundary-");
    const parentTarget = path.join(parent, "shared", "value.ts");
    const nestedRoot = path.join(parent, "nested");
    const nestedSource = path.join(nestedRoot, "src", "main.ts");
    const extendedRoot = path.join(parent, "extended");
    const extendedSource = path.join(extendedRoot, "src", "main.ts");

    await fsp.mkdir(path.dirname(parentTarget), { recursive: true });
    await fsp.mkdir(path.dirname(nestedSource), { recursive: true });
    await fsp.mkdir(path.dirname(extendedSource), { recursive: true });
    await fsp.writeFile(
      path.join(parent, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@parent/*": ["shared/*"] } } }),
      "utf8",
    );
    await fsp.writeFile(parentTarget, "export const value = 1;\n", "utf8");
    await fsp.writeFile(nestedSource, 'import { value } from "@parent/value";\nexport { value };\n', "utf8");
    await fsp.writeFile(extendedSource, "export const main = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(extendedRoot, "tsconfig.json"),
      JSON.stringify({ extends: "../tsconfig.json" }),
      "utf8",
    );

    const nestedIndex = await buildProjectIndex(nestedRoot, { cache: "off" });
    const nestedModule = nestedIndex.byFile.get(fileIdentityKey(nestedSource));
    expect(nestedModule?.imports[0]?.resolved).toEqual({ external: "@parent/value" });

    const extendedTsconfig = await loadNearestTsconfigFor(extendedSource, extendedRoot);
    await expect(
      resolveSpecifier(extendedSource, "@parent/value", extendedRoot, extendedTsconfig.matchPath),
    ).resolves.toEqual({ external: "@parent/value" });
  });

  it("does not climb to node_modules outside the root and still resolves in-root third-party packages", async () => {
    const parent = await mkTmpDir("dg-resolve-node-root-boundary-");
    const root = path.join(parent, "nested");
    const sourceFile = path.join(root, "src", "main.ts");
    const parentPackageDir = path.join(parent, "node_modules", "parent-package");
    const localPackageDir = path.join(root, "node_modules", "local-package");
    const localEntry = path.join(localPackageDir, "index.js");

    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(parentPackageDir, { recursive: true });
    await fsp.mkdir(localPackageDir, { recursive: true });
    await fsp.writeFile(sourceFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(path.join(parentPackageDir, "package.json"), JSON.stringify({ main: "./index.js" }), "utf8");
    await fsp.writeFile(path.join(parentPackageDir, "index.js"), "module.exports = 1;\n", "utf8");
    await fsp.writeFile(path.join(localPackageDir, "package.json"), JSON.stringify({ main: "./index.js" }), "utf8");
    await fsp.writeFile(localEntry, "module.exports = 1;\n", "utf8");

    await expect(
      resolveSpecifier(sourceFile, "parent-package", root, undefined, undefined, { resolveNodeModules: true }),
    ).resolves.toEqual({ external: "parent-package" });

    const resolvedLocal = await resolveSpecifier(sourceFile, "local-package", root, undefined, undefined, {
      resolveNodeModules: true,
    });
    expect(typeof resolvedLocal).toBe("string");
    if (typeof resolvedLocal === "string") {
      expect(resolvedLocal.replace(/\\/g, "/")).toBe(localEntry.replace(/\\/g, "/"));
    }
  });

  it("honors node_modules export patterns and refuses private package subpaths", async () => {
    const root = await mkTmpDir("dg-resolve-node-exports-");
    const sourceFile = path.join(root, "src", "main.ts");
    const packageDir = path.join(root, "node_modules", "exported-package");
    const exportedFile = path.join(packageDir, "dist", "esm", "feature.js");
    const privateFile = path.join(packageDir, "private.js");

    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(path.dirname(exportedFile), { recursive: true });
    await fsp.writeFile(sourceFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(exportedFile, "export const feature = 1;\n", "utf8");
    await fsp.writeFile(privateFile, "export const privateValue = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({
        exports: {
          "./features/*": {
            import: ["./dist/missing/*.js", "./dist/esm/*.js"],
          },
        },
      }),
      "utf8",
    );

    const resolvedExport = await resolveSpecifier(
      sourceFile,
      "exported-package/features/feature",
      root,
      undefined,
      undefined,
      {
        resolveNodeModules: true,
      },
    );
    expect(typeof resolvedExport).toBe("string");
    if (typeof resolvedExport === "string") {
      expect(resolvedExport.replace(/\\/g, "/")).toBe(exportedFile.replace(/\\/g, "/"));
    }
    await expect(
      resolveSpecifier(sourceFile, "exported-package/private", root, undefined, undefined, {
        resolveNodeModules: true,
      }),
    ).resolves.toEqual({ external: "exported-package/private" });
  });

  it("resolves dual package exports by import mode without reusing the wrong cache entry", async () => {
    const root = await mkTmpDir("dg-resolve-node-export-conditions-");
    const sourceFile = path.join(root, "src", "main.ts");
    const packageDir = path.join(root, "node_modules", "dual-package");
    const importFile = path.join(packageDir, "dist", "import.mjs");
    const requireFile = path.join(packageDir, "dist", "require.cjs");

    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(path.dirname(importFile), { recursive: true });
    await fsp.writeFile(sourceFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(importFile, "export const esm = 1;\n", "utf8");
    await fsp.writeFile(requireFile, "module.exports = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({
        exports: {
          ".": {
            import: "./dist/import.mjs",
            require: "./dist/require.cjs",
          },
        },
      }),
      "utf8",
    );

    const imported = await resolveSpecifier(sourceFile, "dual-package", root, undefined, undefined, {
      resolveNodeModules: true,
      exportCondition: "import",
    });
    const required = await resolveSpecifier(sourceFile, "dual-package", root, undefined, undefined, {
      resolveNodeModules: true,
      exportCondition: "require",
    });

    expect(typeof imported).toBe("string");
    expect(typeof required).toBe("string");
    if (typeof imported === "string" && typeof required === "string") {
      expect(imported.replace(/\\/g, "/")).toBe(importFile.replace(/\\/g, "/"));
      expect(required.replace(/\\/g, "/")).toBe(requireFile.replace(/\\/g, "/"));
    }
  });

  it("honors workspace export maps instead of resolving private source files", async () => {
    const root = await mkTmpDir("dg-resolve-workspace-exports-");
    const sourceFile = path.join(root, "src", "main.ts");
    const packageDir = path.join(root, "packages", "library");
    const exportedFile = path.join(packageDir, "src", "feature.ts");
    const privateFile = path.join(packageDir, "private.ts");

    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(path.dirname(exportedFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/*"] }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({
        name: "@scope/library",
        exports: {
          "./features/*": {
            import: ["./src/*.ts"],
          },
        },
      }),
      "utf8",
    );
    await fsp.writeFile(sourceFile, "export const main = 1;\n", "utf8");
    await fsp.writeFile(exportedFile, "export const feature = 1;\n", "utf8");
    await fsp.writeFile(privateFile, "export const privateValue = 1;\n", "utf8");

    const workspaceConfig = await loadWorkspaceConfig(root);
    const resolvedExport = await resolveSpecifier(
      sourceFile,
      "@scope/library/features/feature",
      root,
      undefined,
      workspaceConfig,
    );
    expect(typeof resolvedExport).toBe("string");
    if (typeof resolvedExport === "string") {
      expect(resolvedExport.replace(/\\/g, "/")).toBe(exportedFile.replace(/\\/g, "/"));
    }
    await expect(
      resolveSpecifier(sourceFile, "@scope/library/private", root, undefined, workspaceConfig),
    ).resolves.toEqual({ external: "@scope/library/private" });
  });
  it("reports ambiguity for C# exports that differ only by a verbatim prefix", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp", ".regressions");
    const file = path.join(samplePath, "unicode_ambiguous_exports.cs").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [file]);
    const module = index.byFile.get(fileIdentityKey(file));

    expect(
      module?.exports
        .filter((entry) => entry.type === "local")
        .map((entry) => entry.exportedAs)
        .sort(),
    ).toEqual(["@Widget", "Widget"]);
    expect(resolveExport(index, file, "Widget")).toBeNull();
  });

  it("resolves tsconfig paths when tsconfig.json starts with a UTF-8 BOM", async () => {
    const root = await mkTmpDir("dg-resolve-tsconfig-bom-");
    const buttonFile = path.join(root, "src", "components", "Button.ts");
    const appFile = path.join(root, "src", "app.ts");

    await fsp.mkdir(path.dirname(buttonFile), { recursive: true });
    const tsconfig = JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/*": ["src/*"],
          },
        },
      },
      null,
      2,
    );
    await fsp.writeFile(path.join(root, "tsconfig.json"), `\uFEFF${tsconfig}`, "utf8");
    await fsp.writeFile(buttonFile, "export function Button() { return 'ok'; }\n", "utf8");
    await fsp.writeFile(
      appFile,
      'import { Button } from "@/components/Button";\nexport const result = Button();\n',
      "utf8",
    );

    const { matchPath } = await loadNearestTsconfigFor(appFile, root);
    expect(matchPath).toBeDefined();

    const resolved = await resolveSpecifier(appFile, "@/components/Button", root, matchPath);
    expect(typeof resolved).toBe("string");
    if (typeof resolved === "string") {
      expect(resolved.replace(/\\/g, "/")).toBe(buttonFile.replace(/\\/g, "/"));
    }

    const graph = await collectGraph(root, [appFile.replace(/\\/g, "/"), buttonFile.replace(/\\/g, "/")]);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.replace(/\\/g, "/").endsWith("src/app.ts") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("src/components/Button.ts"),
      ),
    ).toBe(true);
  });

  it("keeps a first-party symlink target inside the root as a stable logical path", async () => {
    const root = await mkTmpDir("dg-resolve-symlink-inside-");
    const realDir = path.join(root, "real");
    const aliasDir = path.join(root, "alias");
    const mainFile = path.join(root, "main.ts");
    const realIndex = path.join(realDir, "index.ts");

    await fsp.mkdir(realDir, { recursive: true });
    await fsp.writeFile(realIndex, "export const value = 1;\n", "utf8");
    await fsp.writeFile(mainFile, 'import { value } from "./alias";\nexport const doubled = value * 2;\n', "utf8");

    const linked = await tryCreateDirectorySymlink(realDir, aliasDir);
    if (!linked) return;

    const resolved = await resolveSpecifier(mainFile, "./alias", root);
    expect(typeof resolved).toBe("string");
    if (typeof resolved === "string") {
      expect(resolved.replace(/\\/g, "/")).toBe(path.join(aliasDir, "index.ts").replace(/\\/g, "/"));
      expect(resolved.replace(/\\/g, "/").includes("/alias/")).toBe(true);
      expect(resolved.replace(/\\/g, "/").includes("/real/")).toBe(false);
    }

    const again = await resolveSpecifier(mainFile, "./alias", root);
    expect(again).toBe(resolved);
  });

  it("rejects a first-party symlink whose physical target is outside the root", async () => {
    const parent = await mkTmpDir("dg-resolve-symlink-outside-parent-");
    const root = path.join(parent, "project");
    const outsideDir = path.join(parent, "outside");
    const aliasDir = path.join(root, "alias");
    const mainFile = path.join(root, "main.ts");

    await fsp.mkdir(root, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDir, "index.ts"), "export const secret = 1;\n", "utf8");
    await fsp.writeFile(mainFile, 'import { secret } from "./alias";\nexport const leaked = secret;\n', "utf8");

    const linked = await tryCreateDirectorySymlink(outsideDir, aliasDir);
    if (!linked) return;

    await expect(resolveSpecifier(mainFile, "./alias", root)).resolves.toEqual({ external: "./alias" });
  });

  it("resolves a Python namespace package directory that contains an importable module", async () => {
    const root = await mkTmpDir("dg-resolve-python-namespace-dir-");
    const pkgDir = path.join(root, "nspkg");
    const fromFile = path.join(root, "main.py");

    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(path.join(pkgDir, "mod.py"), "VALUE = 1\n", "utf8");
    await fsp.writeFile(fromFile, "import nspkg\n", "utf8");

    clearImportResolutionCaches();
    await expect(resolvePythonModule(root, fromFile, "nspkg", 0)).resolves.toBe(pkgDir.replace(/\\/g, "/"));
    await expect(resolvePathLikeModule(root, "nspkg")).resolves.toBeNull();
  });

  it("does not resolve a Python directory with no importable module content", async () => {
    const root = await mkTmpDir("dg-resolve-python-empty-dir-");
    const pkgDir = path.join(root, "emptypkg");
    const fromFile = path.join(root, "main.py");

    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(fromFile, "import emptypkg\n", "utf8");

    clearImportResolutionCaches();
    await expect(resolvePythonModule(root, fromFile, "emptypkg", 0)).resolves.toEqual({ external: "emptypkg" });
    await expect(resolvePathLikeModule(root, "emptypkg")).resolves.toBeNull();

    const graph = await collectGraph(root, [fromFile.replace(/\\/g, "/")]);
    expect(graph.edges.filter((edge) => edge.to.type === "file")).toEqual([]);
  });

  it("resolves a Python package directory to __init__.py", async () => {
    const root = await mkTmpDir("dg-resolve-python-init-dir-");
    const pkgDir = path.join(root, "pkg");
    const initFile = path.join(pkgDir, "__init__.py");
    const fromFile = path.join(root, "main.py");

    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(initFile, "VALUE = 1\n", "utf8");
    await fsp.writeFile(fromFile, "import pkg\n", "utf8");

    clearImportResolutionCaches();
    await expect(resolvePythonModule(root, fromFile, "pkg", 0)).resolves.toBe(initFile.replace(/\\/g, "/"));
  });

  it("resolves a Go package directory to a source file in that directory", async () => {
    const root = await mkTmpDir("dg-resolve-go-pkg-dir-");
    const pkgDir = path.join(root, "foo");
    const pkgFile = path.join(pkgDir, "foo.go");
    const fromFile = path.join(root, "main.go");

    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(path.join(root, "go.mod"), "module example.com/app\n\ngo 1.22\n", "utf8");
    await fsp.writeFile(pkgFile, "package foo\n\nfunc Helper() {}\n", "utf8");
    await fsp.writeFile(fromFile, 'package main\n\nimport "example.com/app/foo"\n', "utf8");

    const resolved = await resolveGoImportPath(root, fromFile, "example.com/app/foo");
    expect(resolved?.replace(/\\/g, "/")).toBe(pkgFile.replace(/\\/g, "/"));

    const specifier = await resolveImportSpecifier(root, fromFile, "example.com/app/foo", "go");
    expect(typeof specifier).toBe("string");
    if (typeof specifier === "string") {
      expect(specifier.replace(/\\/g, "/")).toBe(pkgFile.replace(/\\/g, "/"));
    }
  });

  it.each(["c", "cpp"] as const)(
    "keeps an unresolved literal %s include external despite decoys",
    async (languageId) => {
      const root = await mkTmpDir(`dg-resolve-c-family-literal-decoys-${languageId}-`);
      const sourceFile = path.join(root, languageId === "c" ? "main.c" : "main.cpp");
      const configDir = path.join(root, "config");
      const nodeModulesDir = path.join(root, "node_modules", "config");
      const workspaceDir = path.join(root, "packages", "config");

      await fsp.mkdir(configDir, { recursive: true });
      await fsp.mkdir(nodeModulesDir, { recursive: true });
      await fsp.mkdir(workspaceDir, { recursive: true });
      await fsp.writeFile(sourceFile, '#include "config"\n', "utf8");
      await fsp.writeFile(path.join(root, "config.ts"), "export const decoy = 1;\n", "utf8");
      await fsp.writeFile(path.join(configDir, "index.ts"), "export const decoy = 2;\n", "utf8");
      await fsp.writeFile(
        path.join(nodeModulesDir, "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await fsp.writeFile(path.join(nodeModulesDir, "index.ts"), "export const decoy = 3;\n", "utf8");
      await fsp.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ private: true, workspaces: ["packages/*"] }),
        "utf8",
      );
      await fsp.writeFile(
        path.join(workspaceDir, "package.json"),
        JSON.stringify({ name: "config", main: "index.ts" }),
        "utf8",
      );
      await fsp.writeFile(path.join(workspaceDir, "index.ts"), "export const decoy = 4;\n", "utf8");
      await fsp.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { config: ["config.ts"] } } }),
        "utf8",
      );

      clearImportResolutionCaches();
      const { matchPath } = await loadNearestTsconfigFor(sourceFile, root);
      const workspaceConfig = await loadWorkspaceConfig(root);

      await expect(
        resolveImportSpecifier(root, sourceFile, "config", languageId, {
          includeForm: "literal",
          ...(matchPath ? { matchPath } : {}),
          ...(workspaceConfig ? { workspaceConfig } : {}),
          resolveNodeModules: true,
          resolutionHints: ["."],
        }),
      ).resolves.toEqual({ external: "config" });
    },
  );

  it.each(["c", "cpp"] as const)("uses exact-file matching for extensionless angle %s includes", async (languageId) => {
    const root = await mkTmpDir(`dg-resolve-c-family-angle-decoys-${languageId}-`);
    const sourceFile = path.join(root, languageId === "c" ? "main.c" : "main.cpp");
    const includeDir = path.join(root, "include");
    const exactFile = path.join(includeDir, "exact");

    await fsp.mkdir(path.join(includeDir, "config"), { recursive: true });
    await fsp.writeFile(sourceFile, "#include <config>\n", "utf8");
    await fsp.writeFile(path.join(includeDir, "config.ts"), "export const decoy = 1;\n", "utf8");
    await fsp.writeFile(path.join(includeDir, "config", "index.ts"), "export const decoy = 2;\n", "utf8");
    await fsp.writeFile(exactFile, "int exact(void);\n", "utf8");

    clearImportResolutionCaches();
    await expect(
      resolveImportSpecifier(root, sourceFile, "config", languageId, {
        includeForm: "angle",
        resolutionHints: ["include"],
      }),
    ).resolves.toEqual({ external: "config" });

    const resolved = await resolveImportSpecifier(root, sourceFile, "exact", languageId, {
      includeForm: "angle",
      resolutionHints: ["include"],
    });
    expect(typeof resolved).toBe("string");
    expect(String(resolved).replace(/\\/g, "/")).toBe(exactFile.replace(/\\/g, "/"));
  });

  it.each(["c", "cpp"] as const)(
    "resolves hinted angle %s includes with parent segments inside projectRoot and keeps outside-root paths external",
    async (languageId) => {
      const parent = await mkTmpDir(`dg-resolve-c-family-angle-parent-${languageId}-`);
      const root = path.join(parent, "project");
      const sourceFile = path.join(root, languageId === "c" ? "main.c" : "main.cpp");
      const includeDir = path.join(root, "include");
      const privateDir = path.join(root, "private");
      const secretHeader = path.join(privateDir, "secret.h");
      const secretExact = path.join(privateDir, "secret");
      const decoyDir = path.join(privateDir, "decoy");
      const outsideHeader = path.join(parent, "outside.h");

      await fsp.mkdir(includeDir, { recursive: true });
      await fsp.mkdir(decoyDir, { recursive: true });
      await fsp.writeFile(sourceFile, "#include <../private/secret.h>\n", "utf8");
      await fsp.writeFile(secretHeader, "int secret(void);\n", "utf8");
      await fsp.writeFile(secretExact, "int secret_exact(void);\n", "utf8");
      await fsp.writeFile(path.join(privateDir, "decoy.ts"), "export const decoy = 1;\n", "utf8");
      await fsp.writeFile(path.join(decoyDir, "index.ts"), "export const decoy = 2;\n", "utf8");
      await fsp.writeFile(outsideHeader, "int leaked(void);\n", "utf8");

      clearImportResolutionCaches();
      const hintOpts = { includeForm: "angle" as const, resolutionHints: ["include"] };

      const sibling = await resolveImportSpecifier(root, sourceFile, "../private/secret.h", languageId, hintOpts);
      expect(typeof sibling).toBe("string");
      expect(String(sibling).replace(/\\/g, "/")).toBe(secretHeader.replace(/\\/g, "/"));

      const bracketed = await resolveImportSpecifier(root, sourceFile, "<../private/secret.h>", languageId, hintOpts);
      expect(typeof bracketed).toBe("string");
      expect(String(bracketed).replace(/\\/g, "/")).toBe(secretHeader.replace(/\\/g, "/"));

      const exact = await resolveImportSpecifier(root, sourceFile, "../private/secret", languageId, hintOpts);
      expect(typeof exact).toBe("string");
      expect(String(exact).replace(/\\/g, "/")).toBe(secretExact.replace(/\\/g, "/"));

      await expect(resolveImportSpecifier(root, sourceFile, "../private/decoy", languageId, hintOpts)).resolves.toEqual(
        {
          external: "../private/decoy",
        },
      );

      const inProjectAbsolute = await resolveImportSpecifier(root, sourceFile, secretHeader, languageId, hintOpts);
      expect(typeof inProjectAbsolute).toBe("string");
      expect(String(inProjectAbsolute).replace(/\\/g, "/")).toBe(secretHeader.replace(/\\/g, "/"));

      await expect(resolveImportSpecifier(root, sourceFile, "../../outside.h", languageId, hintOpts)).resolves.toEqual({
        external: "../../outside.h",
      });
      await expect(resolveImportSpecifier(root, sourceFile, outsideHeader, languageId, hintOpts)).resolves.toEqual({
        external: outsideHeader,
      });
    },
  );

  it.each(["c", "cpp"] as const)(
    "resolves an exact literal %s include inside a configured include root",
    async (languageId) => {
      const root = await mkTmpDir(`dg-resolve-c-family-literal-hint-${languageId}-`);
      const sourceFile = path.join(root, languageId === "c" ? "main.c" : "main.cpp");
      const includeDir = path.join(root, "include");
      const hintFile = path.join(includeDir, "config");

      await fsp.mkdir(includeDir, { recursive: true });
      await fsp.writeFile(hintFile, "int cfg(void);\n", "utf8");
      await fsp.writeFile(sourceFile, '#include "config"\n', "utf8");

      clearImportResolutionCaches();
      const resolved = await resolveImportSpecifier(root, sourceFile, "config", languageId, {
        includeForm: "literal",
        resolutionHints: ["include"],
      });
      expect(typeof resolved).toBe("string");
      expect(String(resolved).replace(/\\/g, "/")).toBe(hintFile.replace(/\\/g, "/"));
    },
  );

  it("keeps C++ namespace exports and local using declarations out of bare import lookup", async () => {
    useTypeScriptEngine("C export lookup");
    const root = await mkTmpDir("cg-cpp-import-scope-");
    const header = path.join(root, "api.hpp").replace(/\\/g, "/");
    const consumer = path.join(root, "use.cpp").replace(/\\/g, "/");
    const source = [
      '#include "api.hpp"',
      "int invalid() { return run(); }",
      "int valid() { return tools::run(); }",
      "int plain() { return global(); }",
      "int invalid_scoped() { return scoped_run(); }",
      "int exposed_call() { return exposed(); }",
      "int alias_call() { return alias::run(); }",
      "int inline_call() { return versioned(); }",
      "int qualified_inline_call() { return v1::versioned(); }",
      "int nested_inline_call() { return outer::visible(); }",
      "int invalid_nested_inline_call() { return visible(); }",
      "int inline_alias() { return exported_only(); }",
      "int qualified_inline_alias() { return current::exported_only(); }",
      "int nested_inline_alias() { return enclosing::nested_only(); }",
      "int qualified_nested_inline_alias() { return enclosing::nested::nested_only(); }",
      "int invalid_nested_inline_alias() { return nested_only(); }",
    ];
    try {
      await fsp.writeFile(
        header,
        [
          "namespace tools {",
          "int run();",
          "int scoped_run();",
          "int exposed();",
          "}",
          "int global();",
          "using tools::exposed;",
          "inline void local() { using tools::scoped_run; }",
          "namespace alias { using tools::run; }",
          "inline namespace v1 { int versioned(); }",
          "namespace outer { inline namespace v2 { int visible(); } }",
          "namespace original { int exported_only(); int nested_only(); }",
          "inline namespace current { using original::exported_only; }",
          "namespace enclosing { inline namespace nested { using original::nested_only; } }",
        ].join("\n"),
      );
      await fsp.writeFile(consumer, source.join("\n"));
      const index = await createTestIndexFromFiles(root, [header, consumer]);
      for (const [line, name, definitionLine] of [
        [2, "run", undefined],
        [3, "run", 2],
        [4, "global", 6],
        [5, "scoped_run", undefined],
        [6, "exposed", 4],
        [7, "run", 2],
        [8, "versioned", 10],
        [9, "versioned", 10],
        [10, "visible", 11],
        [11, "visible", undefined],
        [12, "exported_only", 12],
        [13, "exported_only", 12],
        [14, "nested_only", 12],
        [15, "nested_only", 12],
        [16, "nested_only", undefined],
      ] as const) {
        const result = await goToDefinition(index, {
          file: consumer,
          line,
          column: source[line - 1]!.indexOf(`${name}()`) + 1,
        });
        if (definitionLine === undefined) {
          expect(result.status).toBe("not_found");
        } else {
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected a visible C++ export");
          expect(result.definition.file).toBe(header);
          expect(result.definition.range.start.line).toBe(definitionLine);
        }
      }
      const references = await findReferences(index, { file: header, line: 2, column: 5 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected namespace function references");
      expect(
        references.references
          .filter((reference) => reference.file === consumer)
          .map((reference) => reference.range.start.line),
      ).toEqual([3, 7]);
      const exports = resolveModuleExports(index, header, { allowLocalFallback: false });
      expect([...exports.keys()].sort()).toEqual(
        [
          "tools",
          "tools::run",
          "tools::scoped_run",
          "tools::exposed",
          "global",
          "exposed",
          "local",
          "alias",
          "alias::run",
          "v1",
          "v1::versioned",
          "versioned",
          "outer",
          "outer::v2",
          "outer::v2::visible",
          "outer::visible",
          "original",
          "original::exported_only",
          "original::nested_only",
          "current",
          "current::exported_only",
          "exported_only",
          "enclosing",
          "enclosing::nested",
          "enclosing::nested::nested_only",
          "enclosing::nested_only",
        ].sort(),
      );
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === consumer)
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name])
          .sort(),
      ).toEqual([
        ["alias_call", "run"],
        ["exposed_call", "exposed"],
        ["inline_alias", "exported_only"],
        ["inline_call", "versioned"],
        ["nested_inline_alias", "nested_only"],
        ["nested_inline_call", "visible"],
        ["plain", "global"],
        ["qualified_inline_alias", "exported_only"],
        ["qualified_inline_call", "versioned"],
        ["qualified_nested_inline_alias", "nested_only"],
        ["valid", "run"],
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps C struct tag and typedef exports distinct and selects each by kind", async () => {
    useTypeScriptEngine("C export lookup");
    const root = await mkTmpDir("cg-c-tag-typedef-exports-");
    const header = path.join(root, "api.h").replace(/\\/g, "/");
    const consumer = path.join(root, "main.c").replace(/\\/g, "/");
    try {
      await fsp.writeFile(
        header,
        [
          "struct Item { int value; };",
          "typedef struct Item Item;",
          "struct OnlyTag { int n; };",
          "typedef int OnlyAlias;",
          "int pick(int value);",
          "int pick(int value) { return value; }",
          "enum Color { RED };",
          "typedef enum Color Color;",
          "",
        ].join("\n"),
        "utf8",
      );
      await fsp.writeFile(consumer, '#include "api.h"\nstruct Item item;\nItem alias;\n', "utf8");
      const index = await createTestIndexFromFiles(root, [header, consumer]);

      // The struct tag namespace and the typedef name are separate C symbols, so each preferred
      // kind selects its own declaration instead of the other namespace's row.
      for (const [kind, line] of [
        [SymbolKind.Class, 1],
        [SymbolKind.TypeAlias, 2],
      ] as const) {
        const resolved = resolveExport(index, header, "Item", { preferredKind: kind, allowLocalFallback: false });
        expect(resolved?.kind).toBe("resolved");
        if (resolved?.kind !== "resolved") throw new Error("Expected a distinct C export for the preferred kind");
        expect(resolved.def.kind).toBe(kind);
        expect(resolved.def.range.start.line).toBe(line);
      }

      // Without a namespace, both symbols remain candidates rather than choosing the tag.
      expect(resolveExport(index, header, "Item", { allowLocalFallback: false })).toBeNull();
      expect(
        resolveExport(index, header, "Color", { preferredKind: SymbolKind.TypeAlias, allowLocalFallback: false }),
      ).toBeNull();
      for (const [cNamespace, line] of [
        ["tag", 7],
        ["ordinary", 8],
      ] as const) {
        const resolved = resolveExport(index, header, "Color", { cNamespace, allowLocalFallback: false });
        expect(resolved?.kind).toBe("resolved");
        if (resolved?.kind !== "resolved") throw new Error("Expected a distinct C namespace");
        expect(resolved.def.range.start.line).toBe(line);
      }

      // A kind preference excludes the other namespace rather than falling back to it.
      expect(
        resolveExport(index, header, "OnlyAlias", { preferredKind: SymbolKind.Class, allowLocalFallback: false }),
      ).toBeNull();
      expect(
        resolveExport(index, header, "OnlyTag", { preferredKind: SymbolKind.TypeAlias, allowLocalFallback: false }),
      ).toBeNull();

      // A prototype and its definition collapse into one callable export.
      const pick = resolveExport(index, header, "pick", { allowLocalFallback: false });
      expect(pick?.kind).toBe("resolved");
      if (pick?.kind !== "resolved") throw new Error("Expected the C function export");
      expect(pick.def.kind).toBe(SymbolKind.Function);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves C++ exports and using aliases for one callable redeclaration group", async () => {
    useTypeScriptEngine("a likely definition");
    const root = await mkTmpDir("dg-cpp-export-redeclaration-");
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "namespace tools {",
        "int run();",
        "int run() { return 1; }",
        "int pick(int);",
        "int pick(double);",
        "}",
        "namespace alias { using tools::run; using tools::pick; }",
        "int via_alias() { return alias::run(); }",
        "int direct() { return tools::run(); }",
        "int ambiguous() { return alias::pick(1); }",
      ];
      await fsp.writeFile(file, lines.join("\n"));
      const index = await createTestIndexFromFiles(root, [file]);
      for (const line of [8, 9]) {
        const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.indexOf("run") + 1 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected one callable entity");
        expect(result.definition.range.start.line).toBe(3);
      }
      expect((await goToDefinition(index, { file, line: 10, column: lines[9]!.indexOf("pick") + 1 })).status).toBe(
        "not_found",
      );
      const exported = resolveModuleExports(index, file, { allowLocalFallback: false });
      expect(exported.get("tools::run")?.kind).toBe("resolved");
      expect(exported.get("alias::run")?.kind).toBe("resolved");
      expect(exported.has("tools::pick")).toBe(false);
      const refs = await findReferences(index, { file, line: 2, column: 5 });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected callable references");
      expect(refs.references.map((ref) => ref.range.start.line)).toEqual(expect.arrayContaining([2, 3, 8, 9]));
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [graph.nodes.get(edge.from)?.name, graph.nodes.get(edge.to)?.name])
          .sort(),
      ).toEqual([
        ["direct", "run"],
        ["via_alias", "run"],
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["c", "cpp"] as const)("keeps a macro %s include external despite decoys", async (languageId) => {
    const root = await mkTmpDir(`dg-resolve-c-family-macro-decoys-${languageId}-`);
    const sourceFile = path.join(root, languageId === "c" ? "main.c" : "main.cpp");
    const nodeModulesDir = path.join(root, "node_modules", "HEADER");
    const workspaceDir = path.join(root, "packages", "HEADER");
    const moduleFile = path.join(root, "declaring.cpp");

    await fsp.mkdir(nodeModulesDir, { recursive: true });
    await fsp.mkdir(workspaceDir, { recursive: true });
    await fsp.writeFile(sourceFile, ['#define HEADER "x.h"', "#include HEADER", ""].join("\n"), "utf8");
    await fsp.writeFile(moduleFile, "export module HEADER;\n", "utf8");
    await fsp.writeFile(path.join(root, "HEADER.ts"), "export const decoy = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(nodeModulesDir, "package.json"),
      JSON.stringify({ name: "HEADER", main: "index.ts" }),
      "utf8",
    );
    await fsp.writeFile(path.join(nodeModulesDir, "index.ts"), "export const decoy = 2;\n", "utf8");
    await fsp.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/*"] }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(workspaceDir, "package.json"),
      JSON.stringify({ name: "HEADER", main: "index.ts" }),
      "utf8",
    );
    await fsp.writeFile(path.join(workspaceDir, "index.ts"), "export const decoy = 3;\n", "utf8");

    clearImportResolutionCaches();
    const workspaceConfig = await loadWorkspaceConfig(root);
    if (languageId === "cpp") {
      await expect(
        resolveImportSpecifier(root, sourceFile, "HEADER", languageId, {
          ...(workspaceConfig ? { workspaceConfig } : {}),
          resolveNodeModules: true,
          resolutionHints: ["."],
        }),
      ).resolves.toBe(moduleFile.replace(/\\/g, "/"));
    }

    await expect(
      resolveImportSpecifier(root, sourceFile, "HEADER", languageId, {
        includeForm: "macro",
        ...(workspaceConfig ? { workspaceConfig } : {}),
        resolveNodeModules: true,
        resolutionHints: ["."],
      }),
    ).resolves.toEqual({ external: "HEADER" });
  });
});

describe("Implicit compilation-unit peers", () => {
  function peerKeys(peers: { files: ReadonlySet<string> }): Set<string> {
    return new Set(Array.from(peers.files, (file) => fileIdentityKey(file)));
  }

  it("keeps Go package peers directory-exact even when the same package spelling exists in another directory", async () => {
    const root = await mkTmpDir("dg-go-unit-peers-");
    try {
      await fsp.mkdir(path.join(root, "other"), { recursive: true });
      const packageFile = path.join(root, "a.go").replace(/\\/g, "/");
      const siblingFile = path.join(root, "b.go").replace(/\\/g, "/");
      const decoyFile = path.join(root, "other", "c.go").replace(/\\/g, "/");
      await fsp.writeFile(packageFile, "package p\nfunc Shared() int { return 1 }\n", "utf8");
      await fsp.writeFile(siblingFile, "package p\nfunc Use() int { return Shared() }\n", "utf8");
      await fsp.writeFile(decoyFile, "package p\nfunc Other() int { return 1 }\n", "utf8");

      const index = await createTestIndexFromFiles(root, [packageFile, siblingFile, decoyFile]);
      const packagePeers = getCompilationUnitPeers(index, packageFile);
      expect(peerKeys(packagePeers)).toEqual(new Set([fileIdentityKey(packageFile), fileIdentityKey(siblingFile)]));
      // A Go package is exactly one directory, so the spelling in `other/` is a different
      // package and cannot make this unit's boundary unproven.
      expect(packagePeers.complete).toBe(true);

      const decoyPeers = getCompilationUnitPeers(index, decoyFile);
      expect(peerKeys(decoyPeers)).toEqual(new Set([fileIdentityKey(decoyFile)]));
      expect(decoyPeers.complete).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("groups Java and Kotlin same-package siblings and rejects same-named declarations in other packages", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkTmpDir("dg-jvm-unit-peers-");
    try {
      const javaFile = path.join(root, "Target.java").replace(/\\/g, "/");
      const kotlinFile = path.join(root, "Lib.kt").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.java").replace(/\\/g, "/");
      await fsp.writeFile(javaFile, "package p;\npublic class Target {}\n", "utf8");
      await fsp.writeFile(kotlinFile, "package p\nclass Lib\n", "utf8");
      await fsp.writeFile(decoyFile, "package q;\npublic class Target {}\n", "utf8");

      const index = await createTestIndexFromFiles(root, [javaFile, kotlinFile, decoyFile]);
      // Java and Kotlin share the JVM package namespace, so same-package siblings in both
      // languages are peers while a same-named class in another package is not.
      const peers = getCompilationUnitPeers(index, javaFile);
      expect(peerKeys(peers)).toEqual(new Set([fileIdentityKey(javaFile), fileIdentityKey(kotlinFile)]));
      expect(peers.complete).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("marks a JVM unit incomplete when the same package exists in another directory", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkTmpDir("dg-jvm-unit-incomplete-");
    try {
      await fsp.mkdir(path.join(root, "other"), { recursive: true });
      const targetFile = path.join(root, "Target.java").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.java").replace(/\\/g, "/");
      const extraFile = path.join(root, "other", "Extra.java").replace(/\\/g, "/");
      await fsp.writeFile(targetFile, "package p;\npublic class Target {}\n", "utf8");
      await fsp.writeFile(useFile, "package p;\nclass Use {}\n", "utf8");
      await fsp.writeFile(extraFile, "package p;\nclass Extra {}\n", "utf8");

      const index = await createTestIndexFromFiles(root, [targetFile, useFile, extraFile]);
      const peers = getCompilationUnitPeers(index, useFile);
      expect(peerKeys(peers)).toEqual(new Set([fileIdentityKey(targetFile), fileIdentityKey(useFile)]));
      // Directory-only evidence cannot prove whether the package also covers `other/`, so the
      // peer set is retained but the boundary is reported unproven.
      expect(peers.complete).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("groups C# same-namespace files, relates global-namespace files, and rejects other namespaces", async () => {
    const root = await mkTmpDir("dg-csharp-unit-peers-");
    try {
      const targetFile = path.join(root, "Target.cs").replace(/\\/g, "/");
      const globalFile = path.join(root, "Global.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
      await fsp.writeFile(targetFile, "namespace P; public class Target {}\n", "utf8");
      await fsp.writeFile(globalFile, "public class Global {}\n", "utf8");
      await fsp.writeFile(useFile, "namespace P; class Use { Global Make() => new Global(); }\n", "utf8");
      await fsp.writeFile(decoyFile, "namespace Q; public class Target {}\n", "utf8");

      const index = await createTestIndexFromFiles(root, [targetFile, globalFile, useFile, decoyFile]);
      const targetPeers = getCompilationUnitPeers(index, targetFile);
      expect(peerKeys(targetPeers)).toEqual(
        new Set([fileIdentityKey(targetFile), fileIdentityKey(globalFile), fileIdentityKey(useFile)]),
      );
      expect(targetPeers.complete).toBe(true);

      // Global-namespace declarations are visible from every namespace, so a global-namespace
      // file relates to the whole unit.
      const globalPeers = getCompilationUnitPeers(index, globalFile);
      expect(peerKeys(globalPeers)).toEqual(
        new Set([
          fileIdentityKey(targetFile),
          fileIdentityKey(globalFile),
          fileIdentityKey(useFile),
          fileIdentityKey(decoyFile),
        ]),
      );

      // A use inside `namespace P` names the global declaration without any using directive.
      const useGoto = await goToDefinition(index, {
        file: useFile,
        line: 1,
        column: "namespace P; class Use { Global Make() => new Global(); }".indexOf("Global") + 1,
      });
      expect(useGoto.status).toBe("ok");
      if (useGoto.status === "ok") {
        expect(useGoto.definition.file).toBe(globalFile);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("treats the Swift directory as the module boundary and reports incomplete when Swift files live elsewhere", async () => {
    const flatRoot = await mkTmpDir("dg-swift-unit-flat-");
    const nestedRoot = await mkTmpDir("dg-swift-unit-nested-");
    try {
      const apiFile = path.join(flatRoot, "Api.swift").replace(/\\/g, "/");
      const useFile = path.join(flatRoot, "Use.swift").replace(/\\/g, "/");
      await fsp.writeFile(apiFile, "func target(_ value: Int) -> Int { return value }\n", "utf8");
      await fsp.writeFile(useFile, "func caller() -> Int { return target(1) }\n", "utf8");
      const flatIndex = await createTestIndexFromFiles(flatRoot, [apiFile, useFile]);
      const flatPeers = getCompilationUnitPeers(flatIndex, apiFile);
      expect(peerKeys(flatPeers)).toEqual(new Set([fileIdentityKey(apiFile), fileIdentityKey(useFile)]));
      expect(flatPeers.complete).toBe(true);

      await fsp.mkdir(path.join(nestedRoot, "sub"), { recursive: true });
      const nestedApi = path.join(nestedRoot, "Api.swift").replace(/\\/g, "/");
      const nestedUse = path.join(nestedRoot, "Use.swift").replace(/\\/g, "/");
      const subFile = path.join(nestedRoot, "sub", "Sub.swift").replace(/\\/g, "/");
      await fsp.writeFile(nestedApi, "func target(_ value: Int) -> Int { return value }\n", "utf8");
      await fsp.writeFile(nestedUse, "func caller() -> Int { return target(1) }\n", "utf8");
      await fsp.writeFile(subFile, "func other() -> Int { return 1 }\n", "utf8");
      const nestedIndex = await createTestIndexFromFiles(nestedRoot, [nestedApi, nestedUse, subFile]);
      const nestedPeers = getCompilationUnitPeers(nestedIndex, nestedApi);
      expect(peerKeys(nestedPeers)).toEqual(new Set([fileIdentityKey(nestedApi), fileIdentityKey(nestedUse)]));
      // Swift module membership is not declared in source: another directory might belong to
      // the same module, so the boundary stays unproven.
      expect(nestedPeers.complete).toBe(false);
    } finally {
      await fsp.rm(flatRoot, { recursive: true, force: true });
      await fsp.rm(nestedRoot, { recursive: true, force: true });
    }
  });

  it("resolves Java, Kotlin, C#, and Swift same-unit bare names through goToDefinition", async () => {
    const root = await mkTmpDir("dg-unit-peer-goto-");
    try {
      const javaTarget = path.join(root, "JavaTarget.java").replace(/\\/g, "/");
      const javaUse = path.join(root, "JavaUse.java").replace(/\\/g, "/");
      const kotlinTarget = path.join(root, "KotlinTarget.kt").replace(/\\/g, "/");
      const kotlinUse = path.join(root, "KotlinUse.kt").replace(/\\/g, "/");
      const csharpTarget = path.join(root, "CsharpTarget.cs").replace(/\\/g, "/");
      const csharpUse = path.join(root, "CsharpUse.cs").replace(/\\/g, "/");
      const swiftTarget = path.join(root, "SwiftTarget.swift").replace(/\\/g, "/");
      const swiftUse = path.join(root, "SwiftUse.swift").replace(/\\/g, "/");
      const javaUses = "class JavaUse { JavaTarget make() { return new JavaTarget(); } }";
      const kotlinUses = "class KotlinUse { fun make(): KotlinTarget = KotlinTarget() }";
      const csharpUses = "namespace C; class CsharpUse { CsharpTarget Make() => new CsharpTarget(); }";
      const swiftCall = "func swiftCaller() -> Int { return swiftTarget(1) }";
      await fsp.writeFile(javaTarget, "package j;\npublic class JavaTarget {}\n", "utf8");
      await fsp.writeFile(javaUse, `package j;\n${javaUses}\n`, "utf8");
      await fsp.writeFile(kotlinTarget, "package k\nclass KotlinTarget\n", "utf8");
      await fsp.writeFile(kotlinUse, `package k\n${kotlinUses}\n`, "utf8");
      await fsp.writeFile(csharpTarget, "namespace C; public class CsharpTarget {}\n", "utf8");
      await fsp.writeFile(csharpUse, `${csharpUses}\n`, "utf8");
      await fsp.writeFile(swiftTarget, "func swiftTarget(_ value: Int) -> Int { return value }\n", "utf8");
      await fsp.writeFile(swiftUse, `${swiftCall}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [
        javaTarget,
        javaUse,
        kotlinTarget,
        kotlinUse,
        csharpTarget,
        csharpUse,
        swiftTarget,
        swiftUse,
      ]);

      // Return-type and constructor uses both navigate to the same-unit declaration.
      const javaOccurrences = [javaUses.indexOf("JavaTarget"), javaUses.lastIndexOf("JavaTarget")];
      for (const occurrence of javaOccurrences) {
        const javaGoto = await goToDefinition(index, {
          file: javaUse,
          line: 2,
          column: occurrence + 1,
        });
        expect(javaGoto.status).toBe("ok");
        if (javaGoto.status === "ok") {
          expect(javaGoto.definition.file).toBe(javaTarget);
          expect(javaGoto.definition.range.start.line).toBe(2);
        }
      }
      const kotlinOccurrences = [kotlinUses.indexOf("KotlinTarget"), kotlinUses.lastIndexOf("KotlinTarget")];
      for (const occurrence of kotlinOccurrences) {
        const kotlinGoto = await goToDefinition(index, {
          file: kotlinUse,
          line: 2,
          column: occurrence + 1,
        });
        expect(kotlinGoto.status).toBe("ok");
        if (kotlinGoto.status === "ok") {
          expect(kotlinGoto.definition.file).toBe(kotlinTarget);
        }
      }
      const csharpOccurrences = [csharpUses.indexOf("CsharpTarget"), csharpUses.lastIndexOf("CsharpTarget")];
      for (const occurrence of csharpOccurrences) {
        const csharpGoto = await goToDefinition(index, {
          file: csharpUse,
          line: 1,
          column: occurrence + 1,
        });
        expect(csharpGoto.status).toBe("ok");
        if (csharpGoto.status === "ok") {
          expect(csharpGoto.definition.file).toBe(csharpTarget);
        }
      }
      const swiftGoto = await goToDefinition(index, {
        file: swiftUse,
        line: 1,
        column: swiftCall.indexOf("swiftTarget") + 1,
      });
      expect(swiftGoto.status).toBe("ok");
      if (swiftGoto.status === "ok") {
        expect(swiftGoto.definition.file).toBe(swiftTarget);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("leaves Java unnamed-package siblings unresolved across files with incomplete unit coverage", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await mkTmpDir("dg-java-unnamed-unit-");
    try {
      const siblingFile = path.join(root, "Sibling.java").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.java").replace(/\\/g, "/");
      const uses = "class Use { Sibling make() { return new Sibling(); } }";
      await fsp.writeFile(siblingFile, "class Sibling {}\n", "utf8");
      await fsp.writeFile(useFile, `${uses}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [siblingFile, useFile]);
      const peers = getCompilationUnitPeers(index, useFile);
      expect(peerKeys(peers)).toEqual(new Set([fileIdentityKey(useFile)]));
      expect(peers.complete).toBe(false);

      // The unnamed package has no provable unit beyond the file, so the sibling stays
      // unresolved instead of being matched by name.
      const useGoto = await goToDefinition(index, {
        file: useFile,
        line: 1,
        column: uses.indexOf("Sibling") + 1,
      });
      expect(useGoto.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps module-per-file languages at self-only complete peers", async () => {
    const root = await mkTmpDir("dg-module-per-file-peers-");
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.ts").replace(/\\/g, "/");
      await fsp.writeFile(sourceFile, "export function helper() { return 1; }\n", "utf8");
      await fsp.writeFile(mainFile, 'import { helper } from "./source";\nexport const used = helper();\n', "utf8");

      const index = await createTestIndexFromFiles(root, [sourceFile, mainFile]);
      for (const file of [sourceFile, mainFile]) {
        const peers = getCompilationUnitPeers(index, file);
        expect(peerKeys(peers)).toEqual(new Set([fileIdentityKey(file)]));
        expect(peers.complete).toBe(true);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a static import of an overloaded method by argument count", async () => {
    useTypeScriptEngine("a Java or Kotlin call among overloads");
    const root = await mkTmpDir("dg-java-static-overload-");
    const calc = [
      "package calc;",
      "",
      "public class Calc {",
      "    public static int add(int a, int b) { return a + b; }",
      "    public static int add(int a, int b, int c) { return a + b + c; }",
      "}",
      "",
    ].join("\n");
    const amb = [
      "package amb;",
      "",
      "public class Amb {",
      "    public static int hit(int a, int b) { return 1; }",
      "    public static int hit(int a, int b, int... rest) { return 2; }",
      "}",
      "",
    ].join("\n");
    const decoy = [
      "package other;",
      "",
      "public class Other {",
      "    public static int add(int a, int b, int c) { return -1; }",
      "    public static int hit(int a, int b, int c) { return -1; }",
      "}",
      "",
    ].join("\n");
    const use = [
      "package app;",
      "",
      "import static calc.Calc.add;",
      "import static amb.Amb.hit;",
      "",
      "public class App {",
      "    public int two() { return add(1, 2); }",
      "    public int three() { return add(1, 2, 3); }",
      "    public int both() { return hit(1, 2); }",
      "    public int rest() { return hit(1, 2, 3); }",
      "}",
      "",
    ].join("\n");
    const calcFile = path.join(root, "calc", "Calc.java");
    const ambFile = path.join(root, "amb", "Amb.java");
    const decoyFile = path.join(root, "other", "Other.java");
    const useFile = path.join(root, "app", "App.java");
    const columnOf = (source: string, line: number, token: string): number => {
      const index = source.split("\n")[line - 1]?.lastIndexOf(token) ?? -1;
      if (index < 0) throw new Error(`missing ${token} on line ${line}`);
      return index + 1;
    };
    try {
      await fsp.mkdir(path.dirname(calcFile), { recursive: true });
      await fsp.mkdir(path.dirname(ambFile), { recursive: true });
      await fsp.mkdir(path.dirname(decoyFile), { recursive: true });
      await fsp.mkdir(path.dirname(useFile), { recursive: true });
      await fsp.writeFile(calcFile, calc);
      await fsp.writeFile(ambFile, amb);
      await fsp.writeFile(decoyFile, decoy);
      await fsp.writeFile(useFile, use);
      const index = await buildProjectIndex(root, { cache: "off" });
      const at = async (file: string, source: string, line: number, token: string) =>
        goToDefinition(index, { file, line, column: columnOf(source, line, token) });
      const two = await at(useFile, use, 7, "add");
      const three = await at(useFile, use, 8, "add");
      const both = await at(useFile, use, 9, "hit");
      const rest = await at(useFile, use, 10, "hit");
      const decoyAdd = await at(decoyFile, decoy, 4, "add");
      expect(two.status).toBe("ok");
      expect(three.status).toBe("ok");
      expect(rest.status).toBe("ok");
      expect(both.status).toBe("not_found");
      expect(decoyAdd.status).toBe("ok");
      if (two.status !== "ok" || three.status !== "ok" || rest.status !== "ok" || decoyAdd.status !== "ok") {
        throw new Error("expected static overload targets");
      }
      expect(fileIdentityKey(two.definition.file)).toBe(fileIdentityKey(calcFile));
      expect(two.definition.range.start.line).toBe(4);
      expect(three.definition.range.start.line).toBe(5);
      expect(fileIdentityKey(rest.definition.file)).toBe(fileIdentityKey(ambFile));
      expect(rest.definition.range.start.line).toBe(5);
      expect(fileIdentityKey(two.definition.file)).not.toBe(fileIdentityKey(decoyFile));
      expect(fileIdentityKey(three.definition.file)).not.toBe(fileIdentityKey(decoyFile));

      const useLines = async (file: string, source: string, line: number, token: string) => {
        const refs = await findReferences(index, { file, line, column: columnOf(source, line, token) });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("expected references");
        return refs.references
          .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(useFile))
          .map((ref) => ref.range.start.line);
      };
      const twoRefs = await useLines(calcFile, calc, 4, "add");
      const threeRefs = await useLines(calcFile, calc, 5, "add");
      const decoyRefs = await useLines(decoyFile, decoy, 4, "add");
      expect(twoRefs).toContain(7);
      expect(twoRefs).not.toContain(8);
      expect(threeRefs).toContain(8);
      expect(threeRefs).not.toContain(7);
      expect(decoyRefs).not.toContain(7);
      expect(decoyRefs).not.toContain(8);
      expect(decoyRefs).not.toContain(9);
      expect(decoyRefs).not.toContain(10);

      const graph = await buildSymbolGraphDetailed(index);
      const callsFrom = (name: string) =>
        graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === name)
          .map((edge) => edge.to);
      expect(callsFrom("two")).toEqual([defNodeId(two.definition)]);
      expect(callsFrom("three")).toEqual([defNodeId(three.definition)]);
      expect(callsFrom("rest")).toEqual([defNodeId(rest.definition)]);
      expect(callsFrom("both")).toEqual([]);
      expect(callsFrom("three")).not.toContain(defNodeId(decoyAdd.definition));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
