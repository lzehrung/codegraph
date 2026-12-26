import { describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { buildProjectIndex, type BuildReport } from "../src/index.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../src/indexer/types.js";
import {
  cacheDatabasePath,
  cacheRelativePath,
  clearMemoryCache,
  closeDiskCacheDatabase,
  loadAllCachedModules,
} from "../src/indexer/build-cache/module-cache.js";
import { loadManifest, normalizeIndexedFileInputsWithinRoot } from "../src/indexer/build-cache/manifest.js";
import {
  BLOOM_FILTER_SNAPSHOT_FILENAME,
  tryLoadPersistedBloomFilters,
  tryLoadProjectIndexSnapshot,
} from "../src/indexer/build-cache/project-snapshot.js";
import { cacheRoot, resolveCacheLocation } from "../src/indexer/build-cache/location.js";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { tryLoadFromCache, writeToCache } from "./helpers/module-cache.js";
import { SymbolKind } from "../src/indexer/types.js";
import { createPathContext, fileIdentityKey, normalizePath } from "../src/util/paths.js";

const nativeDescribe = isNativeTreeSitterAvailable() ? describe : describe.skip;

function moduleFor(file: string): ModuleIndex {
  return {
    file,
    exports: [],
    imports: [],
    locals: [
      {
        file,
        localName: "value",
        kind: SymbolKind.Variable,
        range: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
      },
    ],
  };
}

function snapshotPathFor(root: string): string {
  return path.join(root, ".codegraph", "cache", "index-v1", "project-index-snapshot.json");
}

const storedRange = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };

function storedSymbol(file: string, localName: string): SymbolDef {
  return { file, localName, kind: SymbolKind.Variable, range: storedRange };
}

/** A module row as the cache stores it, with project-relative paths. */
function storedModule(file: string, changes: Partial<ModuleIndex> = {}): ModuleIndex {
  return { file, exports: [], imports: [], locals: [storedSymbol(file, "value")], ...changes };
}

/** Store each payload verbatim as the disk cache row of its file. */
function storeModuleRows(root: string, payloads: readonly ModuleIndex[]): void {
  for (const payload of payloads) {
    const file = path.join(root, payload.file);
    writeToCache(root, file, "sig-stored", moduleFor(file), { cache: "disk" });
  }
  closeDiskCacheDatabase(root, { cache: "disk" });
  const db = new DatabaseSync(cacheDatabasePath(root, { cache: "disk" }, "index-cache.sqlite"));
  try {
    const update = db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?");
    for (const payload of payloads) {
      update.run(brotliCompressSync(Buffer.from(JSON.stringify(payload))), payload.file);
    }
  } finally {
    db.close();
  }
}

/** The modules, file graph, and manifest keys of an index, with `root` spelled `<root>`. */
function rootRelativeIndex(index: ProjectIndex, root: string): string {
  const snapshot = JSON.stringify({
    modules: [...index.byFile.values()],
    nodes: [...index.graph.nodes],
    edges: index.graph.edges,
    manifest: [...(index.manifestEntries?.keys() ?? [])],
  });
  return snapshot.replaceAll(`${normalizePath(root)}/`, "<root>/");
}

