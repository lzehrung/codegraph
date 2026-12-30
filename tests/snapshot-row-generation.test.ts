import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectEngine } from "../src/engine/selection.js";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  type BuildReport,
  type ProjectIndex,
} from "../src/index.js";
import { buildDiscoveredProjectIndex, discoverIndexSources } from "../src/indexer/build-index.js";
import {
  clearMemoryCache,
  closeDiskCacheDatabase,
  fileSignature,
  loadManifest,
  tryLoadProjectSnapshotModules,
} from "../src/indexer/build-cache.js";
import { getDiskModuleCache } from "../src/indexer/build-cache/module-cache.js";
import * as moduleSignatureModule from "../src/indexer/build-cache/module-signature.js";
import { moduleSignatureFor } from "../src/indexer/build-cache/module-signature.js";
import type { SnapshotComparableSignature } from "../src/indexer/build-cache/project-snapshot.js";
import { edgeKey, toRelativeEdge } from "../src/util/graph-edges.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { createProjectDiscoveryContext } from "../src/util/project-files.js";
import { cacheFolder, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import {
  bindings,
  coldSnapshot,
  definitionLocation,
  edges,
  moveFile,
  probeAnswers,
  referenceSummary,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbedAnswers,
  type ProbeSites,
  type Site,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const DISK = { ...SETTINGS, cache: "disk" } as const;
const MEMORY = { ...SETTINGS, cache: "memory" } as const;

/** A module row is written before the build that wrote it publishes a manifest and a snapshot. */
class StoppedBuild extends Error {}

const ORIGINAL = "export const original = 1;\n";
// The same size as ORIGINAL, so a restored file differs from an edited one in its bytes alone.
const MODIFIED = "export const modified = 2;\n";
const OTHER = "export const other = 1;\n";
/** A source whose row the TypeScript engine writes. */
const PHP = (name: string): string => `<?php\nfunction ${name}() {}\n`;
const STAMP = new Date("2025-01-01T00:00:00Z");

function cacheDir(root: string): string {
  return cacheFolder(root);
}

function rowSignature(root: string, file: string): string | undefined {
  const db = new DatabaseSync(path.join(cacheDir(root), "index-cache.sqlite"));
  try {
    const row = db.prepare("SELECT sig FROM module_cache WHERE file = ?").get(file) as { sig: string } | undefined;
    return row?.sig;
  } finally {
    db.close();
  }
}

async function withLockedModuleRows(root: string, build: () => Promise<ProjectIndex>): Promise<ProjectIndex> {
  // Hold a real SQLite writer lock but fail the cache write immediately rather than waiting out the busy timeout.
  getDiskModuleCache(root, DISK).db.pragma("busy_timeout = 0");
  const db = new DatabaseSync(path.join(cacheDir(root), "index-cache.sqlite"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    db.exec("BEGIN IMMEDIATE");
    const index = await build();
    expect(warn).toHaveBeenCalledWith(
      "Warning: Failed to write to cache:",
      expect.objectContaining({ message: "database is locked" }),
    );
    return index;
  } finally {
    warn.mockRestore();
    db.close();
    closeDiskCacheDatabase(root, DISK);
  }
}

/** The names each module declares, by project-relative file, so a module of another generation shows. */
function declarations(index: ProjectIndex, root: string): Record<string, string[]> {
  const byFile: Record<string, string[]> = {};
  for (const mod of index.byFile.values()) {
    byFile[normalizePath(path.relative(root, mod.file))] = mod.locals.map((local) => local.localName).sort();
  }
  return byFile;
}

/**
 * Writes `files`. With `stamp`, each gets one fixed modification time, so a file written again with its old bytes has
 * the signature the manifest recorded; Git tracks content, so a project under Git keeps the time it is written at.
 */
async function writeSources(root: string, files: Record<string, string>, stamp: boolean): Promise<void> {
  await writeFiles(root, files);
  if (!stamp) return;
  for (const name of Object.keys(files)) await fsp.utimes(path.join(root, name), STAMP, STAMP);
}

/** A project with a published manifest and snapshot, under Git or not. */
async function seededProject(files: Record<string, string>, options: { git: boolean }): Promise<string> {
  const root = await roots.create("cg-row-generation-");
  await writeSources(root, files, !options.git);
  if (options.git) {
    runGit(root, ["init", "--quiet"]);
    runGit(root, ["add", "--all"]);
    runGit(root, ["commit", "--quiet", "--message", "seed"]);
  }
  await buildProjectIndex(root, DISK);
  return root;
}

/**
 * Writes `edits`, then stops an incremental build before it publishes the manifest. TypeScript module rows are
 * committed by then, but native facts are saved only after publication. `options.rows` selects the cache rows to check.
 */
async function stopAfterRows(
  root: string,
  edits: Record<string, string>,
  options: { git: boolean; rows?: readonly string[]; build?: BuildOptions },
): Promise<void> {
  const manifestPath = path.join(cacheDir(root), "manifest.json");
  const manifest = await fsp.readFile(manifestPath);
  const rowFiles = options.rows ?? Object.keys(edits);
  const files = rowFiles.map((file) => normalizePath(path.join(root, file)));
  const build = { ...DISK, ...options.build };
  const native = selectEngine(files, build)?.languages;
  const rows = rowFiles.map((file) => rowSignature(root, file));
  await writeSources(root, edits, !options.git);
  await expect(
    buildProjectIndexIncremental(root, {
      ...build,
      onProgress(event) {
        if (event.message === "Writing index manifest") throw new StoppedBuild("stopped before the manifest");
      },
    }),
  ).rejects.toBeInstanceOf(StoppedBuild);
  expect((await fsp.readFile(manifestPath)).equals(manifest)).toBe(true);
  rowFiles.forEach((file, index) => {
    const after = rowSignature(root, file);
    if (native?.has(files[index]!)) expect(after, file).toBe(rows[index]);
    else expect(after, file).not.toBe(rows[index]);
  });
}

/**
 * A later process holds none of the in-process snapshot caches. Another identity of the snapshot file drops them all,
 * so the next build reads the snapshot and the module rows from disk.
 */
async function reopen(root: string): Promise<void> {
  const snapshot = path.join(cacheDir(root), "project-index-snapshot.json");
  const later = new Date(Date.now() + 60_000);
  await fsp.utimes(snapshot, later, later);
}

type Warm = (root: string, report: BuildReport) => Promise<ProjectIndex>;

const diskUpdate: Warm = (root, report) => buildProjectIndexIncremental(root, { ...DISK, report });
const diskBuild: Warm = (root, report) => buildProjectIndex(root, { ...DISK, report });

/** One warm build, checked against a cold build of the same tree, with the number of files it extracted again. */
async function matchingCold(warm: Warm, root: string): Promise<{ index: ProjectIndex; extracted: number }> {
  const report: BuildReport = { timings: {} };
  const index = await warm(root, report);
  const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
  expect(declarations(index, root)).toEqual(declarations(cold, root));
  expect(bindings(index, root)).toEqual(bindings(cold, root));
  expect(edges(index, root)).toEqual(edges(cold, root));
  return { index, extracted: (report.files?.total ?? 0) - (report.files?.cached ?? 0) };
}

describe("module rows that belong to another generation than the project snapshot", () => {
  describe.each([
    { name: "in the process that stopped", reopened: false },
    { name: "in a later process", reopened: true },
  ])("an update that stopped before its manifest, $name", ({ reopened }) => {
    it.each([
      { name: "without Git", git: false },
      { name: "under Git", git: true },
    ])("does not serve its row once the source returns to the snapshot's bytes ($name)", async ({ git }) => {
      useTypeScriptEngine("module rows");
      const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git });
      await stopAfterRows(root, { "export.ts": MODIFIED }, { git });
      await writeSources(root, { "export.ts": ORIGINAL }, !git);
      if (reopened) await reopen(root);

      for (const warm of [diskUpdate, diskBuild]) {
        const { index, extracted } = await matchingCold(warm, root);
        expect(declarations(index, root)["export.ts"]).toEqual(["original"]);
        // A later process finds that the row is not the snapshot's, so only that file extracts again.
        if (reopened && warm === diskUpdate) expect(extracted).toBe(1);
      }
    });

    it("picks up an edit that outlives the stopped update", async () => {
      useTypeScriptEngine("module rows");
      const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git: false });
      await stopAfterRows(root, { "export.ts": MODIFIED }, { git: false });
      if (reopened) await reopen(root);

      const { index, extracted } = await matchingCold(diskUpdate, root);
      expect(declarations(index, root)["export.ts"]).toEqual(["modified"]);
      expect(extracted).toBe(1);
    });

    it("serves the rows of the files it did not edit and rejects only the newer ones", async () => {
      useTypeScriptEngine("module rows");
      const files = Object.fromEntries(
        ["a", "b", "c", "d"].map((name) => [`${name}.ts`, `export const ${name}0 = 1;\n`]),
      );
      const root = await seededProject(files, { git: false });
      await stopAfterRows(root, { "a.ts": "export const a1 = 2;\n", "c.ts": "export const c1 = 2;\n" }, { git: false });
      await writeSources(root, { "a.ts": files["a.ts"]! }, true);
      if (reopened) await reopen(root);

      const { index, extracted } = await matchingCold(diskUpdate, root);
      expect(declarations(index, root)).toEqual({
        "a.ts": ["a0"],
        "b.ts": ["b0"],
        "c.ts": ["c1"],
        "d.ts": ["d0"],
      });
      // `a.ts` returned to the snapshot's bytes and `c.ts` kept its edit; `b.ts` and `d.ts` read their rows.
      if (reopened) expect(extracted).toBe(2);
    });

    it("does not list a file that the stopped update added and the user then deleted", async () => {
      useTypeScriptEngine("module rows");
      const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git: false });
      await stopAfterRows(root, { "added.ts": "export const added = 3;\n" }, { git: false });
      expect(rowSignature(root, "added.ts")).toBeDefined();
      await fsp.rm(path.join(root, "added.ts"));
      if (reopened) await reopen(root);

      const { index } = await matchingCold(diskUpdate, root);
      expect(Object.keys(declarations(index, root)).sort()).toEqual(["export.ts", "other.ts"]);
    });

    it("does not serve rows that a stopped update wrote under other graph options", async () => {
      const root = await seededProject({ "a.php": PHP("original"), "b.php": PHP("other") }, { git: false });
      // Other graph options extract every module again, and each row is written under the key of those options.
      const build = { graph: { resolutionHints: ["lib"] } };
      await stopAfterRows(root, {}, { git: false, rows: ["a.php", "b.php"], build });
      if (reopened) await reopen(root);

      const { extracted } = await matchingCold(diskUpdate, root);
      if (reopened) expect(extracted).toBe(2);
    });

    it("does not serve a row that a stopped update extracted under a manifest the user then restored", async () => {
      const composer = (directory: string): string =>
        `${JSON.stringify({ autoload: { "psr-4": { "Lib\\": directory } } })}\n`;
      const gadget = (value: number): string =>
        `<?php\nnamespace Lib;\nclass Gadget { public static function ping(): int { return ${value}; } }\n`;
      const root = await seededProject(
        {
          "lib/composer.json": composer("old/"),
          "lib/view.php": "<?php\nuse Lib\\Gadget;\nfunction make() { return new Gadget(); }\n",
          "lib/old/Gadget.php": gadget(1),
          "lib/new/Gadget.php": gadget(2),
        },
        { git: false },
      );
      // The stopped update extracts the three files the manifest governs again under the other mapping. Their sources
      // are unchanged, so only the manifest records which mapping their rows belong to.
      const governed = ["lib/view.php", "lib/old/Gadget.php", "lib/new/Gadget.php"];
      await stopAfterRows(root, { "lib/composer.json": composer("new/") }, { git: false, rows: governed });
      await writeSources(root, { "lib/composer.json": composer("old/") }, true);
      if (reopened) await reopen(root);

      const { extracted } = await matchingCold(diskUpdate, root);
      if (reopened) expect(extracted).toBe(governed.length);
    });
  });

  it("does not serve the row of a build over a list of files once the source returns to the snapshot's bytes", async () => {
    const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git: false });
    const before = rowSignature(root, "export.ts");
    await writeSources(root, { "export.ts": MODIFIED }, true);
    await buildProjectIndexFromFiles(root, [path.join(root, "export.ts")], DISK);
    expect(rowSignature(root, "export.ts")).not.toBe(before);
    await writeSources(root, { "export.ts": ORIGINAL }, true);
    await reopen(root);

    const { index, extracted } = await matchingCold(diskUpdate, root);
    expect(declarations(index, root)["export.ts"]).toEqual(["original"]);
    expect(extracted).toBe(1);
  });

  it("does not serve a memory row of another signature once the source returns to its bytes", async () => {
    const root = await roots.create("cg-row-generation-memory-");
    await writeSources(root, { "export.ts": ORIGINAL, "other.ts": OTHER }, true);
    await buildProjectIndex(root, MEMORY);
    await writeSources(root, { "export.ts": MODIFIED }, true);
    await buildProjectIndexIncremental(root, MEMORY);
    await writeSources(root, { "export.ts": ORIGINAL }, true);

    const { index } = await matchingCold(
      (dir, report) => buildProjectIndexIncremental(dir, { ...MEMORY, report }),
      root,
    );
    expect(declarations(index, root)["export.ts"]).toEqual(["original"]);
  });
});

