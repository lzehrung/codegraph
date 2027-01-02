import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  getUndocumentedApiSurface,
  type BuildReport,
} from "../src/index.js";
import { PROJECT_SNAPSHOT_VERSION, tryLoadProjectIndexSnapshot } from "../src/indexer/build-cache/project-snapshot.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache/module-cache.js";
import { loadManifest } from "../src/indexer/build-cache/manifest.js";
import { expandStarImports } from "../src/indexer/expand-star-imports.js";
import { SymbolKind, type ModuleIndex } from "../src/indexer/types.js";
import { __resetNativeTreeSitterBindingForTests } from "../src/native/tree-sitter-native.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { cacheFolder, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { failNativeTreeReconstructionFor } from "./helpers/native-tree.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  __resetNativeTreeSitterBindingForTests();
  await roots.cleanup();
});

function cacheDir(root: string): string {
  return cacheFolder(root);
}

function snapshotPath(root: string): string {
  return path.join(cacheDir(root), "project-index-snapshot.json");
}

function sqlitePath(root: string): string {
  return path.join(cacheDir(root), "index-cache.sqlite");
}

type SnapshotModule = { file: string; imports?: Array<{ kind: string; from: string }> };

async function readSnapshot(root: string): Promise<{
  version: number;
  modules: SnapshotModule[];
  fileSignatures: Record<string, unknown>;
}> {
  const raw = await fsp.readFile(snapshotPath(root));
  return JSON.parse(brotliDecompressSync(raw).toString("utf8")) as {
    version: number;
    modules: SnapshotModule[];
    fileSignatures: Record<string, unknown>;
  };
}

function sqliteModuleFiles(root: string): Set<string> {
  const db = new DatabaseSync(sqlitePath(root));
  try {
    const rows = db.prepare("SELECT file FROM module_cache").all() as Array<{ file: string }>;
    return new Set(rows.map((row) => row.file));
  } finally {
    db.close();
  }
}

function sqliteModulePayloads(root: string): Array<{ file: string; nativeOutcome?: string; parserDegraded?: boolean }> {
  const db = new DatabaseSync(sqlitePath(root));
  try {
    const rows = db.prepare("SELECT payload FROM module_cache").all() as Array<{ payload: Uint8Array }>;
    return rows.map(
      (row) =>
        JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
          file: string;
          nativeOutcome?: string;
          parserDegraded?: boolean;
        },
    );
  } finally {
    db.close();
  }
}

function stepNames(report: BuildReport): string[] {
  return (report.timings?.steps ?? []).map((step) => step.name);
}