async function expectWorkspaceExternalReexportCacheRoundTrip(): Promise<void> {
  const workspaceRoot = await mkTmpDir("dg-cache-workspace-external-reexport-");
  const appRoot = path.join(workspaceRoot, "packages", "app");
  const externalPackageRoot = path.join(workspaceRoot, "packages", "external");
  const moduleSpecifier = "@fixture/external";
  await fsp.mkdir(path.join(externalPackageRoot, "src"), { recursive: true });
  await fsp.mkdir(appRoot, { recursive: true });
  await fsp.writeFile(
    path.join(workspaceRoot, "package.json"),
    JSON.stringify({ private: true, workspaces: ["packages/*"] }),
    "utf8",
  );
  await fsp.writeFile(
    path.join(externalPackageRoot, "package.json"),
    JSON.stringify({ name: moduleSpecifier, main: "./src/index.ts" }),
    "utf8",
  );
  await fsp.writeFile(path.join(externalPackageRoot, "src", "index.ts"), "export const value = 1;\n", "utf8");
  await fsp.writeFile(path.join(appRoot, "barrel.ts"), `export { value } from "${moduleSpecifier}";\n`, "utf8");

  const cold = await buildProjectIndex(appRoot, { cache: "disk", threads: 1 });
  const coldBarrel = [...cold.byFile.values()].find((module) => module.file.endsWith("barrel.ts"));
  const coldReexport = coldBarrel?.exports.find((entry) => entry.type === "reexport");
  expect(coldReexport?.type).toBe("reexport");
  if (coldReexport?.type === "reexport") {
    expect(coldReexport.fromModule).toBe(moduleSpecifier);
    expect(coldReexport.moduleSpecifier).toBe(moduleSpecifier);
  }

  closeDiskCacheDatabase(appRoot, { cache: "disk" });
  clearMemoryCache();

  const warm = await buildProjectIndex(appRoot, { cache: "disk", threads: 1 });
  const warmBarrel = [...warm.byFile.values()].find((module) => module.file.endsWith("barrel.ts"));
  const warmReexport = warmBarrel?.exports.find((entry) => entry.type === "reexport");
  expect(warmReexport?.type).toBe("reexport");
  if (warmReexport?.type === "reexport") {
    expect(warmReexport.fromModule).toBe(moduleSpecifier);
    expect(warmReexport.moduleSpecifier).toBe(moduleSpecifier);
  }

  closeDiskCacheDatabase(appRoot, { cache: "disk" });
  clearMemoryCache();
}