describe("recovery of published answers", () => {
  async function recover(root: string, sites: ProbeSites): Promise<ProbedAnswers> {
    const manifest = await loadManifest(root, DISK);
    if (!manifest) throw new Error("Expected the last complete manifest");
    const applied = new Set(
      Object.values(manifest.files).flatMap((entry) => entry.edges.map((edge) => edgeKey(toRelativeEdge(root, edge)))),
    );
    const delta = await buildGraphDelta(root, DISK);
    expect(delta.requiresFullGraph).toBeUndefined();
    for (const edge of delta.removed) expect(applied.delete(edgeKey(edge))).toBe(true);
    for (const edge of delta.added) {
      const key = edgeKey(edge);
      expect(applied.has(key)).toBe(false);
      applied.add(key);
    }
    const cold = await coldSnapshot(root);
    expect([...applied].sort()).toEqual(cold.fileGraph.edges.map((edge) => edgeKey(toRelativeEdge(root, edge))).sort());
    const expected = await probeAnswers(root, cold, sites);
    for (const opening of [1, 2]) {
      const warm = await buildProjectIndexIncremental(root, DISK);
      expect(bindings(warm, root), `bindings on open ${opening}`).toEqual(bindings(cold.index, root));
      expect(await probeAnswers(root, await snapshotOf(root, warm), sites), `answers on open ${opening}`).toEqual(
        expected,
      );
      await reopen(root);
    }
    return expected;
  }

  const declare = (n: number): string => `export function area() { return ${n}; }\n`;
  const call = (specifier: string): string =>
    `import { area as circleArea } from "${specifier}";\nexport function calculate() { return circleArea(); }\n`;

  it.each([false, true])("does not use the stopped update's same-content importer (reopen: %s)", async (reopened) => {
    useTypeScriptEngine("module rows");
    const root = await seededProject(
      { "use.ts": call("./lib"), "lib/index.ts": declare(1), "decoy.ts": declare(2), "witness.ts": call("./decoy") },
      { git: false },
    );
    await buildProjectIndexIncremental(root, DISK);
    await stopAfterRows(root, { "lib.ts": declare(3), "witness.ts": call("./lib") }, { git: false });
    await fsp.rm(path.join(root, "lib.ts"));
    if (reopened) await reopen(root);
    await recover(root, {
      uses: ["use.ts", "witness.ts"].map((file) => ({ file, line: 2, token: "circleArea" })),
      declarations: ["lib/index.ts", "decoy.ts"].map((file) => ({ file, line: 1, token: "area" })),
      rename: true,
      detail: true,
    });
  });

  it.each([
    { reader: "same process", reopened: false },
    { reader: "reopened", reopened: true },
  ])("keeps the previous publication when an update row write fails ($reader)", async ({ reopened }) => {
    useTypeScriptEngine("module rows");
    const root = await seededProject(
      { "use.ts": call("./lib"), "lib/index.ts": declare(1), "decoy.ts": declare(2), "witness.ts": call("./decoy") },
      { git: false },
    );
    await buildProjectIndexIncremental(root, DISK);
    const manifestPath = path.join(cacheDir(root), "manifest.json");
    const snapshotPath = path.join(cacheDir(root), "project-index-snapshot.json");
    const [manifest, snapshot] = await Promise.all([fsp.readFile(manifestPath), fsp.readFile(snapshotPath)]);

    await writeSources(root, { "lib.ts": declare(3) }, true);
    const failed = await withLockedModuleRows(root, () =>
      buildProjectIndexIncremental(root, { ...DISK, logLevel: "warn" }),
    );
    expect(edges(failed, root)).toEqual(["use.ts -> lib.ts", "witness.ts -> decoy.ts"]);
    expect(rowSignature(root, "lib.ts")).toBeUndefined();
    expect((await fsp.readFile(manifestPath)).equals(manifest), "published manifest").toBe(true);
    expect((await fsp.readFile(snapshotPath)).equals(snapshot), "published snapshot").toBe(true);

    if (reopened) await reopen(root);
    const report: BuildReport = { timings: {} };
    const warm = await snapshotOf(root, await diskUpdate(root, report));
    const cold = await coldSnapshot(root);
    const sites: ProbeSites = {
      uses: ["use.ts", "witness.ts"].map((file) => ({ file, line: 2, token: "circleArea" })),
      declarations: ["lib.ts", "lib/index.ts", "decoy.ts"].map((file) => ({ file, line: 1, token: "area" })),
      rename: true,
      detail: true,
    };
    const expected = await probeAnswers(root, cold, sites);
    expect(expected.gotos).toEqual([expect.stringMatching(/^lib\.ts:1:/), expect.stringMatching(/^decoy\.ts:1:/)]);
    expect(report.files?.parsed).toBeGreaterThanOrEqual(2);
    expect(edges(warm.index, root)).toEqual(edges(cold.index, root));
    expect(warm.symbolGraph.nodes).toEqual(cold.symbolGraph.nodes);
    expect(warm.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
    expect(await probeAnswers(root, warm, sites)).toEqual(expected);
  });

  it("keeps the previous publication when a full build row write fails", async () => {
    useTypeScriptEngine("module rows");
    const root = await seededProject({ "decoy.ts": declare(1) }, { git: false });
    const manifestPath = path.join(cacheDir(root), "manifest.json");
    const snapshotPath = path.join(cacheDir(root), "project-index-snapshot.json");
    const [manifest, snapshot] = await Promise.all([fsp.readFile(manifestPath), fsp.readFile(snapshotPath)]);

    await writeSources(root, { "witness.ts": call("./decoy") }, true);
    const failed = await withLockedModuleRows(root, () => buildProjectIndex(root, { ...DISK, logLevel: "warn" }));
    expect(edges(failed, root)).toEqual(["witness.ts -> decoy.ts"]);
    expect(rowSignature(root, "witness.ts")).toBeUndefined();
    expect((await fsp.readFile(manifestPath)).equals(manifest), "published manifest").toBe(true);
    expect((await fsp.readFile(snapshotPath)).equals(snapshot), "published snapshot").toBe(true);
  });

  it.each<{
    manifest: string;
    before: string;
    after: string;
    files: Record<string, string>;
    editedEdge: string;
    restoredEdge: string;
  }>([
    {
      manifest: "go.mod",
      before: "module example.com/m\n\ngo 1.21\n",
      after: "module example.com/x\n\ngo 1.21\n",
      files: {
        "a/a.go": "package a\n\nfunc F() int { return 1 }\n",
        "main.go": 'package main\n\nimport "example.com/m/a"\n\nfunc main() { a.F() }\n',
      },
      editedEdge: "main.go -> external:example.com/m/a",
      restoredEdge: "main.go -> a/a.go",
    },
    {
      manifest: "composer.json",
      before: '{ "autoload": { "psr-4": { "App\\\\": "src/" } } }\n',
      after: '{ "autoload": { "psr-4": { "App\\\\": "lib/" } } }\n',
      files: {
        "src/Gadget.php": "<?php\nnamespace App;\n\nclass Gadget {}\n",
        "lib/Gadget.php": "<?php\nnamespace App;\n\nclass Gadget {}\n",
        "use.php": "<?php\nuse App\\Gadget;\n\n$g = new Gadget();\n",
      },
      editedEdge: "use.php -> lib/Gadget.php",
      restoredEdge: "use.php -> src/Gadget.php",
    },
  ])("does not keep unpublished file edges after reverting $manifest", async (fixture) => {
    if (fixture.manifest === "go.mod") useTypeScriptEngine("module rows");
    const { manifest, before, after, files, editedEdge, restoredEdge } = fixture;
    const root = await seededProject({ ...files, [manifest]: before }, { git: false });
    await writeSources(root, { [manifest]: after }, false);
    const failed = await withLockedModuleRows(root, () =>
      buildProjectIndexIncremental(root, { ...DISK, logLevel: "warn" }),
    );
    expect(edges(failed, root)).toContain(editedEdge);

    await writeSources(root, { [manifest]: before }, true);
    await reopen(root);
    const { index } = await matchingCold(diskBuild, root);
    expect(edges(index, root)).toContain(restoredEdge);
  });

  it("keeps the published snapshot and requires a reload when the manifest write fails", async () => {
    const root = await seededProject({ "use.ts": call("./lib"), "lib/index.ts": declare(1) }, { git: false });
    const manifestPath = path.join(cacheDir(root), "manifest.json");
    const snapshotPath = path.join(cacheDir(root), "project-index-snapshot.json");
    const [manifest, snapshot] = await Promise.all([fsp.readFile(manifestPath), fsp.readFile(snapshotPath)]);
    await writeSources(root, { "lib.ts": declare(2) }, true);
    const rename = fsp.rename;
    const replacement = vi.spyOn(fsp, "rename").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(manifestPath)) {
        return Promise.reject(new Error("Manifest replacement failed"));
      }
      return rename(from, to);
    });
    try {
      expect(await buildGraphDelta(root, DISK)).toMatchObject({ requiresFullGraph: true, added: [], removed: [] });
    } finally {
      replacement.mockRestore();
    }
    expect((await fsp.readFile(manifestPath)).equals(manifest)).toBe(true);
    expect((await fsp.readFile(snapshotPath)).equals(snapshot)).toBe(true);
    await fsp.rm(path.join(root, "lib.ts"));
    await reopen(root);
    await recover(root, {
      uses: [{ file: "use.ts", line: 2, token: "circleArea" }],
      declarations: [{ file: "lib/index.ts", line: 1, token: "area" }],
      rename: true,
      detail: true,
    });
  });

  it("recovers an importer of an ignored Python module after a stopped update", async () => {
    useTypeScriptEngine("a Python module that Git ignores");
    const user = "from pkg import hidden\nfrom pkg import other\nhidden.run()\nother.run()\n";
    const other = "def run():\n    return 1\n";
    const root = await seededProject(
      {
        ".gitignore": "pkg/hidden.py\n",
        "pkg/__init__.py": "",
        "pkg/hidden.py": "def run():\n    return 9\n",
        "pkg/other.py": other,
        "decoy.py": "def run():\n    return 3\n",
        "user.py": user,
      },
      { git: false },
    );
    const initial = bindings(await buildProjectIndexIncremental(root, DISK), root);
    expect(initial["user.py"]).toContainEqual(expect.stringMatching(/ -> pkg\/hidden\.py$/));
    expect(initial).not.toHaveProperty(["pkg/hidden.py"]);

    await stopAfterRows(
      root,
      { "pkg/other.py": "def run():\n    return 2\n", "user.py": user.replace("other.run()", "other.run( )") },
      { git: false },
    );
    await writeSources(root, { "pkg/other.py": other, "user.py": user }, true);
    await fsp.rm(path.join(root, "pkg/hidden.py"));
    await reopen(root);
    const answers = await recover(root, {
      uses: [3, 4].map((line) => ({ file: "user.py", line, token: "run" })),
      declarations: ["pkg/other.py", "decoy.py"].map((file) => ({ file, line: 1, token: "run" })),
      newName: "start",
      rename: true,
      detail: true,
    });
    expect(answers.gotos).toEqual(["not_found", expect.stringMatching(/^pkg\/other\.py:1:/)]);
    expect(answers.references[0]).toMatchObject({ sites: expect.arrayContaining(["user.py:4:7"]) });
    expect(answers.references[1]).toEqual({
      coverage: "partial",
      sites: ["decoy.py:1:5"],
      unaccountedOccurrence: "user.py:3:8",
    });
  });

  it("recovers a Go module import after a stopped update and go.mod revert", async () => {
    useTypeScriptEngine("module rows");
    const goMod = "module example.com/m\n\ngo 1.21\n";
    const root = await seededProject(
      {
        "go.mod": goMod,
        "main.go": 'package main\n\nimport "example.com/m/a"\n\nfunc main() { a.F() }\n',
        "a/a.go": "package a\n\nfunc F() int { return 1 }\n",
        "decoy/a.go": "package a\n\nfunc F() int { return 2 }\n",
      },
      { git: false },
    );
    await stopAfterRows(root, { "go.mod": "module example.com/other\n\ngo 1.21\n" }, { git: false, rows: ["main.go"] });
    await writeSources(root, { "go.mod": goMod }, true);
    await reopen(root);
    const answers = await recover(root, {
      uses: [{ file: "main.go", line: 5, token: "F" }],
      declarations: ["a/a.go", "decoy/a.go"].map((file) => ({ file, line: 3, token: "F" })),
      newName: "ReadValue",
      rename: true,
      detail: true,
    });
    expect(answers.gotos).toEqual([expect.stringMatching(/^a\/a\.go:3:/)]);
    expect(answers.references[0]).toMatchObject({ sites: expect.arrayContaining(["main.go:5:17"]) });
    expect(answers.references[1]).toEqual({ coverage: "complete", sites: ["decoy/a.go:3:6"] });
  });

  const DECLARERS = [
    {
      ext: "cs",
      declare: (name: string, scope: string) => `namespace ${scope};\npublic class ${name} {}\n`,
      use: "using Pick = N.Point;\nclass Use { Pick Make() => new Pick(); }\n",
      line: 2,
      token: "Pick",
    },
    {
      ext: "java",
      declare: (name: string, scope: string) => `package ${scope};\npublic class ${name} {}\n`,
      use: "package app;\nimport n.Point;\nclass Use { Point make() { return new Point(); } }\n",
      line: 3,
      token: "Point",
    },
    {
      ext: "kt",
      declare: (name: string, scope: string) => `package ${scope}\nclass ${name}\n`,
      use: "package app\nimport n.Point\nfun use() = Point()\n",
      line: 3,
      token: "Point",
    },
  ];
  it.each(DECLARERS.flatMap((fixture) => [false, true].map((scoped) => ({ ...fixture, scoped }))))(
    "recovers deleted declaration history in .$ext (scoped overwrite: $scoped)",
    async ({ ext, declare, use, line, token, scoped }) => {
      const from = `app/Use.${ext}`;
      const first = `a/First.${ext}`;
      const renamed = `b/Second.${ext}`;
      const decoy = `other/Decoy.${ext}`;
      const namespace = ext === "cs" ? "N" : "n";
      const root = await seededProject(
        {
          [from]: use,
          [first]: declare("Point", namespace),
          [renamed]: declare("Point", namespace),
          [decoy]: declare("Point", "other"),
        },
        { git: false },
      );
      if (scoped) {
        await writeSources(root, { [renamed]: declare("Wrong", namespace) }, true);
        await buildProjectIndexFromFiles(root, [path.join(root, renamed)], DISK);
      } else {
        await stopAfterRows(root, { [renamed]: declare("Wrong", namespace) }, { git: false });
      }
      await fsp.rm(path.join(root, renamed));
      await reopen(root);
      await recover(root, {
        uses: [{ file: from, line, token }],
        declarations: [first, decoy].map((file) => ({ file, line: 2, token: "Point" })),
        newName: "NewPoint",
        rename: true,
        detail: true,
      });
    },
  );
});

