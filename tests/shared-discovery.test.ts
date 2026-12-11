import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as gitModule from "../src/util/git.js";
import { isGitRepo } from "../src/util/git.js";
import { fileIdentityKey } from "../src/util/paths.js";
import * as projectFilesModule from "../src/util/project-files.js";
import {
  createProjectDiscoveryContext,
  listProjectFiles,
  listProjectFilesWithGitCandidates,
  readProjectDiscoveryFileText,
  type ProjectDiscoveryContext,
} from "../src/util/project-files.js";
import { clearMemoryCache, computeConfigHash } from "../src/indexer/build-cache.js";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/indexer/build-index.js";
import { goToDefinition } from "../src/index.js";
import type { BuildReport, ProjectIndex } from "../src/indexer/types.js";
import { clearResolutionCaches } from "../src/util/resolution.js";
import { listProjectLanguageFiles, runWithProjectScanDiscovery } from "../src/util/resolution/project-symbols.js";
import { resolveCsharpNamespaceImportPaths } from "../src/util/resolution/csharp.js";
import { lookupJvmImport } from "../src/util/resolution/jvm.js";
import { resolvePhpImportPath } from "../src/util/resolution/php.js";
import { resolveCppModuleImportPaths } from "../src/util/resolution/cpp.js";
import { getPhpComposerAutoloadFiles, loadPhpComposerConfig } from "../src/util/resolution/php-composer.js";
import { runGit as git } from "./helpers/git.js";
import { createTempRootRegistry, isSymlinkUnavailable, tryCreateDirectorySymlink } from "./helpers/filesystem.js";

const temps = createTempRootRegistry();

