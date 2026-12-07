import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  type BuildReport,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { moduleSignatureFor } from "../src/indexer/build-cache/module-signature.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { bindings, edges, writeFiles } from "./helpers/warm-builds.js";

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
const STAMP = new Date("2025-01-01T00:00:00Z");

function cacheDir(root: string): string {
  return path.join(root, ".codegraph", "cache", "index-v1");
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
 * Writes `edits`, then runs an update (with `options.build`) that stops before it writes its manifest, as a build killed
 * there does. Its module rows are committed by then, so they are newer than the manifest and the snapshot, which stay as
 * they were. `options.rows` names the files whose rows it must have written; they default to the edited files.
 */
async function stopAfterRows(
  root: string,
  edits: Record<string, string>,
  options: { git: boolean; rows?: readonly string[]; build?: BuildOptions },
): Promise<void> {
  const manifestPath = path.join(cacheDir(root), "manifest.json");
  const manifest = await fsp.readFile(manifestPath);
  const rowFiles = options.rows ?? Object.keys(edits);
  const rows = rowFiles.map((file) => rowSignature(root, file));
  await writeSources(root, edits, !options.git);
  await expect(
    buildProjectIndexIncremental(root, {
      ...DISK,
      ...options.build,
      onProgress(event) {
        if (event.message === "Writing index manifest") throw new StoppedBuild("stopped before the manifest");
      },
    }),
  ).rejects.toBeInstanceOf(StoppedBuild);
  expect((await fsp.readFile(manifestPath)).equals(manifest)).toBe(true);
  rowFiles.forEach((file, index) => expect(rowSignature(root, file), file).not.toBe(rows[index]));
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
      const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git: false });
      await stopAfterRows(root, { "export.ts": MODIFIED }, { git: false });
      if (reopened) await reopen(root);

      const { index, extracted } = await matchingCold(diskUpdate, root);
      expect(declarations(index, root)["export.ts"]).toEqual(["modified"]);
      expect(extracted).toBe(1);
    });

    it("serves the rows of the files it did not edit and rejects only the newer ones", async () => {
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
      const root = await seededProject({ "export.ts": ORIGINAL, "other.ts": OTHER }, { git: false });
      await stopAfterRows(root, { "added.ts": "export const added = 3;\n" }, { git: false });
      expect(rowSignature(root, "added.ts")).toBeDefined();
      await fsp.rm(path.join(root, "added.ts"));
      if (reopened) await reopen(root);

      const { index } = await matchingCold(diskUpdate, root);
      expect(Object.keys(declarations(index, root)).sort()).toEqual(["export.ts", "other.ts"]);
    });

    it("does not serve rows that a stopped update wrote under other graph options", async () => {
      const root = await seededProject({ "a.ts": ORIGINAL, "b.ts": OTHER }, { git: false });
      // Other graph options extract every module again, and each row is written under the key of those options.
      const build = { graph: { resolutionHints: ["lib"] } };
      await stopAfterRows(root, {}, { git: false, rows: ["a.ts", "b.ts"], build });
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
    it.each(KEY_INPUTS)("serves the unchanged snapshot with $name", async ({ files, options, scoped }) => {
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
    const files = Object.keys(SPELLING_FILES).map((file) => path.join(root, listed[file] ?? file));
    const build = async (): Promise<BuildReport> => {
      const report: BuildReport = { timings: {} };
      await buildProjectIndexIncremental(root, { ...DISK, files, filesAreProjectScope: true, report });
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