/**
 * The language extensions, graph options, resolver environment, signature kinds, and scope manifests that a module row's
 * key records. `scoped` names a file whose key must record the manifests that govern it, so the case exercises them.
 */
const KEY_INPUTS: ReadonlyArray<{
  name: string;
  files: Record<string, string>;
  options: BuildOptions;
  scoped?: string;
}> = [
  { name: "no option", files: { "a.ts": ORIGINAL, "b.ts": OTHER }, options: {} },
  { name: "strict signatures", files: { "a.ts": ORIGINAL, "b.ts": OTHER }, options: { cacheStrict: true } },
  { name: "stat-only signatures", files: { "a.ts": ORIGINAL, "b.ts": OTHER }, options: { cacheStrict: false } },
  {
    name: "language extensions",
    files: { "a.tpl": ORIGINAL, "b.ts": OTHER },
    options: { languageExtensions: { ".tpl": "ts" } },
  },
  {
    name: "resolution hints",
    files: { "a.ts": ORIGINAL, "b.ts": OTHER },
    options: { graph: { resolutionHints: ["lib"] } },
  },
  {
    name: "node module resolution",
    files: { "package.json": '{"name":"app"}\n', "a.ts": ORIGINAL, "b.ts": OTHER },
    options: { graph: { resolveNodeModules: true } },
  },
  {
    name: "a TypeScript path alias",
    files: {
      "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/lib/*"]}}}\n',
      "src/lib/math.ts": "export function sub(a: number, b: number): number {\n  return a - b;\n}\n",
      "src/alias.ts": 'import { sub } from "@lib/math";\nexport const diff = sub(3, 1);\n',
    },
    options: {},
  },
  {
    name: "PHP composer manifests",
    files: {
      "composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}\n',
      "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
      "public/index.php": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
      "lib/composer.json": '{"autoload":{"psr-4":{"Lib\\\\":"classes/"}}}\n',
      "lib/classes/Util.php": "<?php\nnamespace Lib;\nclass Util {}\n",
      "lib/main.php": "<?php\nuse Lib\\Util;\n$u = new Util();\n",
    },
    options: {},
    scoped: "lib/main.php",
  },
  {
    name: "a PHP file with a custom extension",
    files: {
      "composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}\n',
      "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
      "public/index.tpl": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
    },
    options: { languageExtensions: { ".tpl": "php" } },
    scoped: "public/index.tpl",
  },
  {
    name: "Go modules",
    files: {
      "go.mod": "module example.com/app\n\ngo 1.21\n",
      "main.go": 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Run() }\n',
      "util/a.go": "package util\n\nfunc Run() {}\n",
      "tools/go.mod": "module example.com/tools\n\ngo 1.21\n",
      "tools/t.go": 'package tools\n\nimport "example.com/tools/inner"\n\nfunc T() { inner.I() }\n',
      "tools/inner/i.go": "package inner\n\nfunc I() {}\n",
    },
    options: {},
    scoped: "tools/t.go",
  },
];