describe("persisted cache rehydration is confined to the project root", () => {
  nativeDescribe("workspace-external reexports", () => {
    it("retains the raw specifier across cold and warm native index builds", async () => {
      await expectWorkspaceExternalReexportCacheRoundTrip();
    });
  });

  it("rejects module cache rows whose persisted relative file path escapes the project root", async () => {
    const root = await mkTmpDir("dg-confine-module-");
    const file = path.join(root, "a.ts");
    const sig = "sig-traversal";

    writeToCache(root, file, sig, moduleFor(file), { cache: "disk" });
    closeDiskCacheDatabase(root, { cache: "disk" });

    const dbPath = cacheDatabasePath(root, { cache: "disk" }, "index-cache.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      const maliciousModule: ModuleIndex = {
        file: "../outside.ts",
        exports: [],
        imports: [],
        locals: [],
      };
      const maliciousPayload = brotliCompressSync(Buffer.from(JSON.stringify(maliciousModule)));
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        maliciousPayload,
        cacheRelativePath(root, file),
      );
    } finally {
      db.close();
    }

    // The confinement helper must reject the row before its path is ever rehydrated into a
    // module, so this must read back as a clean cache miss rather than an escaped absolute path.
    expect(tryLoadFromCache(root, file, sig, { cache: "disk" })).toBeNull();

    closeDiskCacheDatabase(root, { cache: "disk" });
    clearMemoryCache();
  });

  it("rejects module cache imports whose resolved relative path escapes the project root", async () => {
    const root = await mkTmpDir("dg-confine-module-import-");
    const file = path.join(root, "a.ts");
    const sig = "sig-traversal-import";

    writeToCache(root, file, sig, moduleFor(file), { cache: "disk" });
    closeDiskCacheDatabase(root, { cache: "disk" });

    const dbPath = cacheDatabasePath(root, { cache: "disk" }, "index-cache.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      const maliciousModule: ModuleIndex = {
        file: "a.ts",
        exports: [],
        locals: [],
        imports: [
          {
            kind: "default",
            local: "outside",
            from: "../outside.ts",
            resolved: "../../outside.ts",
          },
        ],
      };
      const maliciousPayload = brotliCompressSync(Buffer.from(JSON.stringify(maliciousModule)));
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        maliciousPayload,
        cacheRelativePath(root, file),
      );
    } finally {
      db.close();
    }

    expect(tryLoadFromCache(root, file, sig, { cache: "disk" })).toBeNull();

    closeDiskCacheDatabase(root, { cache: "disk" });
    clearMemoryCache();
  });

  it("rejects module cache reexports whose persisted target path escapes the project root", async () => {
    const root = await mkTmpDir("dg-confine-module-reexport-");
    const file = path.join(root, "barrel.ts");
    const sig = "sig-traversal-reexport";

    writeToCache(root, file, sig, moduleFor(file), { cache: "disk" });
    closeDiskCacheDatabase(root, { cache: "disk" });

    const dbPath = cacheDatabasePath(root, { cache: "disk" }, "index-cache.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      const maliciousModule: ModuleIndex = {
        file: "barrel.ts",
        exports: [
          {
            type: "reexport",
            exportedAs: "outside",
            fromModule: "../../outside.ts",
            sourceSpecifier: "./outside",
          },
        ],
        imports: [],
        locals: [],
      };
      const maliciousPayload = brotliCompressSync(Buffer.from(JSON.stringify(maliciousModule)));
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        maliciousPayload,
        cacheRelativePath(root, file),
      );
    } finally {
      db.close();
    }

    expect(tryLoadFromCache(root, file, sig, { cache: "disk" })).toBeNull();

    closeDiskCacheDatabase(root, { cache: "disk" });
    clearMemoryCache();
  });

  it("preserves unresolved external reexports through a module-cache round trip", async () => {
    const root = await mkTmpDir("dg-confine-module-external-reexport-");
    const file = path.join(root, "barrel.ts");
    const sig = "sig-external-reexport";
    const externalSpecifier = "external-package/subpath";
    const module: ModuleIndex = {
      file,
      exports: [
        {
          type: "reexport",
          exportedAs: "externalValue",
          fromModule: externalSpecifier,
          sourceSpecifier: "externalValue",
        },
      ],
      imports: [],
      locals: [],
    };

    writeToCache(root, file, sig, module, { cache: "disk" });
    const loaded = tryLoadFromCache(root, file, sig, { cache: "disk" });
    const reexport = loaded?.exports.find((entry) => entry.type === "reexport");

    expect(reexport?.type).toBe("reexport");
    if (reexport?.type === "reexport") {
      expect(reexport.fromModule).toBe(externalSpecifier);
      expect(reexport.moduleSpecifier).toBe(externalSpecifier);
    }

    closeDiskCacheDatabase(root, { cache: "disk" });
    clearMemoryCache();
  });

  it("rejects a persisted project snapshot whose projectFiles escape the project root", async () => {
    const root = await mkTmpDir("dg-confine-snapshot-projectfiles-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const snapshotPath = snapshotPathFor(root);
    const raw = await fsp.readFile(snapshotPath);
    const payload = JSON.parse(brotliDecompressSync(raw).toString("utf8")) as {
      projectFiles?: Array<Record<string, unknown>>;
    };
    payload.projectFiles = [
      { path: "../../outside.ts", kind: "file", type: "node", role: "manifest", projectRoot: "." },
    ];
    await fsp.writeFile(snapshotPath, brotliCompressSync(Buffer.from(JSON.stringify(payload))));

    // A confined rehydration must discard the whole snapshot rather than silently accepting an
    // out-of-root entry, so the rebuild must not surface the smuggled path anywhere in the index.
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const projectFilePaths = (index.projectFiles ?? []).map((entry) => entry.path);
    expect(projectFilePaths.some((filePath) => filePath.includes("outside.ts"))).toBe(false);
    expect([...index.byFile.keys()].some((file) => file.endsWith("a.ts"))).toBe(true);
  });

  it("rejects a persisted project snapshot whose graph paths escape the project root", async () => {
    const root = await mkTmpDir("dg-confine-snapshot-graph-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const snapshotPath = snapshotPathFor(root);
    const raw = await fsp.readFile(snapshotPath);
    const payload = JSON.parse(brotliDecompressSync(raw).toString("utf8")) as {
      graph?: { nodes?: string[] };
    };
    if (!payload.graph) throw new Error("Expected the persisted snapshot graph.");
    payload.graph.nodes = ["../../outside.ts"];
    await fsp.writeFile(snapshotPath, brotliCompressSync(Buffer.from(JSON.stringify(payload))));

    // Snapshot graph paths are rehydrated before the warm index is returned, so an escaped
    // node rejects the snapshot and forces a root-confined rebuild.
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    expect([...index.graph.nodes].some((file) => file.includes("outside.ts"))).toBe(false);
    expect([...index.byFile.keys()].some((file) => file.endsWith("a.ts"))).toBe(true);
  });

  it("rejects a persisted project snapshot whose reexport target escapes the project root", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-confine-snapshot-reexport-");
    await fsp.writeFile(path.join(root, "dependency.ts"), "export const dependency = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "barrel.ts"), "export { dependency } from './dependency';\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const snapshotPath = snapshotPathFor(root);
    const raw = await fsp.readFile(snapshotPath);
    const payload = JSON.parse(brotliDecompressSync(raw).toString("utf8")) as {
      modules?: Array<{ file?: string; exports?: Array<Record<string, unknown>> }>;
    };
    const db = new DatabaseSync(path.join(root, ".codegraph", "cache", "index-v1", "index-cache.sqlite"));
    try {
      const rows = db.prepare("SELECT payload FROM module_cache").all() as Array<{ payload: Uint8Array }>;
      const byFile = new Map<string, { file?: string; exports?: Array<Record<string, unknown>> }>();
      for (const row of rows) {
        const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
          file?: string;
          exports?: Array<Record<string, unknown>>;
        };
        if (typeof parsed.file === "string") byFile.set(parsed.file, parsed);
      }
      for (const module of payload.modules ?? []) {
        if (typeof module.file === "string") byFile.set(module.file, module);
      }
      payload.modules = [...byFile.values()];
    } finally {
      db.close();
    }
    const barrel = payload.modules?.find((module) => module.file === "barrel.ts");
    const reexport = barrel?.exports?.find((entry) => entry.type === "reexport");
    if (!reexport) throw new Error("Expected the persisted barrel reexport.");
    reexport.fromModule = "../../outside.ts";
    await fsp.writeFile(snapshotPath, brotliCompressSync(Buffer.from(JSON.stringify(payload))));

    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const barrelModule = [...index.byFile.values()].find((module) => module.file.endsWith("barrel.ts"));
    const rebuiltReexport = barrelModule?.exports.find((entry) => entry.type === "reexport");
    expect(rebuiltReexport?.type).toBe("reexport");
    if (rebuiltReexport?.type === "reexport") {
      expect(rebuiltReexport.fromModule).not.toContain("outside.ts");
    }
  });

  it("preserves unresolved external reexports through a project-snapshot round trip", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-confine-snapshot-external-reexport-");
    const externalSpecifier = "external-package/subpath";
    await fsp.writeFile(
      path.join(root, "barrel.ts"),
      `export { externalValue } from "${externalSpecifier}";\n`,
      "utf8",
    );
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest for persisted snapshot.");

    const snapshot = await tryLoadProjectIndexSnapshot(root, { cache: "disk", threads: 1 }, manifest);
    const barrel = [...(snapshot?.index.byFile.values() ?? [])].find((module) => module.file.endsWith("barrel.ts"));
    const reexport = barrel?.exports.find((entry) => entry.type === "reexport");

    expect(reexport?.type).toBe("reexport");
    if (reexport?.type === "reexport") expect(reexport.fromModule).toBe(externalSpecifier);
  });

  it("rejects manifest file keys that escape the project root before cache probes", async () => {
    const root = await mkTmpDir("dg-confine-manifest-key-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const manifestPath = path.join(root, ".codegraph", "cache", "index-v1", "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as { files?: Record<string, unknown> };
    manifest.files = { "../../outside.ts": { sig: "tampered", edges: [] } };
    await fsp.writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    expect(await loadManifest(root, { cache: "disk" })).toBeNull();
  });

  it("names the escaping field when a manifest edge target leaves the project root", async () => {
    const root = await mkTmpDir("dg-confine-manifest-edge-");
    await fsp.writeFile(path.join(root, "lib.ts"), "export const lib = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "a.ts"), 'import { lib } from "./lib";\nexport const a = lib;\n', "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const manifestPath = path.join(root, ".codegraph", "cache", "index-v1", "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as {
      files: Record<string, { edges: Array<{ from: string; to: { type: string; path?: string } }> }>;
    };
    const edge = manifest.files["a.ts"]?.edges.find((candidate) => candidate.to.type === "file");
    if (!edge) throw new Error("Expected the persisted import edge.");
    // The source spells the file key, which resolves first: only the target escapes.
    expect(edge.from).toBe("a.ts");
    edge.to.path = "../../outside.ts";
    await fsp.writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    const report: BuildReport = { timings: {} };
    expect(await loadManifest(root, { cache: "disk" }, report)).toBeNull();
    expect(report.manifest?.corruptions?.[0]?.reason).toContain(
      "Persisted manifest edge target is outside project root",
    );
  });

  it("restores every stored path of a bulk module load under the project root", async () => {
    const root = await mkTmpDir("dg-confine-bulk-");
    const projectPath = (file: string): string => normalizePath(path.join(root, file));
    try {
      storeModuleRows(root, [
        storedModule("lib.ts"),
        storedModule("a.ts", {
          // Results are kept by the exact stored spelling: a dot segment resolves to the module's own file, and a case
          // variant keeps its own spelling instead of taking the module's.
          locals: [storedSymbol("a.ts", "value"), storedSymbol("./a.ts", "dotted"), storedSymbol("A.ts", "upper")],
          imports: [{ kind: "named", local: "value", imported: "value", from: "./lib", resolved: "lib.ts" }],
          exports: [{ type: "local", exportedAs: "value", target: storedSymbol("a.ts", "value") }],
        }),
      ]);

      const consumer = loadAllCachedModules(root, { cache: "disk" })?.get(fileIdentityKey(projectPath("a.ts")))?.mod;
      expect(consumer?.file).toBe(projectPath("a.ts"));
      expect(consumer?.locals.map((local) => local.file)).toEqual([
        projectPath("a.ts"),
        projectPath("a.ts"),
        projectPath("A.ts"),
      ]);
      expect(consumer?.exports.map((entry) => (entry.type === "local" ? entry.target.file : ""))).toEqual([
        projectPath("a.ts"),
      ]);
      expect(consumer?.imports.map((binding) => binding.resolved)).toEqual([projectPath("lib.ts")]);
    } finally {
      closeDiskCacheDatabase(root, { cache: "disk" });
      clearMemoryCache();
    }
  });

  it.each([
    ["a symbol", (escaped: SymbolDef): Partial<ModuleIndex> => ({ locals: [storedSymbol("a.ts", "a"), escaped] })],
    [
      "a local export",
      (escaped: SymbolDef): Partial<ModuleIndex> => ({
        exports: [{ type: "local", exportedAs: "escaped", target: escaped }],
      }),
    ],
  ])("rejects a bulk module load when %s names a file outside the project root", async (_kind, change) => {
    const root = await mkTmpDir("dg-confine-bulk-escape-");
    try {
      storeModuleRows(root, [storedModule("lib.ts"), storedModule("a.ts", change(storedSymbol("../outside.ts", "x")))]);

      // The symbol does not take its module's file: the escaping row rejects the load like any corrupt row.
      expect(loadAllCachedModules(root, { cache: "disk" })).toBeNull();
    } finally {
      closeDiskCacheDatabase(root, { cache: "disk" });
      clearMemoryCache();
    }
  });

  it("rejects persisted bloom filters keyed by a path that escapes the project root", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-confine-bloom-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1, useBloomFilters: true });

    const bloomSnapshotPath = path.join(cacheRoot(root, { cache: "disk" }), BLOOM_FILTER_SNAPSHOT_FILENAME);
    const raw = await fsp.readFile(bloomSnapshotPath);
    const payload = JSON.parse(brotliDecompressSync(raw).toString("utf8")) as {
      bloomFilters?: Record<string, unknown>;
    };
    const sampleFilter = Object.values(payload.bloomFilters ?? {})[0];
    expect(sampleFilter).toBeDefined();
    payload.bloomFilters = { "../../outside.ts": sampleFilter };
    await fsp.writeFile(bloomSnapshotPath, brotliCompressSync(Buffer.from(JSON.stringify(payload))));
    await fsp.rm(snapshotPathFor(root));

    const bloomFilters = await tryLoadPersistedBloomFilters(root, { cache: "disk" });
    expect(bloomFilters).toBeNull();
  });
});

