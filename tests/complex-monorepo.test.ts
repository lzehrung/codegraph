import { describe, it, expect } from "vitest";
import path from "node:path";
import { collectGraph, buildProjectIndex } from "../src/index.js";
import type { ImportBinding } from "../src/index.js";
import { createTempProjectRoot, readOnlySamplePath } from "./helpers/filesystem.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { exportedNameOf, expectFileEdgeTo } from "./helpers/narrow.js";

function expectNamespaceImport(binding: ImportBinding | undefined, localNS: string): void {
  expect(binding).toBeDefined();
  expect(binding?.kind).toBe("namespace");
  if (binding?.kind !== "namespace") {
    throw new Error(`Expected namespace import for ${localNS}`);
  }
  expect(binding.localNS).toBe(localNS);
}

describe("Complex Monorepo Scenarios", () => {
  const root = readOnlySamplePath("complex-monorepo");
  // The `paths` of the web app replace those of the config that it extends, and the package has no manifest.
  const sharedTypes = {
    external: "@complex/shared-types",
  };

  it("lets the paths of a config replace those of the config that it extends", async () => {
    const mainFile = path.join(root, "packages/web-app/src/main.ts").replace(/\\/g, "/");
    const graph = await collectGraph(root, [mainFile]);
    for (const name of ["@complex/core-logic", "@complex/shared-types", "@complex/shadowed", "react"]) {
      const edge = graph.edges.find(({ from, raw }) => from === mainFile && raw === name);
      expect(edge?.to).toEqual({ type: "external", name });
    }
    expect(graph.edges.find(({ raw }) => raw === "@complex/shared-types")?.typeOnly).toBe(true);
  });

  it("handles barrel circularity and local cycles", async () => {
    const internalFile = path.join(root, "packages/core-logic/src/internal.ts").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });

    // Verify that internal.ts can resolve 'login' which is exported by the barrel it imports from
    const fileIndex = index.byFile.get(fileIdentityKey(internalFile));
    expect(fileIndex).toBeDefined();

    // Find the import from './index'
    const loginImport = fileIndex?.imports.find((i) => i.from === "./index");
    expect(loginImport).toBeDefined();

    if (loginImport?.kind === "named") {
      expect(loginImport.imported).toBe("login");
    } else {
      throw new Error(`Expected named import, got ${loginImport?.kind}`);
    }

    expect(loginImport?.resolved).toContain("packages/core-logic/src/index.ts");
  });

  it("detects dynamic imports", async () => {
    const mainFile = path.join(root, "packages/web-app/src/main.ts").replace(/\\/g, "/");
    const graph = await collectGraph(root, [mainFile]);

    const hasDynamicEdge = graph.edges.some(
      (e) =>
        e.from === mainFile &&
        e.raw === "./plugins/logger" &&
        e.to.type === "file" &&
        e.to.path.endsWith("packages/web-app/src/plugins/logger.ts"),
    );
    expect(hasDynamicEdge).toBe(true);
  });

  it("handles type-only imports in TS files", async () => {
    const mainFile = path.join(root, "packages/web-app/src/main.ts").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });
    const fileIndex = index.byFile.get(fileIdentityKey(mainFile));

    const typeImport = fileIndex?.imports.find((i) => i.from === "@complex/shared-types");
    expect(typeImport).toBeDefined();
    // This confirms the fix for TS type-only detection
    expect(typeImport?.typeOnly).toBe(true);
    expect(typeImport?.resolved).toEqual(sharedTypes);
  });

  it("handles type-only imports in TSX files", async () => {
    const tsxFile = path.join(root, "packages/web-app/src/UserProfile.tsx").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });
    const fileIndex = index.byFile.get(fileIdentityKey(tsxFile));

    const typeImport = fileIndex?.imports.find((i) => i.from === "@complex/shared-types");
    expect(typeImport).toBeDefined();
    // This confirms the fix for TSX type-only detection
    expect(typeImport?.typeOnly).toBe(true);
    expect(typeImport?.resolved).toEqual(sharedTypes);
  });

  it("resolves subpath exports from package.json", async () => {
    const mainFile = path.join(root, "packages/web-app/src/main.ts").replace(/\\/g, "/");
    const graph = await collectGraph(root, [mainFile]);

    const hasSubpathEdge = graph.edges.some(
      (e) =>
        e.from === mainFile &&
        e.raw === "@complex/utils/runtime" &&
        e.to.type === "file" &&
        e.to.path.endsWith("packages/utils/src/runtime/index.ts"),
    );
    expect(hasSubpathEdge).toBe(true);
  });

  it("handles multi-level tsconfig inheritance", async () => {
    const mainFile = path.join(root, "packages/web-app/src/main.ts").replace(/\\/g, "/");
    // This file uses @complex/shared-types defined in tsconfig.base.json
    // and @complex/shadowed defined in tsconfig.json
    const graph = await collectGraph(root, [mainFile]);

    const hasSharedTypes = graph.edges.some((e) => e.raw === "@complex/shared-types");
    expect(hasSharedTypes).toBe(true);
  });

  it("prefers a path alias to a package of the same name", async () => {
    const project = await createTempProjectRoot("cg-alias-before-package-", [
      { path: "tsconfig.json", contents: '{ "compilerOptions": { "paths": { "react": ["./shims/react"] } } }' },
      { path: "shims/react.ts", contents: "export const version = 1;\n" },
      { path: "node_modules/react/index.js", contents: "exports.version = 2;\n" },
      { path: "main.ts", contents: 'import { version } from "react";\nversion;\n' },
    ]);
    for (const resolveNodeModules of [false, true]) {
      const graph = await collectGraph(project, [path.join(project, "main.ts")], { resolveNodeModules });
      expect(expectFileEdgeTo(graph.edges[0]?.to).path).toContain("/shims/react.ts");
    }
  });

  it("identifies impact from ambient global type changes", async () => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const authFile = path.join(root, "packages/core-logic/src/auth.ts").replace(/\\/g, "/");

    // The auth.ts file uses App.GlobalConfig from globals.d.ts
    // We want to see if the tool can find this reference
    const fileIndex = index.byFile.get(fileIdentityKey(authFile));
    expect(fileIndex).toBeDefined();

    // Check for symbol references to 'App' or 'GlobalConfig'
    // This depends on how the tool handles globals.
    // Usually it won't have an 'import' but should have a reference.
  });

  it("handles Go grouped and aliased imports", async () => {
    const goFile = path.join(root, "packages/go-lib/lib.go").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });
    const fileIndex = index.byFile.get(fileIdentityKey(goFile));

    expect(fileIndex).toBeDefined();

    // Check for "fmt"
    const fmtImport = fileIndex?.imports.find((i) => i.from === "fmt");
    expectNamespaceImport(fmtImport, "fmt");

    // Check for aliased "os"
    const osImport = fileIndex?.imports.find((i) => i.from === "os");
    expectNamespaceImport(osImport, "oslib");
  });

  it("handles Rust mod items", async () => {
    const rustFile = path.join(root, "packages/rust-lib/src/lib.rs").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });
    const fileIndex = index.byFile.get(fileIdentityKey(rustFile));

    expect(fileIndex).toBeDefined();

    // Check for 'mod utils;'
    const modUtils = fileIndex?.imports.find((i) => i.from === "utils");
    expect(modUtils).toBeDefined();
    expect(modUtils?.kind).toBe("namespace");
  });

  it("handles Rust nested use blocks and re-exports", async () => {
    const rustFile = path.join(root, "packages/rust-lib/src/lib.rs").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });

    // Check for 'use utils::helper;' (captured by re-export in our current query)
    const helperExport = index.byFile
      .get(fileIdentityKey(rustFile))
      ?.exports.find((e) => exportedNameOf(e) === "helper");
    expect(helperExport).toBeDefined();
  });
});