describe("module rows written under the key inputs of a build", () => {
  // An update that finds nothing to extract serves the snapshot without writing one. It does so only while every module
  // row has the key the snapshot's recorded signatures give it, so a key computed differently shows as a snapshot write.
  describe.each([
    { name: "without Git", git: false },
    { name: "under Git", git: true },
  ])("$name", ({ git }) => {
    it.each(KEY_INPUTS)("serves the unchanged snapshot with $name", async ({ name, files, options, scoped }) => {
      if (name === "Go modules") useTypeScriptEngine("module rows");
      const root = await roots.create("cg-row-generation-keys-");
      await writeSources(root, files, !git);
      if (git) {
        runGit(root, ["init", "--quiet"]);
        runGit(root, ["add", "--all"]);
        runGit(root, ["commit", "--quiet", "--message", "seed"]);
      }
      await buildProjectIndex(root, { ...DISK, ...options });
      if (scoped) expect(rowSignature(root, scoped), scoped).toContain("|scope:");
      await reopen(root);

      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexIncremental(root, { ...DISK, ...options, report });
      const cold = await buildProjectIndex(root, { ...SETTINGS, ...options, cache: "off" });
      expect(report.timings?.steps?.map((step) => step.name)).not.toContain("snapshot-write");
      expect(report.files?.cached).toBe(report.files?.total);
      expect(declarations(index, root)).toEqual(declarations(cold, root));
      expect(bindings(index, root)).toEqual(bindings(cold, root));
    });
  });
});