describe("persisted cache paths follow the root of each load", () => {
  async function loadSnapshotIndex(root: string): Promise<ProjectIndex | undefined> {
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error(`Expected the persisted manifest of ${root}.`);
    const snapshot = await tryLoadProjectIndexSnapshot(root, { cache: "disk", threads: 1 }, manifest);
    return snapshot?.index;
  }

  it("resolves the same stored paths under each root when one process loads a project and its copy", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-load-root-");
    const copyRoot = `${root}-copy`;
    try {
      await fsp.writeFile(path.join(root, "lib.ts"), "export function helper() { return 1; }\n", "utf8");
      await fsp.writeFile(path.join(root, "barrel.ts"), 'export { helper } from "./lib";\n', "utf8");
      await fsp.writeFile(
        path.join(root, "main.ts"),
        'import { helper } from "./barrel";\nexport const value = helper();\n',
        "utf8",
      );
      await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const original = await loadSnapshotIndex(root);
      closeDiskCacheDatabase(root, { cache: "disk" });
      // The copy holds the same manifest, snapshot, and module rows, all stored relative to the root.
      await fsp.cp(root, copyRoot, { recursive: true });
      const copy = await loadSnapshotIndex(copyRoot);

      expect(original?.byFile.size).toBe(3);
      expect(copy?.byFile.size).toBe(3);
      if (!original || !copy) throw new Error("Expected both snapshots to load.");
      const copyPaths = rootRelativeIndex(copy, copyRoot);
      expect(copyPaths).toBe(rootRelativeIndex(original, root));
      expect(copyPaths).toContain("<root>/barrel.ts");
      expect(copyPaths).not.toContain(`${normalizePath(root)}/`);
    } finally {
      closeDiskCacheDatabase(root, { cache: "disk" });
      closeDiskCacheDatabase(copyRoot, { cache: "disk" });
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(copyRoot, { recursive: true, force: true });
    }
  });
});