describe("thin project snapshot", () => {
  it("keeps SQLite-backed module bodies out of the snapshot and hydrates them on load", async () => {
    const root = await roots.create("cg-thin-snapshot-");
    await fsp.writeFile(path.join(root, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "beta.ts"), "export const beta = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "pkg.json"), "{}\n", "utf8");

    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshot = await readSnapshot(root);
    const sqliteFiles = sqliteModuleFiles(root);

    expect(snapshot.version).toBe(PROJECT_SNAPSHOT_VERSION);
    expect(sqliteFiles.has("alpha.ts")).toBe(true);
    expect(sqliteFiles.has("beta.ts")).toBe(true);
    expect(snapshot.modules.some((module) => module.file === "alpha.ts" || module.file.endsWith("/alpha.ts"))).toBe(
      false,
    );
    expect(snapshot.modules.some((module) => module.file === "beta.ts" || module.file.endsWith("/beta.ts"))).toBe(
      false,
    );
    expect(snapshot.modules.length).toBeLessThan(index.byFile.size);

    const alpha = index.byFile.get(fileIdentityKey(normalizePath(path.join(root, "alpha.ts"))));
    expect(alpha?.locals.some((local) => local.localName === "alpha")).toBe(true);
  });

  it("does not re-serialize unchanged modules after a one-file edit, then hits the unchanged fast path", async () => {
    const root = await roots.create("cg-thin-snapshot-edit-");
    await fsp.writeFile(path.join(root, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "beta.ts"), "export const beta = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    await fsp.writeFile(path.join(root, "alpha.ts"), "export const alpha = 2;\n", "utf8");
    const incrementalReport: BuildReport = { timings: {} };
    const updated = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report: incrementalReport });
    expect(stepNames(incrementalReport).includes("snapshot-write")).toBe(true);
    expect(
      updated.byFile
        .get(fileIdentityKey(normalizePath(path.join(root, "alpha.ts"))))
        ?.locals.some((local) => local.localName === "alpha"),
    ).toBe(true);
    const snapshot = await readSnapshot(root);
    expect(snapshot.modules.some((module) => module.file === "beta.ts" || module.file.endsWith("/beta.ts"))).toBe(
      false,
    );

    const warmReport: BuildReport = { timings: {} };
    const warm = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report: warmReport });
    expect(warmReport.files?.parsed ?? 0).toBe(0);
    expect((warmReport.files?.cached ?? 0) > 0).toBe(true);
    expect(stepNames(warmReport).includes("snapshot-write")).toBe(false);
    expect(
      warm.byFile
        .get(fileIdentityKey(normalizePath(path.join(root, "alpha.ts"))))
        ?.locals.some((local) => local.localName === "alpha"),
    ).toBe(true);
  });

  it("drops a deleted file from snapshot identity and loaders", async () => {
    const root = await roots.create("cg-thin-snapshot-delete-");
    const gonePath = path.join(root, "gone.ts");
    await fsp.writeFile(path.join(root, "keep.ts"), "export const keep = 1;\n", "utf8");
    await fsp.writeFile(gonePath, "export const gone = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    await fsp.rm(gonePath);

    const updated = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(updated.byFile.has(fileIdentityKey(normalizePath(gonePath)))).toBe(false);
    expect(updated.byFile.has(fileIdentityKey(normalizePath(path.join(root, "keep.ts"))))).toBe(true);
    const snapshot = await readSnapshot(root);
    expect(Object.keys(snapshot.fileSignatures).some((file) => file.includes("gone.ts"))).toBe(false);
  });

  it("loads a snapshot that embeds every module body", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-thin-snapshot-embedded-");
    await fsp.writeFile(path.join(root, "alpha.php"), "<?php const alpha = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "beta.php"), "<?php const beta = 1;\n", "utf8");
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshot = await readSnapshot(root);
    const byFile = new Map<string, { file: string }>();
    for (const module of sqliteModulePayloads(root)) byFile.set(module.file, module);
    for (const module of snapshot.modules) byFile.set(module.file, module);
    const embedded = { ...snapshot, modules: [...byFile.values()] };
    await fsp.writeFile(
      snapshotPath(root),
      brotliCompressSync(JSON.stringify(embedded), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    );

    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after the disk build.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    expect(loaded).not.toBeNull();
    expect(loaded?.index.byFile.size).toBe(index.byFile.size);
    expect(
      loaded?.index.byFile
        .get(fileIdentityKey(normalizePath(path.join(root, "alpha.php"))))
        ?.locals.some((local) => local.localName === "alpha"),
    ).toBe(true);
    closeDiskCacheDatabase(root, { cache: "disk" });
  });

  it("rejects a snapshot with a malformed docstring-check marker", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-snapshot-docstring-marker-");
    await fsp.writeFile(path.join(root, "api.php"), "/** documented */\nexport function documented() {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshot = await readSnapshot(root);
    const modules = new Map<string, { file: string; docstringsChecked?: string }>();
    for (const module of sqliteModulePayloads(root)) modules.set(module.file, module);
    for (const module of snapshot.modules) modules.set(module.file, module);
    const api = modules.get("api.php");
    if (!api) throw new Error("Expected api.ts in the module cache.");
    modules.set("api.php", { ...api, docstringsChecked: "yes" });
    const malformed = { ...snapshot, modules: [...modules.values()] };
    await fsp.writeFile(
      snapshotPath(root),
      brotliCompressSync(JSON.stringify(malformed), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    );
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after the disk build.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    expect(loaded).toBeNull();
  });

  it("rebuilds a malformed SQLite module rather than trusting missing documentation", async () => {
    useTypeScriptEngine("module rows");
    const root = await roots.create("cg-module-docstring-marker-");
    await fsp.writeFile(
      path.join(root, "api.scss"),
      "/** documented */\n@function documented() { @return 1; }\n@function undocumented() { @return 2; }\n",
      "utf8",
    );
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const db = new DatabaseSync(sqlitePath(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get("api.scss") as
        | { payload: Uint8Array }
        | undefined;
      if (!row) throw new Error("Expected cached api.scss module.");
      const module = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
        docstringsChecked?: unknown;
        exports: Array<{ type: string; target?: { localName: string; docstring?: string } }>;
      };
      module.docstringsChecked = "yes";
      const documented = module.exports.find(
        (entry) => entry.type === "local" && entry.target?.localName === "documented",
      );
      if (!documented?.target) throw new Error("Expected documented export in cached module.");
      delete documented.target.docstring;
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(module)),
        "api.scss",
      );
    } finally {
      db.close();
    }
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(getUndocumentedApiSurface(rebuilt)).toMatchObject({
      symbols: [{ name: "undocumented" }],
      coverage: { state: "complete" },
    });
  });

  it("persists each module's native outcome and rejects a snapshot with a malformed one", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-snapshot-native-outcome-");
    await fsp.writeFile(path.join(root, "api.php"), "<?php function api() {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshot = await readSnapshot(root);
    const modules = new Map<string, { file: string; nativeOutcome?: string }>();
    for (const module of sqliteModulePayloads(root)) modules.set(module.file, module);
    for (const module of snapshot.modules) modules.set(module.file, module);
    const api = modules.get("api.php");
    if (!api) throw new Error("Expected api.ts in the module cache.");
    expect(api.nativeOutcome).toBe("used");
    modules.set("api.php", { ...api, nativeOutcome: "maybe" });
    const malformed = { ...snapshot, modules: [...modules.values()] };
    await fsp.writeFile(
      snapshotPath(root),
      brotliCompressSync(JSON.stringify(malformed), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    );
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after the disk build.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    expect(loaded).toBeNull();
  });

  it("rebuilds a SQLite module with a malformed native outcome instead of reusing it", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-module-native-outcome-");
    await fsp.writeFile(path.join(root, "api.php"), "<?php function api() {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const db = new DatabaseSync(sqlitePath(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get("api.php") as
        | { payload: Uint8Array }
        | undefined;
      if (!row) throw new Error("Expected cached api.ts module.");
      const module = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as { nativeOutcome?: unknown };
      module.nativeOutcome = "maybe";
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(module)),
        "api.php",
      );
    } finally {
      db.close();
    }
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(rebuilt.byFile.get(fileIdentityKey(normalizePath(path.join(root, "api.php"))))?.nativeOutcome).toBe("used");
  });

  it("keeps a parser-degraded star importer's markers in the module cache and when the snapshot loads", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-snapshot-parser-degraded-");
    await fsp.writeFile(path.join(root, "lib.php"), "<?php function helper() { return 1; }\n", "utf8");
    await fsp.writeFile(path.join(root, "consumer.php"), "<?php // treeless\nrequire_once './lib.php';\n", "utf8");
    await fsp.writeFile(path.join(root, "neighbor.php"), "<?php function neighbor() { return 1; }\n", "utf8");
    failNativeTreeReconstructionFor("treeless");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    __resetNativeTreeSitterBindingForTests();

    const rows = new Map(sqliteModulePayloads(root).map((module) => [module.file, module]));
    expect(rows.get("consumer.php")).toMatchObject({ nativeOutcome: "used", parserDegraded: true });
    expect(rows.get("lib.php")).toMatchObject({ nativeOutcome: "used" });
    expect(rows.get("lib.php")?.parserDegraded).toBeUndefined();

    // The snapshot load expands the star import into a copy of the importer, which must keep both markers.
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after the disk build.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    closeDiskCacheDatabase(root, { cache: "disk" });
    if (!loaded) throw new Error("Expected the snapshot to load.");
    const consumer = loaded.index.byFile.get(fileIdentityKey(normalizePath(path.join(root, "consumer.php"))));
    const lib = loaded.index.byFile.get(fileIdentityKey(normalizePath(path.join(root, "lib.php"))));
    expect(consumer).toMatchObject({ nativeOutcome: "used", parserDegraded: true });
    expect(consumer?.imports.some((binding) => binding.kind === "named" && binding.local === "helper")).toBe(true);
    expect(lib?.parserDegraded).toBeUndefined();

    // An unrelated update must keep the row of the degraded importer. A later full build reads it again.
    await fsp.writeFile(path.join(root, "neighbor.php"), "<?php function neighbor() { return 2; }\n", "utf8");
    await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    const report: BuildReport = { timings: {} };
    const full = await buildProjectIndex(root, { cache: "disk", threads: 1, report });
    expect(report.cache?.misses).toBe(0);
    expect(full.byFile.get(fileIdentityKey(normalizePath(path.join(root, "consumer.php"))))).toMatchObject({
      nativeOutcome: "used",
      parserDegraded: true,
    });
    await fsp.writeFile(path.join(root, "lib.php"), "<?php function other() { return 2; }\n", "utf8");
    const reloaded = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    const consumerKey = fileIdentityKey(normalizePath(path.join(root, "consumer.php")));
    const named = reloaded.byFile
      .get(consumerKey)
      ?.imports.flatMap((binding) => (binding.kind === "named" ? [binding.local] : []));
    expect(named).toEqual(["other"]);
  });

  it("rejects a snapshot with a malformed parser-degraded marker", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-snapshot-parser-degraded-malformed-");
    await fsp.writeFile(path.join(root, "api.php"), "<?php function api() {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshot = await readSnapshot(root);
    const modules = new Map<string, { file: string; parserDegraded?: unknown }>();
    for (const module of sqliteModulePayloads(root)) modules.set(module.file, module);
    for (const module of snapshot.modules) modules.set(module.file, module);
    const api = modules.get("api.php");
    if (!api) throw new Error("Expected api.ts in the module cache.");
    modules.set("api.php", { ...api, parserDegraded: "yes" });
    const malformed = { ...snapshot, modules: [...modules.values()] };
    await fsp.writeFile(
      snapshotPath(root),
      brotliCompressSync(JSON.stringify(malformed), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    );
    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after the disk build.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    expect(loaded).toBeNull();
  });

  it("rebuilds a SQLite module with a malformed parser-degraded marker instead of reusing it", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-module-parser-degraded-");
    await fsp.writeFile(path.join(root, "api.php"), "<?php function api() {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const db = new DatabaseSync(sqlitePath(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get("api.php") as
        | { payload: Uint8Array }
        | undefined;
      if (!row) throw new Error("Expected cached api.ts module.");
      const module = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as { parserDegraded?: unknown };
      module.parserDegraded = "yes";
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(module)),
        "api.php",
      );
    } finally {
      db.close();
    }
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    const api = rebuilt.byFile.get(fileIdentityKey(normalizePath(path.join(root, "api.php"))));
    expect(api?.parserDegraded).toBeUndefined();
  });

  it("rebuilds quietly when SQLite module payloads are unreadable", async () => {
    const root = await roots.create("cg-thin-snapshot-sqlite-corrupt-");
    await fsp.writeFile(path.join(root, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const db = new DatabaseSync(sqlitePath(root));
    try {
      db.prepare("UPDATE module_cache SET payload = ?").run("{bad json");
    } finally {
      db.close();
    }
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(
      rebuilt.byFile
        .get(fileIdentityKey(normalizePath(path.join(root, "alpha.ts"))))
        ?.locals.some((local) => local.localName === "alpha"),
    ).toBe(true);
  });

  it("expands frozen modules into copies and writes to none of them", () => {
    const libFile = normalizePath("/tmp/cg-star-lib.ts");
    const consumerFile = normalizePath("/tmp/cg-star-consumer.ts");
    const range = { start: { line: 1, column: 0 }, end: { line: 1, column: 3 } };
    const lib: ModuleIndex = {
      file: libFile,
      exports: [
        {
          type: "local",
          exportedAs: "foo",
          target: { file: libFile, localName: "foo", kind: SymbolKind.Function, range },
        },
      ],
      imports: [],
      locals: [{ file: libFile, localName: "foo", kind: SymbolKind.Function, range }],
    };
    const consumer: ModuleIndex = {
      file: consumerFile,
      exports: [],
      imports: [{ kind: "star", from: "./lib", resolved: libFile }],
      locals: [],
    };
    Object.freeze(lib);
    Object.freeze(lib.exports);
    Object.freeze(lib.locals);
    Object.freeze(consumer);
    Object.freeze(consumer.imports);
    const frozen = new Map<string, ModuleIndex>([
      [fileIdentityKey(libFile), lib],
      [fileIdentityKey(consumerFile), consumer],
    ]);
    expandStarImports(frozen);

    expect(frozen.get(fileIdentityKey(libFile))).toBe(lib);
    expect(consumer.imports).toEqual([{ kind: "star", from: "./lib", resolved: libFile }]);
    const expanded = frozen.get(fileIdentityKey(consumerFile));
    expect(expanded).not.toBe(consumer);
    expect(expanded?.imports.some((binding) => binding.kind === "named" && binding.local === "foo")).toBe(true);
  });

  it("expands star imports after hydrating SQLite module bodies", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await roots.create("cg-thin-snapshot-star-");
    await fsp.writeFile(path.join(root, "shared.php"), "<?php\nfunction widget() { return 1; }\n", "utf8");
    await fsp.writeFile(path.join(root, "consumer.php"), "<?php\nrequire 'shared.php';\nwidget();\n", "utf8");
    await fsp.writeFile(path.join(root, "other.php"), "<?php\nclass Other {}\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const consumerKey = fileIdentityKey(normalizePath(path.join(root, "consumer.php")));
    const hasWidget = (index: {
      byFile: Map<string, { imports: Array<{ kind: string; imported?: string; local?: string }> }>;
    }): boolean =>
      Boolean(
        index.byFile
          .get(consumerKey)
          ?.imports.some((binding) => binding.kind === "named" && binding.local === "widget"),
      );

    await fsp.writeFile(path.join(root, "other.php"), "<?php\nclass Other { const VALUE = 2; }\n", "utf8");
    const updated = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(hasWidget(updated)).toBe(true);

    const manifest = await loadManifest(root, { cache: "disk" });
    if (!manifest) throw new Error("Expected manifest after star-import hydrate.");
    const loaded = await tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    closeDiskCacheDatabase(root, { cache: "disk" });
    expect(loaded).not.toBeNull();
    if (!loaded) return;
    expect(hasWidget(loaded.index)).toBe(true);
  });
});