describe("a file list that spells one directory two ways", () => {
  const GADGET = "<?php\nnamespace Lib;\nclass Gadget {}\n";
  const SPELLING_FILES = {
    "Nested/composer.json": '{"autoload":{"psr-4":{"Lib\\\\":"old/"}}}\n',
    "Nested/old/Gadget.php": GADGET,
    "Nested/new/Gadget.php": GADGET,
    "Nested/read.php": "<?php\nuse Lib\\Gadget;\nfunction make() { return new Gadget(); }\n",
    "outside.php": "<?php\nfunction outside() { return 1; }\n",
  };

  async function spellingProject(): Promise<string> {
    const root = await roots.create("cg-row-generation-spelling-");
    await writeSources(root, SPELLING_FILES, true);
    return root;
  }

  /** A file system that tells the two spellings apart holds a directory the list does not name. */
  async function namesOneDirectory(root: string): Promise<boolean> {
    return await fsp.access(path.join(root, "NESTED")).then(
      () => true,
      () => false,
    );
  }

  /**
   * Builds the list of the project's files, spelled as `listed` says where it differs, edits one file, and reopens the
   * unchanged project twice. A reopen that reads every row it needs parses no file and writes neither the manifest nor
   * the snapshot: it serves the snapshot.
   */
  async function reopenUnchanged(root: string, listed: Record<string, string>): Promise<void> {
    const files = Object.keys(SPELLING_FILES).map((file) => normalizePath(path.join(root, listed[file] ?? file)));
    const build = async (): Promise<BuildReport> => {
      const report: BuildReport = { timings: {} };
      const discoveryContext = createProjectDiscoveryContext(root);
      const listing = await discoverIndexSources(root, DISK, discoveryContext);
      await buildDiscoveredProjectIndex(
        root,
        { ...DISK, discoveryContext, report },
        { sourceListing: { ...listing, files } },
      );
      return report;
    };
    await build();
    // This update settles how the list spells its files, and can extract the files the manifest governs again.
    await build();
    await writeSources(root, { "outside.php": "<?php\nfunction outside() { return 20; }\n" }, true);
    expect((await build()).files?.parsed).toBe(1);
    for (let round = 1; round <= 2; round += 1) {
      await reopen(root);
      const report = await build();
      const steps = report.timings?.steps?.map((step) => step.name) ?? [];
      expect(report.files?.parsed ?? 0, `reopen ${round} parses nothing`).toBe(0);
      expect(steps, `reopen ${round} writes no manifest`).not.toContain("manifest-write");
      expect(steps, `reopen ${round} writes no snapshot`).not.toContain("snapshot-write");
    }
  }

  it("reopens an unchanged project without parsing or writing, as with one spelling", async () => {
    await reopenUnchanged(await spellingProject(), {});
  });

  // An update finds a file's manifests by probing the paths its list spells, while a full build matches directories by
  // file identity. The snapshot checks the rows an update wrote, so it must find the manifests as the update does.
  it("reopens an unchanged project without parsing or writing when the manifest's directory is spelled another way", async ({
    skip,
  }) => {
    const root = await spellingProject();
    if (!(await namesOneDirectory(root))) skip();
    await reopenUnchanged(root, { "Nested/composer.json": "NESTED/composer.json" });
  });

  // The manifest is found for a file its list spells beside it and for none that it spells another way, whichever of
  // them is signed first: the update signs the files it extracts as they finish, and the snapshot signs them in order.
  it("reopens an unchanged project without parsing or writing when a governed file's directory is spelled another way", async ({
    skip,
  }) => {
    const root = await spellingProject();
    if (!(await namesOneDirectory(root))) skip();
    await reopenUnchanged(root, { "Nested/old/Gadget.php": "NESTED/old/Gadget.php" });
  });
});