describe("cache anchor configuration rejects the home directory and filesystem roots", () => {
  it("throws when --cache-dir/cacheDir points at the home directory", async () => {
    const root = await mkTmpDir("dg-anchor-cachedir-home-");
    const home = os.homedir();
    try {
      expect(() => resolveCacheLocation(root, { cacheDir: home })).toThrow(home);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("throws when CODEGRAPH_CACHE_DIR points at the home directory", async () => {
    const root = await mkTmpDir("dg-anchor-envvar-home-");
    const home = os.homedir();
    const previous = process.env.CODEGRAPH_CACHE_DIR;
    process.env.CODEGRAPH_CACHE_DIR = home;
    try {
      expect(() => resolveCacheLocation(root, {})).toThrow(home);
    } finally {
      if (previous === undefined) delete process.env.CODEGRAPH_CACHE_DIR;
      else process.env.CODEGRAPH_CACHE_DIR = previous;
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("throws when an absolute cache.location points at the home directory", async () => {
    const root = await mkTmpDir("dg-anchor-location-home-");
    const home = os.homedir();
    try {
      expect(() => resolveCacheLocation(root, { cacheLocation: home })).toThrow(home);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("throws when the configured anchor is the filesystem root of the project's drive", async () => {
    const root = await mkTmpDir("dg-anchor-fsroot-");
    const fsRoot = path.parse(root).root;
    try {
      expect(() => resolveCacheLocation(root, { cacheDir: fsRoot })).toThrow(fsRoot);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a legitimate subdirectory under the home directory as an explicit anchor", async () => {
    const root = await mkTmpDir("dg-anchor-home-subdir-");
    const anchor = path.join(os.homedir(), `.codegraph-cache-confinement-test-${path.basename(root)}`);
    try {
      const resolved = resolveCacheLocation(root, { cacheDir: anchor });

      expect(resolved.anchor).toBe(path.resolve(anchor));
      expect(resolved.layer).toBe("explicit");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("cache anchor discovery walks ancestor .codegraph manifests", () => {
  it("anchors at an ancestor directory containing .codegraph/manifest.json", async () => {
    const ancestor = await mkTmpDir("dg-anchor-manifest-ancestor-");
    try {
      await fsp.mkdir(path.join(ancestor, ".codegraph"), { recursive: true });
      await fsp.writeFile(path.join(ancestor, ".codegraph", "manifest.json"), "{}", "utf8");
      const projectRoot = path.join(ancestor, "packages", "app");
      await fsp.mkdir(projectRoot, { recursive: true });

      const resolved = resolveCacheLocation(projectRoot);

      expect(resolved.layer).toBe("manifest");
      expect(resolved.anchor).toBe(path.resolve(ancestor));
      expect(resolved.path.startsWith(path.resolve(ancestor))).toBe(true);
      expect(path.basename(resolved.path)).toMatch(/^project-[0-9a-f]{64}$/);
    } finally {
      await fsp.rm(ancestor, { recursive: true, force: true });
    }
  });
});

describe("indexed file inputs below a regular file", () => {
  it("tolerates a path under a regular file like any other missing path", async () => {
    const root = await mkTmpDir("cg-notdir-inputs-");
    const file = path.join(root, "README.md");
    await fsp.writeFile(file, "readme\n", "utf8");
    const nested = path.join(file, "gone.ts");
    await expect(
      normalizeIndexedFileInputsWithinRoot(root, createPathContext(root), [nested], "files"),
    ).resolves.toHaveLength(1);
  });

  it("tolerates ENOTDIR from stat and realpath on every platform", async () => {
    const root = await mkTmpDir("cg-notdir-inputs-mocked-");
    const file = path.join(root, "README.md");
    await fsp.writeFile(file, "readme\n", "utf8");
    const nested = path.join(file, "gone.ts");
    const notADirectory = (target: string) =>
      Object.assign(new Error(`ENOTDIR: not a directory '${target}'`), { code: "ENOTDIR" });
    const originalStat = fsp.stat.bind(fsp);
    const originalRealpath = fsp.realpath.bind(fsp);
    const under = (target: unknown): target is string =>
      typeof target === "string" && target.replaceAll("\\", "/").startsWith(file.replaceAll("\\", "/") + "/");
    const statSpy = vi
      .spyOn(fsp, "stat")
      .mockImplementation(((target: Parameters<typeof fsp.stat>[0], ...rest: []) =>
        under(target) ? Promise.reject(notADirectory(target)) : originalStat(target, ...rest)) as typeof fsp.stat);
    const realpathSpy = vi
      .spyOn(fsp, "realpath")
      .mockImplementation(((target: Parameters<typeof fsp.realpath>[0], ...rest: []) =>
        under(target)
          ? Promise.reject(notADirectory(target))
          : originalRealpath(target, ...rest)) as typeof fsp.realpath);
    try {
      await expect(
        normalizeIndexedFileInputsWithinRoot(root, createPathContext(root), [nested], "files"),
      ).resolves.toHaveLength(1);
    } finally {
      statSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });
});