afterAll(async () => {
  await temps.cleanup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function normalize(value: string): string {
  return value.replace(/\\/g, "/");
}

async function createFile(filePath: string, contents: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, contents, "utf8");
}

async function makeRepo(prefix: string): Promise<string> {
  const root = await temps.create(prefix);
  git(root, ["init"]);
  git(root, ["config", "user.email", "tests@example.com"]);
  git(root, ["config", "user.name", "Tests"]);
  return root;
}

describe("ProjectDiscoveryContext factory", () => {
  it("allocates per-operation state without touching the filesystem or Git", async () => {
    const root = await makeRepo("cg-discovery-context-factory-");
    const readdirSpy = vi.spyOn(fsp, "readdir");
    const trackedSpy = vi.spyOn(gitModule, "listTrackedFiles");

    const context = createProjectDiscoveryContext(root);

    expect(readdirSpy).not.toHaveBeenCalled();
    expect(trackedSpy).not.toHaveBeenCalled();
    expect(await isGitRepo(root, context.git)).toBe(true);
  });
});

it("names the file when a discovery read rejects a non-Error value", async () => {
  const root = await temps.create("cg-discovery-read-error-");
  const file = path.join(root, "package.json");
  vi.spyOn(fsp, "readFile").mockRejectedValueOnce("unreadable");

  await expect(readProjectDiscoveryFileText(createProjectDiscoveryContext(root), file)).rejects.toThrow(file);
});

describe("computeConfigHash shared discovery", () => {
  it("does not recursively walk the project tree in an ordinary Git repository", async () => {
    const root = await makeRepo("cg-config-hash-no-walk-");
    await createFile(path.join(root, "a", "b", "c", "d", "e", "deep.ts"), "export const deep = 1;\n");
    await createFile(path.join(root, "package.json"), JSON.stringify({ name: "deep-app" }, null, 2));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const readdirSpy = vi.spyOn(fsp, "readdir");
    const callbackReaddirSpy = vi.spyOn(fs, "readdir");
    const result = await computeConfigHash(root);

    expect(result.error).toBeUndefined();
    // Count both Node APIs so a direct glob scan cannot bypass the guard.
    expect(readdirSpy.mock.calls.length + callbackReaddirSpy.mock.calls.length).toBe(1);
  });

  it("reuses one Git candidate listing across config hashing and source discovery in a shared context", async () => {
    const root = await makeRepo("cg-config-hash-shared-context-");
    await createFile(path.join(root, "src", "app.ts"), "export const app = 1;\n");
    await createFile(path.join(root, ".gitignore"), "generated/\n");
    await createFile(path.join(root, "generated", "drop.ts"), "export const drop = 1;\n");
    git(root, ["add", ".gitignore", "src/app.ts"]);
    git(root, ["commit", "-m", "seed"]);

    const trackedSpy = vi.spyOn(gitModule, "listTrackedFiles");
    const context = createProjectDiscoveryContext(root);
    const sharedHash = await computeConfigHash(root, undefined, context);
    const sharedFiles = await listProjectFilesWithGitCandidates(root, undefined, { discoveryContext: context });
    expect(trackedSpy).toHaveBeenCalledTimes(1);

    trackedSpy.mockClear();
    const standaloneHash = await computeConfigHash(root);
    const standaloneFiles = await listProjectFilesWithGitCandidates(root);
    expect(trackedSpy).toHaveBeenCalledTimes(2);

    // Sharing the enumeration must never change the observable result: same hash, same
    // discovered files, whether or not the Git listing was reused.
    expect(sharedHash.hash).toBe(standaloneHash.hash);
    expect(sharedFiles.map(normalize).sort()).toEqual(standaloneFiles.map(normalize).sort());
  });

  it("shares one in-flight Git candidate listing for concurrent consumers of the same context", async () => {
    const root = await makeRepo("cg-config-hash-concurrent-context-");
    await createFile(path.join(root, "src", "app.ts"), "export const app = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const trackedSpy = vi.spyOn(gitModule, "listTrackedFiles");
    const context = createProjectDiscoveryContext(root);
    const [hashResult, discovered] = await Promise.all([
      computeConfigHash(root, undefined, context),
      listProjectFilesWithGitCandidates(root, undefined, { discoveryContext: context }),
    ]);

    expect(hashResult.error).toBeUndefined();
    expect(discovered.map(normalize)).toContain(normalize(path.join(root, "src", "app.ts")));
    // Both consumers started before either finished enumerating; a sequential-only cache
    // (populated after the fact) would still leave this at two calls.
    expect(trackedSpy).toHaveBeenCalledTimes(1);
  });
});

describe("context freshness across operations", () => {
  it("computes a different hash for a fresh context after a root config file changes", async () => {
    const root = await makeRepo("cg-config-hash-freshness-");
    const packageJson = path.join(root, "package.json");
    await createFile(packageJson, JSON.stringify({ name: "before" }, null, 2));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const contextA = createProjectDiscoveryContext(root);
    const before = await computeConfigHash(root, undefined, contextA);

    await createFile(packageJson, JSON.stringify({ name: "after" }, null, 2));

    const contextB = createProjectDiscoveryContext(root);
    const after = await computeConfigHash(root, undefined, contextB);

    // No hidden module-global memo may pin the first context's answer for later operations.
    expect(after.hash).not.toBe(before.hash);
  });

  it("lets a fresh context see a file added after an earlier context's discovery", async () => {
    const root = await makeRepo("cg-discovery-freshness-");
    await createFile(path.join(root, "src", "first.ts"), "export const first = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const contextA = createProjectDiscoveryContext(root);
    const beforeFiles = (await listProjectFilesWithGitCandidates(root, undefined, { discoveryContext: contextA })).map(
      normalize,
    );
    expect(beforeFiles).not.toContain(normalize(path.join(root, "src", "second.ts")));

    await createFile(path.join(root, "src", "second.ts"), "export const second = 1;\n");

    const contextB = createProjectDiscoveryContext(root);
    const afterFiles = (await listProjectFilesWithGitCandidates(root, undefined, { discoveryContext: contextB })).map(
      normalize,
    );
    expect(afterFiles).toContain(normalize(path.join(root, "src", "second.ts")));
  });
});

describe("shared fallback discovery", () => {
  it("shares directory reads without sharing filtered results between consumers", async () => {
    const root = await temps.create("cg-shared-fallback-");
    await createFile(path.join(root, "src", "app.ts"), "export const app = 1;\n");
    await createFile(path.join(root, "hidden", "other.ts"), "export const other = 2;\n");
    await createFile(path.join(root, ".gitignore"), "hidden/\n");
    await createFile(path.join(root, "package.json"), '{"name":"fallback-app"}\n');

    const context = createProjectDiscoveryContext(root);
    const readdirSpy = vi.spyOn(fsp, "readdir");
    const hash = await computeConfigHash(root, undefined, context);
    const selected = await listProjectFilesWithGitCandidates(root, ["**/*.ts"], {
      discoveryContext: context,
    });
    const includingIgnored = await listProjectFilesWithGitCandidates(root, ["**/*.ts"], {
      discoveryContext: context,
      useGitignore: false,
    });
    const metadata = await projectFilesModule.discoverProjectFilesWithGitCandidates(root, {
      discoveryContext: context,
    });

    expect(hash.error).toBeUndefined();
    expect(selected.map(normalize)).toEqual([normalize(path.join(root, "src", "app.ts"))]);
    expect(includingIgnored.map(normalize).sort()).toEqual(
      [path.join(root, "src", "app.ts"), path.join(root, "hidden", "other.ts")].map(normalize).sort(),
    );
    expect(metadata.some((entry) => entry.name === "fallback-app")).toBe(true);
    const listings = readdirSpy.mock.calls.map(([directory]) => normalize(String(directory)));
    expect(listings.length).toBe(new Set(listings).size);

    await createFile(path.join(root, "src", "new.ts"), "export const fresh = 3;\n");
    const fresh = await listProjectFilesWithGitCandidates(root, ["**/*.ts"], {
      discoveryContext: createProjectDiscoveryContext(root),
    });
    expect(fresh.map(normalize).sort()).toEqual(
      [path.join(root, "src", "app.ts"), path.join(root, "src", "new.ts")].map(normalize).sort(),
    );
  });
});

describe("config hash root-only manifest matching", () => {
  it("hashes a Git-ignored wildcard root manifest, but not a nested manifest", async () => {
    const root = await makeRepo("cg-config-hash-root-wildcard-");
    const rootCsproj = path.join(root, "App.csproj");
    const nestedPackageJson = path.join(root, "nested", "package.json");
    await createFile(path.join(root, ".gitignore"), "App.csproj\n");
    await createFile(
      rootCsproj,
      "<Project><PropertyGroup><AssemblyName>Before</AssemblyName></PropertyGroup></Project>",
    );
    await createFile(nestedPackageJson, JSON.stringify({ name: "before" }, null, 2));
    git(root, ["add", "-f", ".gitignore", "nested/package.json"]);
    git(root, ["commit", "-m", "seed"]);

    const before = await computeConfigHash(root);

    await createFile(
      rootCsproj,
      "<Project><PropertyGroup><AssemblyName>After</AssemblyName></PropertyGroup></Project>",
    );
    const afterRootEdit = await computeConfigHash(root);
    // The root wildcard manifest (`*.csproj`) is a real config-hash input even though Git
    // ignores it entirely: it never reaches Git's tracked/untracked listing.
    expect(afterRootEdit.hash).not.toBe(before.hash);

    await createFile(nestedPackageJson, JSON.stringify({ name: "after" }, null, 2));
    const afterNestedEdit = await computeConfigHash(root);
    // DEFAULT_PROJECT_MANIFESTS match only the project root; a same-named manifest nested
    // in a subdirectory is a source/metadata concern, not a config-hash input.
    expect(afterNestedEdit.hash).toBe(afterRootEdit.hash);
  });

  it("ignores directory and broken symlinks that match root config names", async (context) => {
    const root = await temps.create("cg-config-hash-non-file-link-");
    const target = path.join(root, "target");
    await fsp.mkdir(target);
    const before = await computeConfigHash(root);
    try {
      await fsp.symlink(target, path.join(root, "App.csproj"), "junction");
    } catch (error) {
      if (isSymlinkUnavailable(error)) return context.skip();
      throw error;
    }

    const directoryLink = await computeConfigHash(root);
    expect(directoryLink).toEqual(before);

    await fsp.rmdir(target);
    const brokenLink = await computeConfigHash(root);
    expect(brokenLink).toEqual(before);
  });
});

describe("index build discovery context reuse", () => {
  it("reuses one Git candidate listing across hashing, source, and metadata discovery for a full build", async () => {
    const root = await makeRepo("cg-build-index-context-reuse-");
    await createFile(path.join(root, "src", "app.ts"), "export const app = 1;\n");
    await createFile(path.join(root, "package.json"), JSON.stringify({ name: "context-reuse-app" }, null, 2));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const trackedSpy = vi.spyOn(gitModule, "listTrackedFiles");
    const index = await buildProjectIndex(root, { cache: "disk" });

    expect(index.byFile.has(fileIdentityKey(normalize(path.join(root, "src", "app.ts"))))).toBe(true);
    expect(trackedSpy).toHaveBeenCalledTimes(1);
  });

  it("reads changed files and ignore rules on the next top-level build", async () => {
    const root = await makeRepo("cg-build-index-context-fresh-");
    const first = path.join(root, "first.ts");
    const second = path.join(root, "second.ts");
    await createFile(first, "export const first = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const initial = await buildProjectIndex(root, { cache: "disk" });
    expect(initial.byFile.has(fileIdentityKey(normalize(first)))).toBe(true);

    await createFile(second, "export const second = 2;\n");
    await createFile(path.join(root, ".gitignore"), "first.ts\n");
    const updated = await buildProjectIndex(root, { cache: "disk" });
    expect(updated.byFile.has(fileIdentityKey(normalize(first)))).toBe(false);
    expect(updated.byFile.has(fileIdentityKey(normalize(second)))).toBe(true);
  });
});

describe("scoped builds do not introduce source enumeration", () => {
  it("does not enumerate project source files for a declared non-empty project scope", async () => {
    const root = await makeRepo("cg-explicit-files-no-source-enum-");
    const file = path.join(root, "src", "app.ts");
    await createFile(file, "export const app = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);
    await buildProjectIndexIncremental(root, { cache: "disk" });

    const listSpy = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");
    const report: BuildReport = { timings: {} };
    const scoped = await buildProjectIndexIncremental(root, {
      cache: "disk",
      files: [file],
      filesAreProjectScope: true,
      report,
    });

    expect([...scoped.byFile.keys()]).toEqual([fileIdentityKey(normalize(file))]);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("does not enumerate project source files for an empty declared project scope", async () => {
    const root = await makeRepo("cg-declared-empty-scope-no-source-enum-");
    await createFile(path.join(root, "src", "app.ts"), "export const app = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);
    await buildProjectIndexIncremental(root, { cache: "disk" });

    const listSpy = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");
    const scoped = await buildProjectIndexIncremental(root, {
      cache: "disk",
      files: [],
      filesAreProjectScope: true,
    });

    expect(scoped.byFile.size).toBe(0);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("shares Git candidates between an exact scope's C# resolution and metadata discovery", async () => {
    const root = await fsp.realpath(await makeRepo("cg-scoped-nested-resolution-"));
    await createFiles(root, {
      "app/App.csproj": "<Project />\n",
      "app/Main.cs": "using Example;\npublic class Main { public Widget Value; }\n",
      "app/Widget.cs": "namespace Example; public class Widget {}\n",
      "other.cs": "namespace Unrelated; public class Widget {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "seed"]);
    const tracked = vi.spyOn(gitModule, "listTrackedFiles");
    const main = path.join(root, "app", "Main.cs");
    const result = await buildProjectIndexIncremental(root, { files: [main], filesAreProjectScope: true });

    expect([...result.byFile.keys()]).toEqual([fileIdentityKey(normalize(main))]);
    expect(result.graph.edges).toContainEqual(
      expect.objectContaining({
        from: normalize(main),
        to: { type: "file", path: normalize(path.join(root, "app", "Widget.cs")) },
      }),
    );
    expect(tracked).toHaveBeenCalledTimes(1);
  });
});

async function createFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, contents] of Object.entries(files)) await createFile(path.join(root, relative), contents);
}

function relativeTo(root: string, files: readonly string[]): string[] {
  return files.map((file) => normalize(path.relative(root, file)));
}

const CASE_INSENSITIVE_FILE_SYSTEM = (() => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cg-scan-case-probe-"));
  try {
    fs.writeFileSync(path.join(directory, "probe.txt"), "");
    return fs.existsSync(path.join(directory, "PROBE.TXT"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
})();

function gate(): { opened: Promise<void>; open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

async function renameInCase(root: string, from: string, to: string): Promise<void> {
  await fsp.rename(path.join(root, from), path.join(root, `${to}.tmp`));
  await fsp.rename(path.join(root, `${to}.tmp`), path.join(root, to));
}

async function removeLink(link: string): Promise<void> {
  await fsp.unlink(link).catch(async () => await fsp.rmdir(link));
}

describe("project scans below the project root", () => {
  it("lists a nested project root from the project root's Git listing exactly as Git run there lists it", async () => {
    // A canonical root: Git candidates serve only a root that is not reached through a link (macOS temp directories are).
    const root = await fsp.realpath(await makeRepo("cg-nested-root-listing-"));
    await createFiles(root, {
      ".gitignore": "samples/\nscratch/\n*.g.cs\n*.local.cs\n",
      "src/App/App.csproj": "<Project />\n",
      "src/App/.gitignore": "Obj/\n",
      "src/App/Models/User.cs": "namespace App.Models; public class User {}\n",
      "src/App/Models/User.g.cs": "namespace App.Models; public partial class User {}\n",
      "src/App/Obj/Generated.cs": "namespace App.Obj; public class Generated {}\n",
      "src/App/Plugins/Plugins.csproj": "<Project />\n",
      "src/App/Plugins/Plugin.cs": "namespace App.Plugins; public class Plugin {}\n",
      "tools/vendor/Vendor.csproj": "<Project />\n",
      "tools/vendor/bundle/Bundled.cs": "namespace Tools; public class Bundled {}\n",
      "samples/Demo/Demo.csproj": "<Project />\n",
      "samples/Demo/Demo.cs": "namespace Demo; public class Demo {}\n",
      "libs/Lib/Lib.csproj": "<Project />\n",
      "libs/Lib/Lib.cs": "namespace Lib; public class Lib {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["add", "-f", "src/App/Models/User.g.cs", "src/App/Obj/Generated.cs", "samples"]);
    git(root, ["commit", "-m", "seed"]);
    await createFiles(root, {
      "src/App/Models/Draft.cs": "namespace App.Models; public class Draft {}\n",
      "samples/Demo/Local.cs": "namespace Demo; public class Local {}\n",
      "libs/Lib/Settings.local.cs": "namespace Lib; public class Settings {}\n",
      "scratch/Tool/Tool.csproj": "<Project />\n",
      "scratch/Tool/T.cs": "namespace Tool; public class T {}\n",
    });
    // A repository created inside tracked files: Git started there applies its rules, not the outer repository's.
    git(path.join(root, "libs", "Lib"), ["init"]);
    git(path.join(root, "libs", "Lib"), ["add", "-A"]);
    git(path.join(root, "libs", "Lib"), ["commit", "-m", "nested"]);
    const nestedRoots = ["src/App", "src/App/Plugins", "tools/vendor", "samples/Demo", "scratch/Tool", "libs/Lib"];

    const context = createProjectDiscoveryContext(root);
    const projectList = relativeTo(
      root,
      await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context }),
    );
    const ignoredRootSpy = vi.spyOn(gitModule, "isGitProjectRootIgnored");
    const shared: Record<string, string[]> = {};
    for (const nested of nestedRoots) {
      const listed = await listProjectFilesWithGitCandidates(path.join(root, nested), ["**/*.cs"], {
        discoveryContext: context,
      });
      shared[nested] = relativeTo(root, listed);
    }
    const gitListedRoots = ignoredRootSpy.mock.calls.map(([listedRoot]) => normalize(path.relative(root, listedRoot)));
    const fresh: Record<string, string[]> = {};
    for (const nested of nestedRoots) {
      fresh[nested] = relativeTo(root, await listProjectFiles(path.join(root, nested), ["**/*.cs"]));
    }

    // A project root's own scan differs from the build's listing: its own default ignores, nested repository, and
    // ignored-root rules apply, so the nested listing cannot be the build's list filtered by prefix.
    expect(projectList).toEqual([
      "libs/Lib/Lib.cs",
      "src/App/Models/Draft.cs",
      "src/App/Models/User.cs",
      "src/App/Plugins/Plugin.cs",
    ]);
    expect(fresh).toEqual({
      "src/App": ["src/App/Models/Draft.cs", "src/App/Models/User.cs", "src/App/Plugins/Plugin.cs"],
      "src/App/Plugins": ["src/App/Plugins/Plugin.cs"],
      "tools/vendor": ["tools/vendor/bundle/Bundled.cs"],
      "samples/Demo": ["samples/Demo/Demo.cs", "samples/Demo/Local.cs"],
      "scratch/Tool": ["scratch/Tool/T.cs"],
      "libs/Lib": ["libs/Lib/Lib.cs", "libs/Lib/Settings.local.cs"],
    });
    expect(shared).toEqual(fresh);
    // Only the roots that Git ignores and the nested repository are listed by Git again.
    expect(gitListedRoots.sort()).toEqual(["libs/Lib", "samples/Demo", "scratch/Tool"]);
  });

  it("lists a nested project root outside Git with only the ignore files below it, as its own scan does", async () => {
    const root = await fsp.realpath(await temps.create("cg-nested-root-no-git-"));
    await createFiles(root, {
      ".gitignore": "*.Designer.cs\n",
      "src/App/App.csproj": "<Project />\n",
      "src/App/.gitignore": "Temp/\n",
      "src/App/Form.cs": "namespace App; public partial class Form {}\n",
      "src/App/Form.Designer.cs": "namespace App; public partial class Form {}\n",
      "src/App/Temp/Scratch.cs": "namespace App.Temp; public class Scratch {}\n",
    });
    const nested = path.join(root, "src", "App");

    const context = createProjectDiscoveryContext(root);
    const projectList = await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context });
    const repositorySpy = vi.spyOn(gitModule, "isGitRepo");
    const shared = await listProjectFilesWithGitCandidates(nested, ["**/*.cs"], { discoveryContext: context });
    const askedRoots = repositorySpy.mock.calls.map(([asked]) => normalize(path.resolve(asked)));
    repositorySpy.mockRestore();
    const fresh = await listProjectFiles(nested, ["**/*.cs"]);

    expect(relativeTo(root, projectList)).toEqual(["src/App/Form.cs"]);
    expect(relativeTo(root, fresh)).toEqual(["src/App/Form.Designer.cs", "src/App/Form.cs"]);
    expect(shared).toEqual(fresh);
    // The project root's answer covers the nested root: no Git process asks again below it.
    expect(askedRoots.every((asked) => asked === normalize(root))).toBe(true);
  });

  it("keeps warm C# builds equal to cold builds as source and project files are added, moved, and deleted", async () => {
    const root = await fsp.realpath(await makeRepo("cg-nested-root-warm-"));
    await createFiles(root, {
      "App/App.csproj": "<Project />\n",
      "App/Program.cs": "using App.Models;\nnamespace App;\npublic class Program { public User Current; }\n",
      "App/Models/User.cs": "namespace App.Models;\npublic class User {}\n",
      "Lib/Lib.csproj": "<Project />\n",
      "Lib/Helper.cs": "using Shared;\nnamespace App.Models;\npublic class Helper { public Tool Item; }\n",
      "Shared/Tool.cs": "namespace Shared;\npublic class Tool {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "seed"]);
    const cacheDir = await temps.create("cg-nested-root-warm-cache-");
    const relative = (file: string): string => normalize(path.relative(root, file));
    const gotoAt = async (index: ProjectIndex, file: string, name: string): Promise<string> => {
      const lines = (await fsp.readFile(path.join(root, file), "utf8")).split("\n");
      const line = lines.findIndex((text) => text.includes(` ${name} `)) + 1;
      const column = lines[line - 1]!.indexOf(` ${name} `) + 2;
      const result = await goToDefinition(index, { file: path.join(root, file), line, column });
      return result.status === "ok" ? relative(result.definition.file) : "not_found";
    };
    const outcome = async (index: ProjectIndex) => ({
      edges: index.graph.edges
        .filter((edge) => edge.from.endsWith(".cs"))
        .map((edge) => `${relative(edge.from)} -> ${edge.to.type === "file" ? relative(edge.to.path) : edge.to.name}`)
        .sort(),
      program: await gotoAt(index, "App/Program.cs", "User"),
      helper: await gotoAt(index, "Lib/Helper.cs", "Tool"),
    });
    const warmAndCold = async (step: string) => {
      const cold = await outcome(await buildProjectIndex(root, { cache: "off", threads: 1 }));
      const disk = await outcome(await buildProjectIndexIncremental(root, { cache: "disk", cacheDir, threads: 1 }));
      const memory = await outcome(await buildProjectIndexIncremental(root, { cache: "memory", threads: 1 }));
      expect(disk, `disk after ${step}`).toEqual(cold);
      expect(memory, `memory after ${step}`).toEqual(cold);
      return cold;
    };
    const move = async (from: string, to: string): Promise<void> => {
      await fsp.mkdir(path.dirname(path.join(root, to)), { recursive: true });
      await fsp.rename(path.join(root, from), path.join(root, to));
    };

    try {
      expect(await warmAndCold("the first build")).toMatchObject({
        program: "App/Models/User.cs",
        helper: "not_found",
      });

      await createFile(path.join(root, "App/Models/Account.cs"), "namespace App.Models;\npublic class Account {}\n");
      expect((await warmAndCold("adding a source file")).edges).toContain("App/Program.cs -> App/Models/Account.cs");

      await move("App/Models/User.cs", "Lib/User.cs");
      expect(await warmAndCold("moving a source file to another project")).toMatchObject({ program: "not_found" });

      await fsp.rm(path.join(root, "App/Models/Account.cs"));
      expect((await warmAndCold("deleting a source file")).edges).not.toContain(
        "App/Program.cs -> App/Models/Account.cs",
      );

      await fsp.rm(path.join(root, "App/App.csproj"));
      expect(await warmAndCold("deleting a project file")).toMatchObject({ program: "Lib/User.cs" });

      await createFile(path.join(root, "App/App.csproj"), "<Project />\n");
      expect(await warmAndCold("adding a project file")).toMatchObject({ program: "not_found" });

      await move("Lib/Lib.csproj", "Lib/Inner/Lib.csproj");
      expect(await warmAndCold("moving a project file")).toMatchObject({ helper: "Shared/Tool.cs" });
    } finally {
      clearMemoryCache();
    }
  });

  it("lists a root by Git itself where Git started there can see another repository or other files", async () => {
    const repository = await fsp.realpath(await makeRepo("cg-nested-root-guards-"));
    await createFiles(repository, {
      ".gitignore": "*.g.cs\n",
      "group/proj/src/App/App.csproj": "<Project />\n",
      "group/proj/src/App/X.cs": "namespace App; public class X {}\n",
      "group/proj/src/Lib/Lib.csproj": "<Project />\n",
      "group/proj/src/Lib/L.cs": "namespace Lib; public class L {}\n",
      "group/other/O.cs": "namespace Other; public class O {}\n",
    });
    git(repository, ["add", "-A"]);
    git(repository, ["commit", "-m", "seed"]);
    await createFile(path.join(repository, "group/proj/src/App/X.g.cs"), "namespace App; public partial class X {}\n");
    const root = path.join(repository, "group", "proj");
    const listedWithNewContext = async (scanRoot: string): Promise<string[]> => {
      const context = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context });
      return relativeTo(
        repository,
        await listProjectFilesWithGitCandidates(scanRoot, ["**/*.cs"], { discoveryContext: context }),
      );
    };
    const fresh = async (scanRoot: string): Promise<string[]> =>
      relativeTo(repository, await listProjectFiles(scanRoot, ["**/*.cs"]));

    // A directory above the project root holds more than the project root's listing.
    const group = path.join(repository, "group");
    expect(await listedWithNewContext(group)).toEqual(await fresh(group));
    expect(await fresh(group)).toEqual(["group/other/O.cs", "group/proj/src/App/X.cs", "group/proj/src/Lib/L.cs"]);

    // On another file system, Git's search for a repository stops at the boundary.
    const lib = path.join(root, "src", "Lib");
    const realLib = normalize(await fsp.realpath(lib));
    const statFile = fsp.stat;
    const statSpy = vi.spyOn(fsp, "stat").mockImplementation(async (target, options) => {
      const stats = await statFile(target, options);
      if (normalize(String(target)) !== normalize(lib)) return stats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev: Number(stats.dev) + 1 });
    });
    const ignoredRootSpy = vi.spyOn(gitModule, "isGitProjectRootIgnored");
    expect(await listedWithNewContext(lib)).toEqual(["group/proj/src/Lib/L.cs"]);
    expect(ignoredRootSpy.mock.calls.some(([asked]) => normalize(asked) === realLib)).toBe(true);
    statSpy.mockRestore();

    // A ceiling directory ends Git's search below the project root: Git started there sees no repository.
    const app = path.join(root, "src", "App");
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = normalize(path.join(root, "src"));
    try {
      expect(await listedWithNewContext(app)).toEqual(await fresh(app));
      expect(await fresh(app)).toEqual(["group/proj/src/App/X.cs", "group/proj/src/App/X.g.cs"]);
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    }
  });

  it("lists nested roots by Git itself in a repository with submodules, without a batch ignore check", async () => {
    const source = await fsp.realpath(await makeRepo("cg-nested-root-submodule-source-"));
    await createFile(path.join(source, "Sub.cs"), "namespace Sub; public class Sub {}\n");
    git(source, ["add", "-A"]);
    git(source, ["commit", "-m", "seed"]);
    const root = await fsp.realpath(await makeRepo("cg-nested-root-submodule-"));
    await createFiles(root, {
      "src/App/App.csproj": "<Project />\n",
      "src/App/A.cs": "namespace App; public class A {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "seed"]);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", normalize(source), "ext/Sub"]);
    git(root, ["commit", "-m", "submodule"]);
    const app = path.join(root, "src", "App");

    const context = createProjectDiscoveryContext(root);
    await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context });
    const ignoredRootSpy = vi.spyOn(gitModule, "isGitProjectRootIgnored");
    const batchSpy = vi.spyOn(gitModule, "listGitIgnoredPaths");
    const shared = await listProjectFilesWithGitCandidates(app, ["**/*.cs"], { discoveryContext: context });

    expect(relativeTo(root, shared)).toEqual(relativeTo(root, await listProjectFiles(app, ["**/*.cs"])));
    expect(relativeTo(root, shared)).toEqual(["src/App/A.cs"]);
    const realApp = normalize(await fsp.realpath(app));
    expect(ignoredRootSpy.mock.calls.some(([asked]) => normalize(asked) === realApp)).toBe(true);
    expect(batchSpy).not.toHaveBeenCalled();
  });

  it.skipIf(!CASE_INSENSITIVE_FILE_SYSTEM)(
    "lists a directory renamed in case outside Git under each spelling, as Git started there lists it",
    async () => {
      const root = await fsp.realpath(await makeRepo("cg-nested-root-case-"));
      git(root, ["config", "core.ignorecase", "true"]);
      await createFiles(root, {
        "src/App/App.csproj": "<Project />\n",
        "src/App/X.cs": "namespace App; public class X {}\n",
      });
      git(root, ["add", "-A"]);
      git(root, ["commit", "-m", "seed"]);
      // Tracked files keep the index spelling `src/App`; the untracked file takes the disk spelling `src/app`.
      await renameInCase(root, "src/App", "src/app");
      await createFile(path.join(root, "src/app/U.cs"), "namespace App; public class U {}\n");
      const spellings = ["src/App", "src/app"];

      const context = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context });
      const shared: Record<string, string[]> = {};
      const fresh: Record<string, string[]> = {};
      for (const spelling of spellings) {
        const scanRoot = path.join(root, spelling);
        shared[spelling] = relativeTo(
          root,
          await listProjectFilesWithGitCandidates(scanRoot, ["**/*.cs"], { discoveryContext: context }),
        );
        fresh[spelling] = relativeTo(root, await listProjectFiles(scanRoot, ["**/*.cs"]));
      }

      expect(shared).toEqual(fresh);
      for (const spelling of spellings) {
        expect(shared[spelling]!.length).toBeGreaterThan(0);
        expect(shared[spelling]!.every((file) => file.startsWith(`${spelling}/`))).toBe(true);
      }
    },
  );

  it.skipIf(!CASE_INSENSITIVE_FILE_SYSTEM)(
    "lists a root by Git itself when the file system spells it differently from Git's listing",
    async () => {
      const root = await fsp.realpath(await makeRepo("cg-nested-root-disk-spelling-"));
      git(root, ["config", "core.ignorecase", "false"]);
      await createFiles(root, {
        ".gitignore": "app/\n",
        "src/App/App.csproj": "<Project />\n",
        "src/App/X.cs": "namespace App; public class X {}\n",
      });
      git(root, ["add", "-A"]);
      git(root, ["commit", "-m", "seed"]);
      // With case-sensitive ignore rules, Git ignores the directory as the disk spells it, not as its index does.
      await renameInCase(root, "src/App", "src/app");
      await createFile(path.join(root, "src/app/Local.cs"), "namespace App; public class Local {}\n");
      const app = path.join(root, "src", "App");

      const context = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(root, ["**/*.cs"], { discoveryContext: context });
      const shared = await listProjectFilesWithGitCandidates(app, ["**/*.cs"], { discoveryContext: context });

      expect(relativeTo(root, shared)).toEqual(relativeTo(root, await listProjectFiles(app, ["**/*.cs"])));
      expect(relativeTo(root, shared)).toEqual(["src/App/Local.cs", "src/App/X.cs"]);
    },
  );

  it.skipIf(!CASE_INSENSITIVE_FILE_SYSTEM)(
    "lists a root by Git itself when the project root's listing spells the project root another way",
    async () => {
      const root = await fsp.realpath(await makeRepo("cg-nested-root-project-spelling-"));
      await createFiles(root, {
        ".gitignore": "samples/\n",
        "samples/Demo/Demo.csproj": "<Project />\n",
        "samples/Demo/Demo.cs": "namespace Demo; public class Demo {}\n",
      });
      git(root, ["add", "-f", "samples/Demo"]);
      git(root, ["commit", "-m", "seed"]);
      await createFile(path.join(root, "samples/Demo/Local.cs"), "namespace Demo; public class Local {}\n");
      // The context names the project root as the disk spells it; its listing spells every file another way.
      const otherSpelling = path.join(path.dirname(root), path.basename(root).toUpperCase());
      const demo = path.join(otherSpelling, "samples", "Demo");

      const context = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(otherSpelling, ["**/*.cs"], { discoveryContext: context });
      const shared = await listProjectFilesWithGitCandidates(demo, ["**/*.cs"], { discoveryContext: context });

      expect(shared).toEqual(await listProjectFiles(demo, ["**/*.cs"]));
      expect(relativeTo(otherSpelling, shared)).toEqual(["samples/Demo/Demo.cs", "samples/Demo/Local.cs"]);
    },
  );

  it("asks Git whether it ignores a name that starts with a colon as that name, not as pathspec magic", async () => {
    const root = await fsp.realpath(await makeRepo("cg-ignored-paths-colon-"));
    await createFile(path.join(root, ".gitignore"), "App\n");
    // Git answers for paths that need not exist; its pathspec parser would read `:App` as `App`.
    expect(await gitModule.listGitIgnoredPaths(root, [":App", "App", "Lib/App", "Lib"])).toEqual(
      new Set(["App", "Lib/App"]),
    );
  });

  it("lists logical and physical spellings of linked directories each as their own scans do", async (testContext) => {
    const real = await fsp.realpath(await makeRepo("cg-nested-root-physical-"));
    await createFiles(real, {
      ".gitignore": "*.g.cs\n",
      "src/App/App.csproj": "<Project />\n",
      "src/App/A.cs": "namespace App; public class A {}\n",
      "src/Lib/Lib.csproj": "<Project />\n",
      "src/Lib/L.cs": "namespace Lib; public class L {}\n",
    });
    git(real, ["add", "-A"]);
    git(real, ["commit", "-m", "seed"]);
    await createFile(path.join(real, "src/App/A.g.cs"), "namespace App; public partial class A {}\n");
    const logical = path.join(await fsp.realpath(await temps.create("cg-nested-root-logical-")), "root");
    const libLink = path.join(real, "src", "LibLink");
    const linked =
      (await tryCreateDirectorySymlink(real, logical)) &&
      (await tryCreateDirectorySymlink(path.join(real, "src", "Lib"), libLink));
    if (!linked) return testContext.skip();
    try {
      const scans: Array<[projectRoot: string, scanRoot: string]> = [
        [logical, path.join(logical, "src", "App")],
        [logical, path.join(real, "src", "App")],
        [real, libLink],
        [real, path.join(real, "src", "Lib")],
      ];
      for (const [projectRoot, scanRoot] of scans) {
        const context = createProjectDiscoveryContext(projectRoot);
        await listProjectFilesWithGitCandidates(projectRoot, ["**/*.cs"], { discoveryContext: context });
        const shared = await listProjectFilesWithGitCandidates(scanRoot, ["**/*.cs"], { discoveryContext: context });
        expect(shared, scanRoot).toEqual(await listProjectFiles(scanRoot, ["**/*.cs"]));
        expect(shared.length, scanRoot).toBeGreaterThan(0);
        expect(shared.every((file) => normalize(file).startsWith(`${normalize(scanRoot)}/`))).toBe(true);
      }
    } finally {
      await removeLink(libLink);
      await removeLink(logical);
    }
  });

  it("gives each of two overlapping builds of one root its own listing for its project scans", async () => {
    const root = await fsp.realpath(await makeRepo("cg-nested-root-overlap-"));
    await createFiles(root, {
      "a/A.csproj": "<Project />\n",
      "a/Use.cs": "using A.Models;\nnamespace A;\npublic class Use { public Model M; }\n",
      "a/Models/Model.cs": "namespace A.Models;\npublic class Model {}\n",
      "b/B.csproj": "<Project />\n",
      "b/Inner.cs": "using B.Things;\nnamespace B;\npublic class Inner { public Thing T; }\n",
      "b/Things/Thing.cs": "namespace B.Things;\npublic class Thing {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "seed"]);
    const olderContext = createProjectDiscoveryContext(root);
    const newerContext = createProjectDiscoveryContext(root);
    const olderListed = gate();
    const resumeOlderListing = gate();
    const newerScanning = gate();
    const resumeNewerScan = gate();
    const olderInBuild = gate();
    const resumeOlderBuild = gate();
    // The older build pauses after listing the project, before the edit below.
    const discoverMetadata = projectFilesModule.discoverProjectFilesWithGitCandidates;
    vi.spyOn(projectFilesModule, "discoverProjectFilesWithGitCandidates").mockImplementation(
      async (projectRoot, discoveryOptions) => {
        if (discoveryOptions?.discoveryContext === olderContext) {
          olderListed.open();
          await resumeOlderListing.opened;
        }
        return await discoverMetadata(projectRoot, discoveryOptions);
      },
    );
    // Once resumed, it pauses again inside its build, before its first project scan.
    let pauseOlderBuild = false;
    const isGitRepository = gitModule.isGitRepo;
    vi.spyOn(gitModule, "isGitRepo").mockImplementation(async (projectRoot, cache) => {
      if (pauseOlderBuild && cache === olderContext.git) {
        pauseOlderBuild = false;
        olderInBuild.open();
        await resumeOlderBuild.opened;
      }
      return await isGitRepository(projectRoot, cache);
    });
    // The newer build pauses at its first project scan.
    const listFiles = projectFilesModule.listProjectFilesWithGitCandidates;
    const scans: Array<{ context: ProjectDiscoveryContext | undefined; root: string; files: string[] }> = [];
    let newerScanPaused = false;
    vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates").mockImplementation(
      async (scanRoot, patterns, discoveryOptions) => {
        if (fileIdentityKey(path.resolve(scanRoot)) === fileIdentityKey(root)) {
          return await listFiles(scanRoot, patterns, discoveryOptions);
        }
        const context = discoveryOptions?.discoveryContext;
        if (!newerScanPaused && context === newerContext) {
          newerScanPaused = true;
          newerScanning.open();
          await resumeNewerScan.opened;
        }
        const listed = await listFiles(scanRoot, patterns, discoveryOptions);
        scans.push({ context, root: normalize(path.relative(root, scanRoot)), files: relativeTo(root, listed) });
        return listed;
      },
    );
    const buildOptions = (discoveryContext: ProjectDiscoveryContext) => ({
      cache: "off" as const,
      threads: 1,
      useNativeWorkers: false,
      discoveryContext,
    });

    const older = buildProjectIndexIncremental(root, buildOptions(olderContext));
    await olderListed.opened;
    await createFiles(root, {
      "a/Models/Later.cs": "namespace A.Models;\npublic class Later {}\n",
      "b/Things/Late.cs": "namespace B.Things;\npublic class Late {}\n",
      "b/Inner.cs": "using B.Things;\nnamespace B;\npublic class Inner { public Thing T; public Late L; }\n",
    });
    const newer = buildProjectIndexIncremental(root, buildOptions(newerContext));
    await newerScanning.opened;
    // The older build, with its listing from before the edit, enters its build while the newer one scans.
    pauseOlderBuild = true;
    resumeOlderListing.open();
    await olderInBuild.opened;
    resumeNewerScan.open();
    const newerIndex = await newer;
    const newerScans = scans.splice(0);
    resumeOlderBuild.open();
    await older;

    expect(newerScans.length).toBeGreaterThan(0);
    expect(newerScans.every((scan) => scan.context === newerContext)).toBe(true);
    expect(scans.every((scan) => scan.context === olderContext)).toBe(true);
    expect(newerScans.find((scan) => scan.root === "a")?.files).toContain("a/Models/Later.cs");
    expect(newerScans.find((scan) => scan.root === "b")?.files).toContain("b/Things/Late.cs");
    const innerTargets = newerIndex.graph.edges
      .filter((edge) => normalize(path.relative(root, edge.from)) === "b/Inner.cs")
      .map((edge) => (edge.to.type === "file" ? normalize(path.relative(root, edge.to.path)) : edge.to.name));
    expect(innerTargets).toContain("b/Things/Late.cs");
  });
});

type ScanCacheCase = {
  name: string;
  files: Record<string, string>;
  late: string;
  lateContents: string;
  /** The files the lookup finds, relative to `root`. */
  lookup: (root: string) => Promise<string[]>;
};

const SCAN_CACHE_CASES: ScanCacheCase[] = [
  {
    name: "a C# namespace index",
    files: {
      "app/App.csproj": "<Project />\n",
      "app/Inner.cs": "using Shared.Inner;\nnamespace Sub;\npublic class Inner {}\n",
      "app/Things/Thing.cs": "namespace Shared.Inner;\npublic class Thing {}\n",
    },
    late: "app/Things/Late.cs",
    lateContents: "namespace Shared.Inner;\npublic class Late {}\n",
    lookup: async (root) =>
      relativeTo(root, await resolveCsharpNamespaceImportPaths(root, "Shared.Inner", path.join(root, "app/Inner.cs"))),
  },
  {
    name: "a Java package index and its import answers",
    files: {
      "java/pom.xml": "<project />\n",
      "java/src/app/Main.java": "package app;\nimport shared.inner.Late;\npublic class Main {}\n",
      "java/src/shared/inner/Thing.java": "package shared.inner;\npublic class Thing {}\n",
    },
    late: "java/src/shared/inner/Late.java",
    lateContents: "package shared.inner;\npublic class Late {}\n",
    lookup: async (root) => {
      const fromFile = path.join(root, "java/src/app/Main.java");
      const { file } = await lookupJvmImport(root, "shared.inner.Late", { languageId: "java", fromFile });
      return file ? relativeTo(root, [file]) : [];
    },
  },
  {
    name: "a PHP symbol index and its import answers",
    files: {
      "php/src/Main.php": "<?php\nnamespace App;\nuse Shared\\Inner\\Late;\n",
      "php/src/Thing.php": "<?php\nnamespace Shared\\Inner;\nclass Thing {}\n",
    },
    late: "php/src/Late.php",
    lateContents: "<?php\nnamespace Shared\\Inner;\nclass Late {}\n",
    lookup: async (root) => {
      const file = await resolvePhpImportPath(
        root,
        path.join(root, "php/src/Main.php"),
        "Shared\\Inner\\Late",
        "class",
      );
      return file ? relativeTo(root, [file]) : [];
    },
  },
  {
    name: "a C++ module index",
    files: { "cpp/thing.cpp": "export module shared.thing;\n" },
    late: "cpp/late.cpp",
    lateContents: "export module shared.late;\n",
    lookup: async (root) => relativeTo(root, await resolveCppModuleImportPaths(root, "shared.late")),
  },
  {
    name: "a Composer autoload listing",
    files: {
      "composer/composer.json": `${JSON.stringify({ autoload: { classmap: ["lib/"] } })}\n`,
      "composer/lib/Thing.php": "<?php\nclass Thing {}\n",
    },
    late: "composer/lib/Late.php",
    lateContents: "<?php\nclass Late {}\n",
    lookup: async (root) => {
      const composerPath = path.join(root, "composer", "composer.json");
      const config = await loadPhpComposerConfig(composerPath);
      return config ? relativeTo(root, [...(await getPhpComposerAutoloadFiles(composerPath, config))]) : [];
    },
  },
];

describe("project scan caches across overlapping builds", () => {
  it.each(SCAN_CACHE_CASES)(
    "keeps $name that an older build fills from serving a newer build",
    async ({ files, late, lateContents, lookup }) => {
      const root = await fsp.realpath(await makeRepo("cg-scan-cache-"));
      await createFiles(root, files);
      git(root, ["add", "-A"]);
      git(root, ["commit", "-m", "seed"]);
      const olderContext = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(root, ["**/*"], { discoveryContext: olderContext });
      await createFile(path.join(root, late), lateContents);
      const newerContext = createProjectDiscoveryContext(root);
      await listProjectFilesWithGitCandidates(root, ["**/*"], { discoveryContext: newerContext });
      const newerCleared = gate();
      const olderFilled = gate();

      try {
        // The newer build clears the caches and waits; the older build then fills them from its listing before the edit.
        const newer = runWithProjectScanDiscovery(newerContext, async () => {
          clearResolutionCaches();
          newerCleared.open();
          await olderFilled.opened;
          return await lookup(root);
        });
        await newerCleared.opened;
        const older = await runWithProjectScanDiscovery(olderContext, async () => {
          clearResolutionCaches();
          return await lookup(root);
        });
        olderFilled.open();

        expect(older).not.toContain(late);
        expect(await newer).toContain(late);
        // Outside any build, a lookup takes neither build's entries.
        expect(await lookup(root)).toContain(late);
      } finally {
        clearResolutionCaches();
      }
    },
  );

  it("lists afresh for work that outlives the build that started it", async () => {
    const root = await fsp.realpath(await makeRepo("cg-scan-outlives-"));
    await createFiles(root, {
      "app/App.csproj": "<Project />\n",
      "app/A.cs": "namespace App; public class A {}\n",
    });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "seed"]);
    const context = createProjectDiscoveryContext(root);
    await listProjectFilesWithGitCandidates(root, ["**/*"], { discoveryContext: context });
    const buildEnded = gate();
    const outliving = Promise.withResolvers<string[]>();

    await runWithProjectScanDiscovery(context, async () => {
      // A real timer the build starts, because its callback keeps the build's async scope (a fake timer need not); the
      // delay is zero, and the listing waits for the build to end and a file to be added, not for time to pass.
      setTimeout(() => {
        buildEnded.opened
          .then(() => listProjectLanguageFiles(path.join(root, "app"), ["**/*.cs"]))
          .then(outliving.resolve, outliving.reject);
      }, 0);
    });
    await createFile(path.join(root, "app/Late.cs"), "namespace App; public class Late {}\n");
    buildEnded.open();

    expect(relativeTo(root, await outliving.promise)).toEqual(["app/A.cs", "app/Late.cs"]);
  });
});