describe("an update that finds nothing changed", () => {
  // Composer manifests, so the key of a PHP file's row records the manifests that govern it, beside files no manifest
  // governs.
  const PROJECT: Record<string, string> = {
    "composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}\n',
    "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
    "public/index.php": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
    ...Object.fromEntries(
      Array.from({ length: 24 }, (_, index) => [`lib/m${index}.ts`, `export const m${index} = ${index};\n`]),
    ),
  };

  /** A disk update checked against a cold build: whether it wrote a snapshot, and how many module keys it computed. */
  async function observedUpdate(root: string): Promise<{ extracted: number; written: boolean; keys: number }> {
    let written = false;
    let keys = 0;
    const { extracted } = await matchingCold(async (dir, report) => {
      const computed = vi.spyOn(moduleSignatureModule, "moduleSignatureFor");
      try {
        return await diskUpdate(dir, report);
      } finally {
        keys = computed.mock.calls.length;
        written = !!report.timings?.steps?.some((step) => step.name === "snapshot-write");
        computed.mockRestore();
      }
    }, root);
    return { extracted, written, keys };
  }

  // The snapshot records the key of each file's row when it is written, so the load that serves it compares each row
  // with the key recorded for its file. It computes no key, so its work does not grow with the files the project lists.
  it.each([
    { name: "without Git", git: false },
    { name: "under Git", git: true },
  ])("computes no module row key when it serves the snapshot ($name)", async ({ git }) => {
    const root = await seededProject(PROJECT, { git });
    await reopen(root);
    expect(await observedUpdate(root)).toEqual({ extracted: 0, written: false, keys: 0 });
  });

  // A snapshot that recorded no row keys, as one written before they were recorded, cannot say which rows are its own.
  // An update reads each row by the key of its file's current signature instead, as a build does, and writes a snapshot
  // that records the keys, which the next update serves.
  it("trusts no row of a snapshot that recorded no row keys, and records them on its next write", async () => {
    useTypeScriptEngine("module rows");
    const root = await seededProject(PROJECT, { git: false });
    const snapshotFile = path.join(cacheDir(root), "project-index-snapshot.json");
    const snapshot = JSON.parse(brotliDecompressSync(await fsp.readFile(snapshotFile)).toString("utf8")) as {
      rowKeyEnvironment?: string;
      fileSignatures: Record<string, { rowKey?: string }>;
    };
    delete snapshot.rowKeyEnvironment;
    for (const signature of Object.values(snapshot.fileSignatures)) delete signature.rowKey;
    await fsp.writeFile(snapshotFile, brotliCompressSync(JSON.stringify(snapshot)));
    await reopen(root);

    // The rows are current, so no file extracts again, but the update keys each row to read it and writes a snapshot.
    expect(await observedUpdate(root)).toEqual(expect.objectContaining({ extracted: 0, written: true }));
    await reopen(root);
    expect(await observedUpdate(root)).toEqual({ extracted: 0, written: false, keys: 0 });
  });

  // A row's key records the key options it was written under, so the keys a snapshot recorded under other options prove
  // no row: a load under them serves only the modules the snapshot embeds, here none.
  it("serves rows only under the key options the snapshot recorded their keys with", async () => {
    useTypeScriptEngine("module rows");
    const root = await seededProject({ "a.ts": ORIGINAL, "b.ts": OTHER }, { git: false });
    await reopen(root);
    const signatures = new Map<string, SnapshotComparableSignature>();
    for (const name of ["a.ts", "b.ts"]) {
      const file = normalizePath(path.join(root, name));
      signatures.set(file, await fileSignature(file, undefined, undefined, { forceContentHash: true }));
    }
    const manifest = await loadManifest(root, DISK);
    if (!manifest) throw new Error("Missing manifest for the snapshot");
    // A direct load leaves the module cache database open, as a build would until its end.
    const served = async (resolverEnvironmentFingerprint: string | undefined): Promise<string[]> => {
      try {
        const modules = await tryLoadProjectSnapshotModules(
          root,
          DISK,
          manifest,
          signatures,
          undefined,
          resolverEnvironmentFingerprint,
        );
        return Array.from(modules?.modules.values() ?? [], (mod) =>
          normalizePath(path.relative(root, mod.file)),
        ).sort();
      } finally {
        closeDiskCacheDatabase(root, DISK);
      }
    };
    expect(await served(undefined)).toEqual(["a.ts", "b.ts"]);
    expect(await served("another resolver environment")).toEqual([]);
  });
});

describe("an update that follows a changing update, in a later process", () => {
  const NODE_MODULES: BuildOptions = { graph: { resolveNodeModules: true } };

  function stepsOf(report: BuildReport): string[] {
    return report.timings?.steps?.map((step) => step.name) ?? [];
  }

  // The snapshot an update writes records its rows' keys under the build's resolver environment. One written without
  // it proves no row to a later load, so each later update would write the snapshot and the manifest again.
  it("serves the snapshot an incremental update wrote with node module resolution", async () => {
    const root = await roots.create("cg-row-generation-resolver-");
    await writeSources(root, { "a.php": PHP("original"), "b.php": PHP("other") }, true);
    await buildProjectIndex(root, { ...DISK, ...NODE_MODULES });
    await writeFiles(root, { "a.php": PHP("modified") });

    const edit: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, { ...DISK, ...NODE_MODULES, report: edit });
    expect(edit.files?.parsed).toBe(1);
    expect(stepsOf(edit)).toContain("snapshot-write");

    for (const attempt of [1, 2]) {
      await reopen(root);
      const report: BuildReport = { timings: {} };
      const index = await buildProjectIndexIncremental(root, { ...DISK, ...NODE_MODULES, report });
      const cold = await buildProjectIndex(root, { ...SETTINGS, ...NODE_MODULES, cache: "off" });
      expect(stepsOf(report), `no-change update ${attempt}`).not.toContain("snapshot-write");
      expect(stepsOf(report), `no-change update ${attempt}`).not.toContain("manifest-write");
      expect(report.files?.parsed ?? 0, `no-change update ${attempt}`).toBe(0);
      expect(report.files?.cached).toBe(report.files?.total);
      expect(declarations(index, root)).toEqual(declarations(cold, root));
      expect(declarations(index, root)["a.php"]).toEqual(["modified"]);
    }
  });

  // Files that govern the resolution of others, and consumers whose answers each change moves.
  const PROJECT: Record<string, string> = {
    "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/lib/*"]}}}\n',
    "src/lib/math.ts": "export function sub(a: number, b: number): number {\n  return a - b;\n}\n",
    "src/lib2/math.ts": "export function sub(a: number, b: number): number {\n  return a + b;\n}\n",
    "src/alias.ts": 'import { sub } from "@lib/math";\nexport const diff = sub(3, 1);\n',
    "composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}\n',
    "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
    "src/alt/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
    "public/index.php": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
    "src/late.ts": 'import { late } from "./later";\nexport const value = late();\n',
    "src/gone.ts": "export function gone(): number {\n  return 1;\n}\n",
    "src/uses-gone.ts": 'import { gone } from "./gone";\nexport const value = gone();\n',
    "src/moved/before.ts": "export function moved(): number {\n  return 1;\n}\n",
    "src/uses-moved.ts": 'import { moved } from "./moved/after";\nexport const value = moved();\n',
  };

  it.each([
    {
      name: "a composer manifest edit",
      change: (root: string) =>
        writeFiles(root, { "composer.json": '{"autoload":{"psr-4":{"App\\\\Models\\\\":"src/alt/Models/"}}}\n' }),
      use: { file: "public/index.php", line: 3, token: "User" },
      definition: "src/alt/Models/User.php:3",
    },
    {
      name: "a tsconfig paths edit",
      change: (root: string) =>
        writeFiles(root, {
          "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/lib2/*"]}}}\n',
        }),
      use: { file: "src/alias.ts", line: 2, token: "sub" },
      definition: "src/lib2/math.ts:1",
    },
    {
      name: "an added file",
      change: (root: string) =>
        writeFiles(root, { "src/later.ts": "export function late(): number {\n  return 1;\n}\n" }),
      use: { file: "src/late.ts", line: 2, token: "late" },
      definition: "src/later.ts:1",
    },
    {
      name: "a deleted file",
      change: (root: string) => fsp.rm(path.join(root, "src", "gone.ts")),
      use: { file: "src/uses-gone.ts", line: 2, token: "gone" },
      definition: undefined,
    },
    {
      name: "a renamed file",
      change: (root: string) => moveFile(root, "src/moved/before.ts", "src/moved/after.ts"),
      use: { file: "src/uses-moved.ts", line: 2, token: "moved" },
      definition: "src/moved/after.ts:1",
    },
  ] satisfies Array<{
    name: string;
    change: (root: string) => Promise<void>;
    use: Site;
    definition: string | undefined;
  }>)("serves the rows and answers as a cold build after $name", async ({ change, use, definition }) => {
    const root = await seededProject(PROJECT, { git: false });
    await change(root);
    const changing = await matchingCold(diskUpdate, root);
    expect(changing.extracted).toBeGreaterThan(0);
    await reopen(root);

    let report: BuildReport = { timings: {} };
    const checked = await warmMatchingCold(
      {
        name: "disk update",
        build: (dir, own) => {
          report = own;
          return diskUpdate(dir, own);
        },
      },
      root,
    );
    expect(report.files?.parsed ?? 0).toBe(0);
    expect(checked.extracted).toBe(0);
    expect(stepsOf(report)).not.toContain("snapshot-write");
    expect(declarations(checked.index, root)).toEqual(declarations(checked.cold, root));
    expect(await definitionLocation(checked, root, use)).toBe(definition);
    const references = await referenceSummary(checked, root, use);
    if (definition) expect(references?.files).toContain(use.file);
  });
});

// A module row is stored under this key, so a change to how it is composed leaves every cache an earlier build wrote
// unread.
describe("the key of a module row", () => {
  const EXECUTION_HASH = "e".repeat(64);
  const CONTENT_SIGNATURE = "3f786850e387550fdab836ed7e6dc881de23001b:1204";

  it.each([
    {
      name: "a custom extension and a resolver environment",
      options: '[[".tpl","php"]]\u0000resolveNodeModules\u0000abc123',
    },
    { name: "a resolver environment too large to fingerprint", options: "[]\u0000resolverEnvironmentTooLarge" },
    {
      name: "a non-ASCII path in the environment",
      options: "[]\u0000C:\\Users\\\u00fc\u00f1\u00ee\\\u4e2d\u6587\ud83d\ude00\\proj",
    },
  ])("keeps the key an earlier build stored for $name", ({ options }) => {
    const earlier = crypto
      .createHash("sha1")
      .update(`${CONTENT_SIGNATURE}:${EXECUTION_HASH}`)
      .update(options)
      .digest("hex");
    const environment = { options, executionHash: EXECUTION_HASH };
    expect(moduleSignatureFor(CONTENT_SIGNATURE, environment, undefined)).toBe(earlier);
    expect(moduleSignatureFor(CONTENT_SIGNATURE, environment, "manifests")).toBe(`${earlier}|scope:manifests`);
  });

  it("keeps the readable key when no option applies", () => {
    const environment = { options: undefined, executionHash: EXECUTION_HASH };
    expect(moduleSignatureFor(CONTENT_SIGNATURE, environment, undefined)).toBe(
      `${CONTENT_SIGNATURE}:${EXECUTION_HASH}`,
    );
  });
});
