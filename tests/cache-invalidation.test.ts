import { afterEach, describe, it, expect, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fsp from "node:fs/promises";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import * as zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createAgentSession } from "../src/agent/session.js";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  resolveExport,
  type BuildReport,
} from "../src/index.js";
import type { ModuleIndex, ProjectIndex } from "../src/indexer/types.js";
import * as buildCache from "../src/indexer/build-cache.js";
import { digestIndexInputs } from "../src/indexer/index-inputs.js";
import {
  MANIFEST_VERSION,
  summarizeBuildOptions,
  writeManifest,
  type IndexManifest,
} from "../src/indexer/build-cache.js";
import * as graphBuilder from "../src/graph-builder.js";
import { collectGraph } from "../src/graphs.js";
import {
  getGitBlobHashes,
  listProjectFiles,
  resolveSpecifier,
  loadNearestTsconfigFor,
  loadWorkspaceConfig,
  clearImportResolutionCaches,
  clearResolutionCaches,
} from "../src/util.js";
import * as projectFilesModule from "../src/util/project-files.js";
import * as gitModule from "../src/util/git.js";
import * as incrementalPlan from "../src/indexer/incremental-plan.js";
import * as filePrep from "../src/languages/file-prep.js";
import { getAllLanguages, getLanguageById } from "../src/languages/registry.js";
import type { LanguageDefinition } from "../src/languages/types.js";
import {
  clearImplementationFingerprintCache,
  CORE_ALGORITHM_EPOCH,
  getImplementationFingerprint,
  getImplementationFingerprintForEpoch,
  LANGUAGE_BEHAVIOR_EPOCH,
  languageDefinitionFingerprintCoverage,
} from "../src/indexer/build-cache/options.js";
import * as cacheOptions from "../src/indexer/build-cache/options.js";
import { callableIdentityPolicyFor } from "../src/indexer/callable-identity-policies/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { BloomFilter } from "../src/util/bloom-filter.js";
import { BLOOM_FILTER_IDENTIFIER_SOURCE } from "../src/util/identifiers.js";
import * as resolverEnvironment from "../src/indexer/build-cache/resolver-environment.js";

vi.mock("node:zlib", { spy: true });
import { cacheFolder, RUST_ENGINE, sharedCacheFolder, useTypeScriptEngine } from "./helpers/engine.js";
import { runGit } from "./helpers/git.js";
import { limitJsonStringLength } from "./helpers/string-limit.js";
import { createTempProjectRoot, createTempRootRegistry, mkTmpDir, tryCreateFileSymlink } from "./helpers/filesystem.js";
import { tryLoadFromCache } from "./helpers/module-cache.js";
import type { SnapshotComparableSignature } from "../src/indexer/build-cache/project-snapshot.js";
import {
  DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME,
  DETAILED_SYMBOL_GRAPH_SNAPSHOT_VERSION,
} from "../src/indexer/build-cache/detailed-graph-snapshot.js";
import {
  detailedSidecarPath,
  patchDetailedSidecarHeader,
  readDetailedSidecarHeader,
} from "./helpers/detailed-sidecar.js";
import type { SymbolGraph } from "../src/graphs/symbol-graph.js";
import { coldSnapshot, probeAnswers, snapshotOf, type ProbeSites, type ProbedAnswers } from "./helpers/warm-builds.js";

/** Newest mtime under a file or directory, used to detect a `dist` build older than its sources. */
async function newestMtimeMs(entry: string): Promise<number> {
  const stat = await fsp.stat(entry).catch(() => null);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.mtimeMs;
  const children = await fsp.readdir(entry, { withFileTypes: true });
  const times = await Promise.all(children.map((child) => newestMtimeMs(path.join(entry, child.name))));
  return Math.max(stat.mtimeMs, ...times);
}
function normalize(p: string): string {
  return p.replace(/\\/g, "/");
}
async function renameProjectTree(sourceRoot: string, movedRoot: string): Promise<void> {
  if (process.platform !== "win32") {
    await fsp.rename(sourceRoot, movedRoot);
    return;
  }
  try {
    await fsp.rename(sourceRoot, movedRoot);
    return;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPERM") throw error;
  }
  const cachePath = cacheFolder(sourceRoot);
  const detachedCachePath = `${sourceRoot}-index-v1-detached`;
  await fsp.rename(cachePath, detachedCachePath);
  try {
    await fsp.rename(sourceRoot, movedRoot);
    await fsp.mkdir(path.join(movedRoot, ".codegraph", "cache"), { recursive: true });
    await fsp.rename(detachedCachePath, cacheFolder(movedRoot));
  } catch (error) {
    let detachedCacheExists = true;
    try {
      await fsp.access(detachedCachePath);
    } catch {
      detachedCacheExists = false;
    }
    if (detachedCacheExists) {
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      await fsp.rename(detachedCachePath, cachePath);
    }
    throw error;
  }
}

function diskCacheDbPathFor(root: string): string {
  return path.join(cacheFolder(root), "index-cache.sqlite");
}

function cacheFile(root: string, file: string): string {
  return path.relative(root, file).replace(/\\/g, "/");
}

function readModuleCacheUpdatedAt(root: string, file: string): number | null {
  const dbPath = diskCacheDbPathFor(root);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT updated_at FROM module_cache WHERE file = ?").get(cacheFile(root, file)) as
      | { updated_at: number }
      | undefined;
    return row?.updated_at ?? null;
  } finally {
    db.close();
  }
}

function readModuleCacheSignature(root: string, file: string): string | null {
  const dbPath = diskCacheDbPathFor(root);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT sig FROM module_cache WHERE file = ?").get(cacheFile(root, file)) as
      | { sig: string }
      | undefined;
    return row?.sig ?? null;
  } finally {
    db.close();
  }
}

function moduleForPath(index: ProjectIndex, filePath: string): ModuleIndex | undefined {
  const identity = fileIdentityKey(filePath);
  return Array.from(index.byFile.entries()).find(([file]) => fileIdentityKey(file) === identity)?.[1];
}

/** What consumers answer about `probe` in `index`, equal in a cold build of the same files. */
async function consumersLikeCold(root: string, index: ProjectIndex, probe: ProbeSites): Promise<ProbedAnswers> {
  const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
  expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
  return answers;
}

/** The call of `value` in `consumer`'s `use`, and each declaration of `value` among `declarations`, with a rename preview. */
function valueProbe(consumer: string, declarations: readonly string[]): ProbeSites {
  return {
    uses: [{ file: consumer, line: 2, token: "value" }],
    declarations: declarations.map((file) => ({ file, line: 1, token: "value" })),
    rename: true,
    newName: "renamed",
    detail: true,
  };
}

/**
 * What consumers answer about `valueProbe(consumer, declarations)` once `consumer` binds `bound`, one of the
 * `declarations`, or nothing: its import, call, and rename reach only the bound declaration, and every other
 * declaration, the decoys among them, keeps only its own site. An unbound import is a doubt, not an edit.
 */
function valueAnswers(consumer: string, declarations: readonly string[], bound: string | null): ProbedAnswers {
  const declaration = (file: string) => `${file}:1:17`;
  const sitesOf = (file: string): string[] =>
    file === bound ? [`${consumer}:1:10`, `${consumer}:2:32`, declaration(file)] : [declaration(file)];
  const unaccountedOccurrence = bound === null ? `${consumer}:1:10` : undefined;
  return {
    gotos: [bound === null ? "not_found" : declaration(bound)],
    references: declarations.map((file) => ({
      coverage: unaccountedOccurrence ? "partial" : "complete",
      sites: sitesOf(file),
      ...(unaccountedOccurrence ? { unaccountedOccurrence } : {}),
    })),
    calls: bound === null ? [] : [`${consumer}:use -> ${bound}:value @${consumer}:2:32`],
    renames: declarations.map((file) => ({
      safe: !unaccountedOccurrence,
      sites: sitesOf(file),
      warnings: unaccountedOccurrence ? [`unaccounted_occurrence:${unaccountedOccurrence}`] : [],
    })),
    uses: bound === null ? [] : [`${consumer}:use -> ${bound}:value @`],
  };
}

function manifestPathFor(root: string): string {
  return path.join(cacheFolder(root), "manifest.json");
}

describe("navigation package cache invalidation", () => {
  it("resolves Go sibling symbols using the package name from the rebuilt index", async () => {
    const root = await mkTmpDir("codegraph-go-package-cache-");
    const oldPackageFile = normalize(path.join(root, "old.go"));
    const newPackageFile = normalize(path.join(root, "new.go"));
    const consumerFile = normalize(path.join(root, "consumer.go"));
    try {
      await fsp.writeFile(oldPackageFile, "package old\nfunc Symbol() {}\n", "utf8");
      await fsp.writeFile(newPackageFile, "package new\nfunc Symbol() {}\n", "utf8");
      await fsp.writeFile(consumerFile, "package old\nfunc Use() { Symbol() }\n", "utf8");

      const firstIndex = await buildProjectIndex(root, { cache: "off" });
      const first = resolveExport(firstIndex, consumerFile, "Symbol");
      expect(first?.kind).toBe("resolved");
      if (first?.kind === "resolved") expect(first.def.file).toBe(oldPackageFile);

      await fsp.writeFile(consumerFile, "package new\nfunc Use() { Symbol() }\n", "utf8");
      const rebuiltIndex = await buildProjectIndex(root, { cache: "off" });
      const rebuilt = resolveExport(rebuiltIndex, consumerFile, "Symbol");
      expect(rebuilt?.kind).toBe("resolved");
      if (rebuilt?.kind === "resolved") expect(rebuilt.def.file).toBe(newPackageFile);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it.each(["off", "memory", "disk", "incremental"] as const)(
    "refreshes workspace exports after a same-metadata edit with %s caching",
    async (mode) => {
      if (mode === "memory" || mode === "disk") useTypeScriptEngine("parsed files");
      // One spelling throughout: the index keys files by the root it was given, and Windows CI temp
      // directories are 8.3 aliases of their realpath.
      const root = await fsp.realpath(await mkTmpDir("dg-package-exports-cache-"));
      const packageRoot = path.join(root, "packages", "pkg");
      const packageJson = path.join(packageRoot, "package.json");
      const oldFile = path.join(packageRoot, "src", "old.ts");
      const newFile = path.join(packageRoot, "src", "new.ts");
      const consumer = path.join(root, "consumer.ts");
      const decoyFile = path.join(root, "decoy.ts");
      const cache = mode === "incremental" ? "disk" : mode;
      const build = mode === "incremental" ? buildProjectIndexIncremental : buildProjectIndex;
      await fsp.mkdir(path.dirname(oldFile), { recursive: true });
      await fsp.writeFile(path.join(root, "package.json"), '{"private":true,"workspaces":["packages/*"]}', "utf8");
      await fsp.writeFile(oldFile, "export function value() { return 1; }\n", "utf8");
      await fsp.writeFile(newFile, "export function value() { return 2; }\n", "utf8");
      // A same-named declaration that no package export reaches.
      await fsp.writeFile(decoyFile, "export function value() { return 3; }\n", "utf8");
      const firstExports = '{"name":"pkg","exports":{".":"./src/old.ts"}}';
      const secondExports = '{"name":"pkg","exports":{".":"./src/new.ts"}}';
      expect(secondExports.length).toBe(firstExports.length);
      await fsp.writeFile(packageJson, firstExports, "utf8");
      await fsp.writeFile(
        consumer,
        'import { value } from "pkg";\nexport function use() { return value(); }\n',
        "utf8",
      );
      try {
        const first = await build(root, { cache, threads: 1 });
        expect(moduleForPath(first, consumer)?.imports.map((entry) => entry.resolved)).toEqual([normalize(oldFile)]);
        const declarations = ["packages/pkg/src/old.ts", "packages/pkg/src/new.ts", "decoy.ts"];
        const probe = valueProbe("consumer.ts", declarations);
        expect(await consumersLikeCold(root, first, probe)).toEqual(
          valueAnswers("consumer.ts", declarations, "packages/pkg/src/old.ts"),
        );
        const packageStat = await fsp.stat(packageJson);
        await fsp.writeFile(packageJson, secondExports, "utf8");
        await fsp.utimes(packageJson, packageStat.atime, packageStat.mtime);
        const second = await build(root, { cache, threads: 1 });
        expect(moduleForPath(second, consumer)?.imports.map((entry) => entry.resolved)).toEqual([normalize(newFile)]);
        expect(second.graph.edges.filter((edge) => edge.from === normalize(consumer)).map((edge) => edge.to)).toEqual([
          { type: "file", path: normalize(newFile) },
        ]);
        const newAnswers = valueAnswers("consumer.ts", declarations, "packages/pkg/src/new.ts");
        expect(await consumersLikeCold(root, second, probe)).toEqual(newAnswers);
        // A later process reads the disk cache alone.
        if (mode !== "memory") buildCache.clearMemoryCache();
        const report: BuildReport = { timings: {} };
        const reopened = await build(root, { cache, threads: 1, report });
        if (mode === "incremental") expect(report.files?.parsed).toBe(0);
        else if (cache !== "off") expect(report.cache?.hits).toBe(4);
        expect(await consumersLikeCold(root, reopened, probe)).toEqual(newAnswers);
      } finally {
        buildCache.clearMemoryCache();
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rebuilds cache-off indexes after a same-metadata source mutation", async () => {
    const root = await mkTmpDir("codegraph-cache-off-signature-");
    const sourceFile = path.join(root, "source.ts");
    const firstSource = "export const first = 1;\n";
    const secondSource = "export const nextt = 2;\n";
    try {
      await fsp.writeFile(sourceFile, firstSource, "utf8");
      const firstIndex = await buildProjectIndex(root, { cache: "off" });
      expect(moduleForPath(firstIndex, sourceFile)?.locals.some((local) => local.localName === "first")).toBe(true);

      const originalStat = await fsp.stat(sourceFile);
      await fsp.writeFile(sourceFile, secondSource, "utf8");
      await fsp.utimes(sourceFile, originalStat.atime, originalStat.mtime);
      const changedStat = await fsp.stat(sourceFile);
      expect(changedStat.size).toBe(originalStat.size);
      expect(Math.abs(changedStat.mtimeMs - originalStat.mtimeMs)).toBeLessThan(3);

      const rebuiltIndex = await buildProjectIndex(root, { cache: "off" });
      const rebuiltModule = moduleForPath(rebuiltIndex, sourceFile);
      expect(rebuiltModule?.locals.some((local) => local.localName === "nextt")).toBe(true);
      expect(rebuiltModule?.locals.some((local) => local.localName === "first")).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

function projectSnapshotPathFor(root: string): string {
  return path.join(cacheFolder(root), "project-index-snapshot.json");
}

function embedSqliteModulesInSnapshot(root: string, snapshot: { modules?: Array<Record<string, unknown>> }): void {
  const db = new DatabaseSync(diskCacheDbPathFor(root));
  try {
    const rows = db.prepare("SELECT payload FROM module_cache").all() as Array<{ payload: Uint8Array }>;
    const byFile = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.file === "string") byFile.set(parsed.file, parsed);
    }
    for (const module of snapshot.modules ?? []) {
      if (typeof module.file === "string") byFile.set(module.file, module);
    }
    snapshot.modules = [...byFile.values()];
  } finally {
    db.close();
  }
}

async function readProjectSnapshot(snapshotPath: string): Promise<Record<string, unknown>> {
  const raw = await fsp.readFile(snapshotPath);
  return JSON.parse(brotliDecompressSync(raw).toString("utf8")) as Record<string, unknown>;
}

async function writeProjectSnapshot(snapshotPath: string, snapshot: unknown): Promise<void> {
  await fsp.writeFile(
    snapshotPath,
    brotliCompressSync(JSON.stringify(snapshot), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }),
  );
}

/** Persisted `file::name` targets of the `calls` edges emitted from the named callable. */
function detailedCallTargets(graph: SymbolGraph, fromName: string): string[] {
  const targets: string[] = [];
  for (const edge of graph.edges) {
    if (edge.label !== "calls") continue;
    const from = graph.nodes.get(edge.from);
    if (!from || from.name !== fromName) continue;
    const to = graph.nodes.get(edge.to);
    if (!to) continue;
    targets.push(`${normalize(to.file)}::${to.name}`);
  }
  return targets;
}

async function projectSnapshotTempNames(root: string): Promise<string[]> {
  const cacheDir = path.dirname(projectSnapshotPathFor(root));
  const snapshotName = path.basename(projectSnapshotPathFor(root));
  const prefix = `.${snapshotName}.`;
  const names = await fsp.readdir(cacheDir);
  return names.filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"));
}
async function rewriteProjectSnapshot(root: string, index: ProjectIndex): Promise<void> {
  const manifest = await readManifest(root);
  const entries = new Map(Object.entries(manifest.files));
  const { filesSignature, unlistedPythonBindings } = buildCache.signProjectIndexSnapshot(
    index,
    entries,
    root,
    undefined,
  );
  await buildCache.writeProjectIndexSnapshot(
    root,
    { cache: "disk", threads: 1 },
    index,
    filesSignature,
    unlistedPythonBindings,
    { publicationId: manifest.publicationId!, inputs: digestIndexInputs(root, index.inputs ?? new Map()) },
  );
}

async function readManifest(root: string): Promise<IndexManifest> {
  const manifestPath = path.join(cacheFolder(root), "manifest.json");
  const raw = await fsp.readFile(manifestPath, "utf8");
  const manifest = JSON.parse(raw) as IndexManifest;
  const files: Record<string, (typeof manifest.files)[string]> = {};
  for (const [file, entry] of Object.entries(manifest.files)) {
    const absoluteFile = normalize(path.resolve(root, file));
    const hydratedEdges = entry.edges?.map((edge) => ({
      ...edge,
      from: normalize(path.resolve(root, edge.from)),
      to: edge.to.type === "file" ? { ...edge.to, path: normalize(path.resolve(root, edge.to.path)) } : edge.to,
    }));
    files[absoluteFile] = hydratedEdges ? { ...entry, edges: hydratedEdges } : entry;
    Object.defineProperty(files, file, { value: files[absoluteFile], enumerable: false });
  }
  return { ...manifest, files };
}

function createManifest(root: string): IndexManifest {
  return {
    version: MANIFEST_VERSION,
    projectRoot: normalize(path.resolve(root)),
    updatedAt: Date.now(),
    files: {},
  };
}

describe("Cache invalidation and strict hashing", () => {
  it("preserves a populated disk baseline across a full build with no matching files", async () => {
    const root = await createTempProjectRoot("dg-empty-full-build-", [
      { path: "main.ts", contents: "import './util';\n" },
      { path: "util.ts", contents: "export const util = 1;\n" },
    ]);
    try {
      const options = { cache: "disk", logLevel: "silent", threads: 1 } as const;
      const excluded = { ...options, discovery: { ignoreGlobs: ["**"] } };
      const original = await buildProjectIndex(root, options);
      const baseline = await fsp.readFile(manifestPathFor(root), "utf8");
      buildCache.clearMemoryCache();
      const empty = await buildProjectIndex(root, excluded);
      expect(empty.byFile.size).toBe(0);
      expect(empty.graph.edges).toEqual([]);
      expect(await fsp.readFile(manifestPathFor(root), "utf8")).toBe(baseline);

      buildCache.clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const reopened = await buildProjectIndexIncremental(root, { ...options, report });
      expect(reopened.graph.edges).toEqual(original.graph.edges);
      expect(report.manifest?.reused).toBe(true);
      expect(report.files?.parsed ?? 0).toBe(0);

      const reopenedBaseline = await fsp.readFile(manifestPathFor(root), "utf8");
      expect(await buildGraphDelta(root, excluded)).toStrictEqual({
        changedFiles: ["main.ts", "util.ts"],
        added: [],
        removed: [],
        requiresFullGraph: true,
      });
      expect(await fsp.readFile(manifestPathFor(root), "utf8")).toBe(reopenedBaseline);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("retries transient manifest write contention without warning after recovery", async () => {
    const root = await mkTmpDir("dg-manifest-retry-");
    const transientError = Object.assign(new Error("resource busy or locked"), {
      code: "EBUSY",
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const originalOpen = fsp.open.bind(fsp);
    const tempFiles = new Set<string>();
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
      const isFirst = !tempFiles.size;
      if (String(target).endsWith(".tmp")) tempFiles.add(String(target));
      if (isFirst && tempFiles.size) throw transientError;
      return await originalOpen(target, flags, mode);
    });

    try {
      await writeManifest(root, { logLevel: "warn" }, createManifest(root));

      expect(tempFiles.size).toBe(2);
      expect(warnSpy).not.toHaveBeenCalled();
      const manifest = await readManifest(root);
      expect(manifest.version).toBe(MANIFEST_VERSION);
      expect(manifest.projectRoot).toBe(normalize(path.resolve(root)));
    } finally {
      openSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("closes manifest directory handles after a best-effort fsync failure", async () => {
    const root = await mkTmpDir("dg-manifest-directory-sync-");
    const directoryPath = path.dirname(manifestPathFor(root));
    const originalOpen = fsp.open.bind(fsp);
    const directorySync = vi.fn(async () => {
      throw new Error("directory fsync unavailable");
    });
    const directoryClose = vi.fn();
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
      const handle = await originalOpen(target, flags, mode);
      if (path.resolve(String(target)) !== directoryPath) return handle;
      const close = handle.close.bind(handle);
      handle.sync = directorySync;
      handle.close = async () => {
        directoryClose();
        await close();
      };
      return handle;
    });

    try {
      await writeManifest(root, undefined, createManifest(root));
      expect(directorySync).toHaveBeenCalledOnce();
      expect(directoryClose).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("cleans only stale manifest temporary files when writing", async () => {
    const root = await mkTmpDir("dg-manifest-stale-temp-");
    const manifestPath = manifestPathFor(root);
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    const tempPath = (marker: string): string =>
      path.join(path.dirname(manifestPath), `.${path.basename(manifestPath)}.${marker}.tmp`);
    const staleTempPath = tempPath("123.00000000-0000-0000-0000-000000000001");
    const freshTempPath = tempPath("456.00000000-0000-0000-0000-000000000002");
    const unrelatedStalePath = tempPath("789.not-a-writer-uuid");
    await fsp.writeFile(staleTempPath, "stale", "utf8");
    await fsp.writeFile(freshTempPath, "active", "utf8");
    await fsp.writeFile(unrelatedStalePath, "unrelated", "utf8");
    const staleTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
    await fsp.utimes(staleTempPath, staleTime, staleTime);
    await fsp.utimes(unrelatedStalePath, staleTime, staleTime);

    try {
      await writeManifest(root, undefined, createManifest(root));

      await expect(fsp.stat(staleTempPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fsp.readFile(freshTempPath, "utf8")).resolves.toBe("active");
      await expect(fsp.readFile(unrelatedStalePath, "utf8")).resolves.toBe("unrelated");
      expect((await readManifest(root)).version).toBe(MANIFEST_VERSION);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  // A link planted at a cache file path must be replaced by the cache write, not followed: a write through it would land
  // in the file the link names, outside the cache. Cache files are written without `userDestination`.
  describe("a symbolic link planted at a cache file path", () => {
    const cacheOptions = { cache: "disk", threads: 1 } as const;
    const roots = createTempRootRegistry();
    const cachedRoots: string[] = [];

    afterEach(async () => {
      // The disk cache keeps its SQLite file open, which would keep Windows from removing the project directory.
      for (const root of cachedRoots.splice(0)) buildCache.closeDiskCacheDatabase(root, cacheOptions);
      await roots.cleanup();
    });

    async function cachedProject(): Promise<{ root: string; index: ProjectIndex; cacheDir: string }> {
      const root = await roots.create("dg-cache-link-");
      cachedRoots.push(root);
      await fsp.writeFile(path.join(root, "entry.ts"), "export function planted() { return 1; }\n", "utf8");
      const index = await buildProjectIndex(root, cacheOptions);
      return { root, index, cacheDir: path.dirname(manifestPathFor(root)) };
    }

    /** Replaces the cache file `name` with a link to a file outside the cache, which holds `content`, and resolves to it. */
    async function plantLink(cacheDir: string, name: string, content: Buffer | string): Promise<string | undefined> {
      const outside = path.join(await roots.create("dg-cache-link-outside-"), name);
      await fsp.writeFile(outside, content);
      const cacheFile = path.join(cacheDir, name);
      await fsp.rm(cacheFile, { force: true });
      return (await tryCreateFileSymlink(outside, cacheFile)) ? outside : undefined;
    }

    async function writtenVersion(root: string, name: string, cacheFile: string): Promise<unknown> {
      if (name === "manifest.json") return (await readManifest(root)).version;
      if (name === DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME) return (await readDetailedSidecarHeader(cacheFile)).version;
      return (await readProjectSnapshot(cacheFile)).version;
    }

    // One entry per cache file, with the writer that produces it.
    const cacheWriters: Array<{ name: string; write: (root: string, index: ProjectIndex) => Promise<unknown> }> = [
      { name: "manifest.json", write: (root) => writeManifest(root, cacheOptions, createManifest(root)) },
      { name: "project-index-snapshot.json", write: (root, index) => rewriteProjectSnapshot(root, index) },
      { name: "bloom-filters.json", write: (root, index) => rewriteProjectSnapshot(root, index) },
      {
        name: DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME,
        write: async (root, index) =>
          buildCache.writeDetailedSymbolGraphSnapshot(root, cacheOptions, index, await buildSymbolGraphDetailed(index)),
      },
    ];

    it.each(cacheWriters)(
      "is replaced when $name is written, and the file it pointed to is left alone",
      async ({ name, write }) => {
        if (name === "bloom-filters.json") useTypeScriptEngine("snapshot files");
        const { root, index, cacheDir } = await cachedProject();
        const outside = await plantLink(cacheDir, name, "outside\n");
        if (!outside) return;

        await write(root, index);

        const cacheFile = path.join(cacheDir, name);
        expect((await fsp.lstat(cacheFile)).isSymbolicLink()).toBe(false);
        await expect(fsp.readFile(outside, "utf8")).resolves.toBe("outside\n");
        expect(await writtenVersion(root, name, cacheFile)).toEqual(expect.any(Number));
      },
    );

    it("indexing replaces the links at the cache files it rewrites and writes nothing outside the cache", async () => {
      useTypeScriptEngine("snapshot files");
      const { root, cacheDir } = await cachedProject();
      // Each link points at a copy of the cache file, so the cache still reads as valid through the link.
      const planted = new Map<string, { outside: string; content: Buffer }>();
      for (const name of ["manifest.json", "project-index-snapshot.json", "bloom-filters.json"]) {
        const content = await fsp.readFile(path.join(cacheDir, name));
        const outside = await plantLink(cacheDir, name, content);
        if (!outside) return;
        planted.set(name, { outside, content });
      }
      await fsp.writeFile(
        path.join(root, "entry.ts"),
        "export function planted() { return 2; }\nexport const added = 1;\n",
        "utf8",
      );

      await buildProjectIndex(root, cacheOptions);

      for (const [name, { outside, content }] of planted) {
        expect((await fsp.lstat(path.join(cacheDir, name))).isSymbolicLink(), `${name} is still a link`).toBe(false);
        expect(await fsp.readFile(outside), `${name} outside the cache`).toEqual(content);
      }
    });
  });

  it("disk cache invalidates when content hash changes even if mtime is restored", async () => {
    const root = await mkTmpDir("dg-cache-inv-");
    const utilPath = path.join(root, "util.ts");
    const v1 = `export function a(){ return 1 }\n`;
    await fsp.writeFile(utilPath, v1, "utf8");
    const st1 = await fsp.stat(utilPath);

    const idx1 = await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const utilFile = Array.from(idx1.byFile.keys()).find((f) => f.endsWith("/util.ts") || f.endsWith("\\util.ts"))!;
    const mod1 = idx1.byFile.get(fileIdentityKey(utilFile))!;
    expect(mod1.locals.some((l) => l.localName === "a")).toBe(true);

    // Change content but keep length and restore mtime
    const v2 = `export function b(){ return 2 }\n`; // same length as v1
    await fsp.writeFile(utilPath, v2, "utf8");
    await fsp.utimes(utilPath, st1.atime, st1.mtime);
    const st2 = await fsp.stat(utilPath);
    expect(st2.size).toBe(st1.size);
    // Allow small filesystem timestamp jitter (e.g., +/-1ms)
    const deltaMs = Math.abs(st2.mtimeMs - st1.mtimeMs);
    expect(deltaMs).toBeLessThan(3);

    // Disk cache validation should pick up content changes even if mtime matches
    const idx2 = await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const mod2 = idx2.byFile.get(fileIdentityKey(utilFile))!;
    expect(mod2.locals.some((l) => l.localName === "b")).toBe(true);

    // Strict: should also invalidate and pick up 'b'
    const idx3 = await buildProjectIndex(root, {
      threads: 2,
      cache: "disk",
      cacheStrict: true,
    });
    const mod3 = idx3.byFile.get(fileIdentityKey(utilFile))!;
    expect(mod3.locals.some((l) => l.localName === "b")).toBe(true);
  });

  it("does not reuse a stale snapshot module or bloom filter when sig matches but cacheSig differs", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-cachesig-");
    const utilPath = path.join(root, "util.ts");
    const v1 = `export function a(){ return 1 }\n`;
    await fsp.writeFile(utilPath, v1, "utf8");

    // Non-strict, non-git: `sig` alone is the cheap `mtime:size` form, so this scenario is
    // exactly the one where the snapshot/bloom fast paths must fall back to the stronger
    // content-hash-derived `cacheSig` rather than the weak `sig`.
    const idx1 = await buildProjectIndex(root, { threads: 1, cache: "disk", cacheStrict: false });
    const utilFile = Array.from(idx1.byFile.keys()).find((f) => f.endsWith("/util.ts") || f.endsWith("\\util.ts"))!;
    const persistedSignature = Array.from(idx1.manifestEntries ?? []).find(
      ([file]) => fileIdentityKey(file) === utilFile,
    )?.[1];
    if (!persistedSignature) throw new Error("Expected a persisted manifest entry for util.ts.");

    // A genuinely unchanged file (identical sig and cacheSig) must still be reused.
    const unchangedSnapshotModules = await buildCache.tryLoadProjectSnapshotModules(
      root,
      { cache: "disk", cacheStrict: false },
      await readManifest(root),
      new Map<string, SnapshotComparableSignature>([
        [
          fileIdentityKey(utilFile),
          {
            sig: persistedSignature.sig,
            ...(persistedSignature.gitSig ? { gitSig: persistedSignature.gitSig } : {}),
            ...(persistedSignature.cacheSig ? { cacheSig: persistedSignature.cacheSig } : {}),
          },
        ],
      ]),
    );
    expect(unchangedSnapshotModules?.modules.has(fileIdentityKey(utilFile))).toBe(true);

    // Simulate the reported collision directly (independent of filesystem mtime-write precision):
    // the OS reports the exact same `mtime:size` `sig` string as before, but the real content
    // (and therefore `cacheSig`) has changed.
    const v2 = `export function b(){ return 2 }\n`; // same length as v1
    await fsp.writeFile(utilPath, v2, "utf8");
    const realCurrentSignature = await buildCache.fileSignature(utilFile, false, undefined, { forceContentHash: true });
    expect(realCurrentSignature.cacheSig).not.toBe(persistedSignature.cacheSig);
    const collidingSignature = { ...realCurrentSignature, sig: persistedSignature.sig };

    const snapshotModules = await buildCache.tryLoadProjectSnapshotModules(
      root,
      { cache: "disk", cacheStrict: false },
      await readManifest(root),
      new Map([[fileIdentityKey(utilFile), collidingSignature]]),
    );
    expect(snapshotModules?.modules.has(fileIdentityKey(utilFile))).toBe(false);

    const persistedBloomFilters = await buildCache.tryLoadPersistedBloomFilters(root, {
      cache: "disk",
      cacheStrict: false,
    });
    expect(persistedBloomFilters?.get(utilFile, collidingSignature)).toBeUndefined();
  });

  it("resolves snapshot module reuse when the caller's fileSignatures map is keyed by a raw display path", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-snapshot-display-path-");
    const utilPath = path.join(root, "util.ts").replace(/\\/g, "/");
    await fsp.writeFile(utilPath, "export function a(){ return 1 }\n", "utf8");

    const idx1 = await buildProjectIndex(root, { threads: 1, cache: "disk", cacheStrict: false });
    const utilFile = Array.from(idx1.byFile.keys()).find((f) => f.endsWith("/util.ts") || f.endsWith("\\util.ts"))!;
    const currentSignature = await buildCache.fileSignature(utilPath, false, undefined, { forceContentHash: true });

    // `prepareFileSignatures` (build-index.ts) keys its map by whatever raw display path each
    // file was discovered under, not `fileIdentityKey`. On a case-insensitive filesystem a
    // mixed-case root (as `mkTmpDir` produces on Windows) makes that key differ from the
    // lowercase `fileIdentityKey` form the snapshot module lookup uses internally.
    const snapshotModules = await buildCache.tryLoadProjectSnapshotModules(
      root,
      { cache: "disk", cacheStrict: false },
      await readManifest(root),
      new Map([[utilPath, currentSignature]]),
    );
    expect(snapshotModules?.modules.has(fileIdentityKey(utilFile))).toBe(true);
  });

  it("preserves content-hash cacheSig for changed files' manifestEntries after an incremental build", async () => {
    const root = await mkTmpDir("dg-incremental-cachesig-");
    const filePath = path.join(root, "entry.ts");
    await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", cacheStrict: false, threads: 1 });

    // Non-git: a content change here is the exact scenario snapshotSignatureMatches relies on
    // cacheSig to distinguish from a same-mtime/size collision. Prove the incremental write path
    // actually persists that stronger identity instead of leaving it undefined.
    await fsp.writeFile(filePath, "export const value = 2;\n", "utf8");
    const incremental = await buildProjectIndexIncremental(root, { cache: "disk", cacheStrict: false, threads: 1 });

    const entry = Array.from(incremental.manifestEntries ?? []).find(
      ([file]) => fileIdentityKey(file) === fileIdentityKey(filePath),
    )?.[1];
    expect(entry?.cacheSig).toBeDefined();
    expect(entry?.cacheSig).toMatch(/^[a-f0-9]{40}$/);
  });

  it("rebuilds when the generated language-definition fingerprint changes without source changes", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-implementation-fingerprint-");
    const entryPath = path.join(root, "entry.ts");
    const source = "export const fingerprinted = 1;\n";
    await fsp.writeFile(entryPath, source, "utf8");
    const file = normalize(path.resolve(entryPath));
    const typescript = getLanguageById("ts");
    if (!typescript) throw new Error("Expected TypeScript language definition.");
    const originalImportsQuery = typescript.graph.imports;

    clearImplementationFingerprintCache();
    try {
      await buildProjectIndex(root, { threads: 2, cache: "disk" });
      const initialSignature = readModuleCacheSignature(root, file);
      if (!initialSignature) throw new Error("Expected a cached module signature.");

      typescript.graph.imports = `${originalImportsQuery}\n`;
      clearImplementationFingerprintCache();
      const report: BuildReport = { timings: {} };
      const rebuilt = await buildProjectIndexIncremental(root, {
        threads: 2,
        cache: "disk",
        report,
      });
      const rebuiltSignature = readModuleCacheSignature(root, file);

      expect(await fsp.readFile(entryPath, "utf8")).toBe(source);
      expect(rebuiltSignature).not.toBe(initialSignature);
      expect(report.manifest?.optionsMismatch).toContain("implementation");
      expect(report.files?.parsed).toBe(1);
      expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "fingerprinted")).toBe(true);
    } finally {
      typescript.graph.imports = originalImportsQuery;
      clearImplementationFingerprintCache();
    }
  });

  it("invalidates behavior-hook changes through LANGUAGE_BEHAVIOR_EPOCH", () => {
    useTypeScriptEngine("module rows");
    const typescript = getLanguageById("ts");
    if (!typescript) throw new Error("Expected TypeScript language definition.");
    const originalNormalizeIdentifier = typescript.normalizeIdentifier;
    const fingerprint = getImplementationFingerprint();
    try {
      typescript.normalizeIdentifier = (name) => name;
      clearImplementationFingerprintCache();

      expect(getImplementationFingerprint()).toBe(fingerprint);
      expect(getImplementationFingerprintForEpoch(LANGUAGE_BEHAVIOR_EPOCH)).toBe(fingerprint);
      expect(getImplementationFingerprintForEpoch(30)).not.toBe(fingerprint);
    } finally {
      if (originalNormalizeIdentifier === undefined) delete typescript.normalizeIdentifier;
      else typescript.normalizeIdentifier = originalNormalizeIdentifier;
      clearImplementationFingerprintCache();
    }
  });

  it("rebuilds cached indexing when a callable key shape changes", async () => {
    useTypeScriptEngine("parsed files");
    const root = await mkTmpDir("dg-callable-key-shape-");
    const entryPath = path.join(root, "entry.ts");
    const source = "export const fingerprinted = 1;\n";
    await fsp.writeFile(entryPath, source, "utf8");
    const policy = callableIdentityPolicyFor("ts");
    const descriptor = Object.getOwnPropertyDescriptor(policy, "keyShape");
    if (!descriptor) throw new Error("Expected TypeScript callable key shape.");

    clearImplementationFingerprintCache();
    try {
      await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const originalFingerprint = getImplementationFingerprint();
      Object.defineProperty(policy, "keyShape", { ...descriptor, value: "file-name" });
      clearImplementationFingerprintCache();
      expect(getImplementationFingerprint()).not.toBe(originalFingerprint);

      const report: BuildReport = { timings: {} };
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report });
      expect(report.manifest?.optionsMismatch).toContain("implementation");
      expect(report.files?.parsed).toBe(1);
      expect(await fsp.readFile(entryPath, "utf8")).toBe(source);
      expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "fingerprinted")).toBe(true);
    } finally {
      Object.defineProperty(policy, "keyShape", descriptor);
      clearImplementationFingerprintCache();
    }
  });

  it("invalidates cached indexing written under a different core algorithm epoch, then reuses it", async () => {
    const root = await mkTmpDir("dg-cache-core-epoch-");
    const entryPath = path.join(root, "entry.ts");
    const file = normalize(path.resolve(entryPath));
    await fsp.writeFile(entryPath, "export const current = 1;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const stored = await readManifest(root);
    // Keep the stored implementation fingerprint current so the only difference is the epoch,
    // then attach an edge only a stale read could resurrect.
    stored.buildOptions = { ...stored.buildOptions, coreAlgorithmEpoch: 175 };
    stored.files = {
      [file]: {
        sig: "superseded-signature",
        edges: [
          { from: file, to: { type: "file" as const, path: normalize(path.join(root, "stale.ts")) }, raw: "./stale" },
        ],
      },
    };
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored), "utf8");

    const report: BuildReport = { timings: {} };
    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk", report });

    expect(report.manifest?.optionsMismatch).toContain("coreAlgorithm");
    expect(rebuilt.graph.edges.some((edge) => edge.to.type === "file" && edge.to.path.endsWith("/stale.ts"))).toBe(
      false,
    );
    expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "current")).toBe(true);
    const refreshed = await readManifest(root);
    expect(refreshed.buildOptions?.coreAlgorithmEpoch).toBe(CORE_ALGORITHM_EPOCH);
    const warmReport: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, { threads: 2, cache: "disk", report: warmReport });
    expect(warmReport.manifest?.reused).toBe(true);
    expect(warmReport.manifest?.optionsMismatch ?? []).toEqual([]);
  });

  it("rebuilds epoch 172 cached indexing to match a cold build", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-cache-core-epoch-");
    const entryPath = path.join(root, "entry.ts");
    const dataPath = path.join(root, "data.json");
    await fsp.writeFile(entryPath, 'import data from "./data.json";\nexport const current = data;\n', "utf8");
    await fsp.writeFile(dataPath, '{"value":1}\n', "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const stored = await readManifest(root);
    // Keep signatures and the implementation fingerprint current, so the epoch is the only mismatch.
    // Simulate an old snapshot that omitted a synthetic JSON module and retained a stale edge.
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      modules: Array<{ file: string }>;
      graph: { edges: Array<{ from: string; to: { type: "file"; path: string }; raw: string }> };
    };
    expect(snapshot.modules.some((module) => module.file === "data.json")).toBe(true);
    snapshot.modules = snapshot.modules.filter((module) => module.file !== "data.json");
    snapshot.graph.edges.push({ from: "entry.ts", to: { type: "file", path: "stale.ts" }, raw: "./stale" });
    await writeProjectSnapshot(snapshotPath, snapshot);
    const stale = await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, stored);
    expect(stale).not.toBeNull();
    expect(stale?.index.byFile.has(fileIdentityKey(dataPath))).toBe(false);
    stored.buildOptions = { ...stored.buildOptions, coreAlgorithmEpoch: 172 };
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored), "utf8");

    const report: BuildReport = { timings: {} };
    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk", report });

    expect(report.manifest?.optionsMismatch).toContain("coreAlgorithm");
    expect(rebuilt.graph.edges.some((edge) => edge.to.type === "file" && edge.to.path.endsWith("/stale.ts"))).toBe(
      false,
    );
    expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "current")).toBe(true);
    const cold = await buildProjectIndex(root, { threads: 2, cache: "off" });
    expect([...rebuilt.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
    expect(rebuilt.byFile.has(fileIdentityKey(dataPath))).toBe(true);
    expect(rebuilt.graph.edges).toEqual(cold.graph.edges);
    const refreshed = await readManifest(root);
    expect(refreshed.buildOptions?.coreAlgorithmEpoch).toBe(CORE_ALGORITHM_EPOCH);
  });

  it("rebuilds a legacy Python snapshot that did not record the explicit star list", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("cg-cache-python-star-epoch-");
    const file = path.join(root, "use.py");
    await fsp.writeFile(
      path.join(root, "mod.py"),
      'def shown(): return 1\ndef hidden(): return 2\n__all__ = ["shown"]\n',
    );
    await fsp.writeFile(file, "from mod import *\nhidden()\n");
    const options = { threads: 1, cache: "disk" } as const;
    try {
      await buildProjectIndex(root, options);
      const stored = await readManifest(root);
      const snapshotPath = projectSnapshotPathFor(root);
      const snapshot = (await readProjectSnapshot(snapshotPath)) as { modules: Array<Record<string, unknown>> };
      embedSqliteModulesInSnapshot(root, snapshot);
      for (const module of snapshot.modules) delete module.pythonStarNames;
      await writeProjectSnapshot(snapshotPath, snapshot);
      const request = { file, line: 2, column: 1 };
      const stale = await buildCache.tryLoadProjectIndexSnapshot(root, options, stored);
      expect(stale).not.toBeNull();
      expect((await goToDefinition(stale!.index, request)).status).toBe("ok");

      stored.buildOptions = { ...stored.buildOptions, coreAlgorithmEpoch: 8_783_291_233_352_552 };
      await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored));
      buildCache.closeDiskCacheDatabase(root, options);
      buildCache.clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const rebuilt = await buildProjectIndexIncremental(root, { ...options, report });
      expect(report.manifest?.optionsMismatch).toContain("coreAlgorithm");
      const cold = await buildProjectIndex(root, { ...options, cache: "off" });
      expect(await goToDefinition(rebuilt, request)).toEqual(await goToDefinition(cold, request));
      expect((await goToDefinition(rebuilt, request)).status).toBe("not_found");
    } finally {
      buildCache.closeDiskCacheDatabase(root, options);
    }
  });

  it("drops a pre-signature Rust disk row when its last mod declaration is removed", async () => {
    const root = await mkTmpDir("dg-cache-rust-mod-epoch-");
    const options = { cache: "disk", threads: 1, logLevel: "silent" } as const;
    const parent = path.join(root, "src/lib.rs");
    const child = "src/hidden/checks.rs";
    const probe = { uses: [{ file: child, line: 2, token: "ping" }], declarations: [], rename: true };
    const body = "pub fn ping() -> i32 { 1 }\n";
    await fsp.mkdir(path.join(root, "src/hidden"), { recursive: true });
    await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "old_mod_row"\nversion = "0.1.0"\n');
    await fsp.writeFile(parent, `${body}#[path = "hidden/checks.rs"]\nmod checks;\n`);
    await fsp.writeFile(path.join(root, child), "use super::ping;\npub fn run() -> i32 { ping() }\n");
    const oldFingerprint = getImplementationFingerprintForEpoch(LANGUAGE_BEHAVIOR_EPOCH - 1);
    // Write all the row keys under the pre-signature implementation, then omit the field from the parent payload.
    const fingerprint = vi.spyOn(cacheOptions, "getImplementationFingerprint").mockReturnValue(oldFingerprint);
    try {
      const initial = await buildProjectIndexIncremental(root, options);
      expect((await consumersLikeCold(root, initial, probe)).gotos).toEqual(["src/lib.rs:1:8"]);
    } finally {
      fingerprint.mockRestore();
    }
    buildCache.closeDiskCacheDatabase(root, options);
    const db = new DatabaseSync(diskCacheDbPathFor(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, parent)) as {
        payload: Uint8Array;
      };
      const oldModule = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as Partial<ModuleIndex>;
      delete oldModule.moduleResolutionSignature;
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(oldModule)),
        cacheFile(root, parent),
      );
    } finally {
      db.close();
    }
    const stored = await readManifest(root);
    stored.buildOptions = {
      ...stored.buildOptions,
      implementationFingerprint: oldFingerprint,
      coreAlgorithmEpoch: CORE_ALGORITHM_EPOCH - 1,
    };
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored));
    await fsp.writeFile(parent, body);
    const report: BuildReport = { timings: {} };
    const warm = await buildProjectIndexIncremental(root, { ...options, report });
    expect(report.manifest?.optionsMismatch).toContain("coreAlgorithm");
    const answers = await consumersLikeCold(root, warm, probe);
    expect(answers.gotos).toEqual(["not_found"]);
    expect(answers.calls).toEqual([]);
  });

  it.each(["older epoch", "missing candidates", "invalid candidates"] as const)(
    "rebuilds %s JSON candidate records before reusing a snapshot",
    async (state) => {
      useTypeScriptEngine("snapshot files");
      const root = await mkTmpDir("dg-json-candidate-upgrade-");
      const entry = path.join(root, "entry.ts");
      const data = path.join(root, "data.json");
      const source = 'import data from "./data.json";\nexport const current = data;\n';
      await fsp.writeFile(entry, source, "utf8");
      await fsp.writeFile(data, "{}\n", "utf8");
      const options = { threads: 1, cache: "disk" as const };
      await buildProjectIndex(root, options);
      const stored = await readManifest(root);
      expect(stored.jsonCandidates?.some((candidate) => candidate.file === "data.json")).toBe(true);
      if (state === "older epoch") {
        stored.buildOptions = { ...stored.buildOptions, coreAlgorithmEpoch: 173 };
        delete stored.jsonCandidates;
      } else if (state === "missing candidates") delete stored.jsonCandidates;
      else stored.jsonCandidates = [{ file: "../outside.json", signature: null, importers: ["entry.ts"] }];
      await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored), "utf8");
      await fsp.unlink(data);

      const report: BuildReport = { timings: {} };
      const rebuilt = await buildProjectIndexIncremental(root, { ...options, report });
      const cold = await buildProjectIndex(root, { ...options, cache: "off" });
      expect(report.manifest?.reused).toBe(false);
      if (state === "older epoch") {
        expect(report.manifest?.optionsMismatch).toContain("coreAlgorithm");
        expect(report.manifest?.reason).toBe("buildOptionsMismatch");
      } else {
        expect(report.manifest?.reason).toBe("jsonCandidatesInvalid");
      }
      expect([...rebuilt.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
      expect(rebuilt.graph.edges).toEqual(cold.graph.edges);
      const request = { file: entry, line: 2, column: source.split("\n")[1]!.indexOf("data") + 1 };
      expect(await goToDefinition(rebuilt, request)).toEqual(await goToDefinition(cold, request));
      expect((await goToDefinition(rebuilt, request)).status).toBe("not_found");
      const refreshed = await readManifest(root);
      expect(refreshed.buildOptions?.coreAlgorithmEpoch).toBe(CORE_ALGORITHM_EPOCH);
      expect(refreshed.jsonCandidates?.some((candidate) => candidate.file === "data.json")).toBe(true);
    },
  );

  it("uses one implementation fingerprint from bundled and unbundled entrypoints", async () => {
    const root = await mkTmpDir("dg-fingerprint-build-shapes-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const value = 1;\n", "utf8");
    const packageRoot = path.resolve(import.meta.dirname, "..");
    const bundledCli = path.join(packageRoot, "dist", "bin", "cli.js");
    const unbundledIndex = pathToFileURL(path.join(packageRoot, "dist", "index.js")).href;

    // This test compares two build shapes of `dist`. A `dist` that is older than the
    // sources feeding the fingerprint produces a mismatch that has nothing to do with
    // the fingerprint contract, so fail with an actionable message instead.
    const fingerprintSources = [
      path.join(packageRoot, "src", "indexer", "build-cache", "options.ts"),
      path.join(packageRoot, "src", "languages"),
    ];
    const newestSourceMs = Math.max(...(await Promise.all(fingerprintSources.map((entry) => newestMtimeMs(entry)))));
    for (const artifact of [bundledCli, path.join(packageRoot, "dist", "index.js")]) {
      const built = await fsp.stat(artifact).catch(() => null);
      expect(built, `${artifact} is missing; run \`npm run build\` before this test.`).not.toBeNull();
      expect(
        built!.mtimeMs,
        `${artifact} is older than the fingerprint sources; run \`npm run build\` before this test.`,
      ).toBeGreaterThanOrEqual(newestSourceMs);
    }
    const bundled = spawnSync(process.execPath, [bundledCli, "index", "--root", root, "--cache", "disk"], {
      windowsHide: true,
      encoding: "utf8",
    });
    expect(bundled.status, bundled.stderr).toBe(0);
    const manifestPath = path.join(cacheFolder(root), "manifest.json");
    const bundledManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as IndexManifest;
    const unbundled = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { buildProjectIndex } = await import(${JSON.stringify(unbundledIndex)}); await buildProjectIndex(${JSON.stringify(root)}, { cache: "disk", threads: 1 });`,
      ],
      { windowsHide: true, encoding: "utf8" },
    );
    expect(unbundled.status, unbundled.stderr).toBe(0);
    const unbundledManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as IndexManifest;

    expect(bundledManifest.buildOptions?.implementationFingerprint).toBe(
      unbundledManifest.buildOptions?.implementationFingerprint,
    );
  });

  // Declarative fields remain fingerprinted independently. Function-valued hooks
  // are instead covered by LANGUAGE_BEHAVIOR_EPOCH.
  const snapshotField = <K extends keyof LanguageDefinition>(
    definition: LanguageDefinition,
    field: K,
  ): (() => void) => {
    if (field in definition) {
      const value = definition[field];
      return () => {
        definition[field] = value;
      };
    }
    return () => {
      delete definition[field];
    };
  };

  const definitionFieldMutations: Array<{
    field:
      | "usesQueryDrivenLocals"
      | "membersAreImplicitlyInScope"
      | "renameMatchesNormalizedIdentifiers"
      | "capturesDocstrings"
      | "exportedNamePattern";
    apply: (definition: LanguageDefinition) => void;
  }> = [
    {
      field: "usesQueryDrivenLocals",
      apply: (definition) => {
        definition.usesQueryDrivenLocals = true;
      },
    },
    {
      field: "membersAreImplicitlyInScope",
      apply: (definition) => {
        definition.membersAreImplicitlyInScope = true;
      },
    },
    {
      field: "renameMatchesNormalizedIdentifiers",
      apply: (definition) => {
        definition.renameMatchesNormalizedIdentifiers = true;
      },
    },
    {
      field: "capturesDocstrings",
      apply: (definition) => {
        definition.capturesDocstrings = false;
      },
    },
    {
      field: "exportedNamePattern",
      apply: (definition) => {
        definition.exportedNamePattern = /^X/u;
      },
    },
  ];

  for (const { field, apply } of definitionFieldMutations) {
    it(`rebuilds when language-definition field ${field} changes without source changes`, async () => {
      useTypeScriptEngine("module rows");
      const root = await mkTmpDir(`dg-implementation-fingerprint-${field}-`);
      const entryPath = path.join(root, "entry.ts");
      const source = "export const fingerprinted = 1;\n";
      await fsp.writeFile(entryPath, source, "utf8");
      const file = normalize(path.resolve(entryPath));
      const typescript = getLanguageById("ts");
      if (!typescript) throw new Error("Expected TypeScript language definition.");
      const restore = snapshotField(typescript, field);

      clearImplementationFingerprintCache();
      try {
        await buildProjectIndex(root, { threads: 2, cache: "disk" });
        const initialSignature = readModuleCacheSignature(root, file);
        if (!initialSignature) throw new Error("Expected a cached module signature.");

        apply(typescript);
        clearImplementationFingerprintCache();
        const report: BuildReport = { timings: {} };
        const rebuilt = await buildProjectIndexIncremental(root, {
          threads: 2,
          cache: "disk",
          report,
        });
        const rebuiltSignature = readModuleCacheSignature(root, file);

        expect(await fsp.readFile(entryPath, "utf8")).toBe(source);
        expect(rebuiltSignature).not.toBe(initialSignature);
        expect(report.manifest?.optionsMismatch).toContain("implementation");
        expect(report.files?.parsed).toBe(1);
        expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "fingerprinted")).toBe(
          true,
        );
      } finally {
        restore();
        clearImplementationFingerprintCache();
      }
    });
  }

  it("fingerprints exported-name pattern flags as well as source", () => {
    const go = getLanguageById("go");
    const original = go?.exportedNamePattern;
    if (!go || !original) throw new Error("Expected Go exported-name pattern.");
    clearImplementationFingerprintCache();
    try {
      const fingerprint = getImplementationFingerprint();
      go.exportedNamePattern = new RegExp(original.source, "iu");
      clearImplementationFingerprintCache();
      expect(getImplementationFingerprint()).not.toBe(fingerprint);
    } finally {
      go.exportedNamePattern = original;
      clearImplementationFingerprintCache();
    }
  });

  it("guards that every LanguageDefinition field is covered by the implementation fingerprint", () => {
    for (const definition of getAllLanguages()) {
      const uncovered = Object.keys(definition).filter((key) => !(key in languageDefinitionFingerprintCoverage));
      expect(uncovered, `${definition.id} carries definition fields without fingerprint coverage`).toEqual([]);
    }

    // Demonstrate the guard: a field added to a definition without descriptor
    // coverage is detected instead of silently outliving the on-disk index.
    const typescript = getLanguageById("ts");
    if (!typescript) throw new Error("Expected TypeScript language definition.");
    const probe = { ...typescript, someFutureSemanticField: true };
    const uncoveredInProbe = Object.keys(probe).filter((key) => !(key in languageDefinitionFingerprintCoverage));
    expect(uncoveredInProbe).toEqual(["someFutureSemanticField"]);
  });

  it("namespaces shared custom cache directories and rejects a manifest from another root", async () => {
    const parentRoot = await mkTmpDir("dg-cache-root-parent-");
    const childRoot = path.join(parentRoot, "child");
    const sharedCacheDir = await mkTmpDir("dg-cache-root-shared-");
    const outsidePath = path.join(parentRoot, "outside.ts");
    const childEntryPath = path.join(childRoot, "entry.ts");
    const options = { cache: "disk" as const, cacheDir: sharedCacheDir, threads: 2 };
    await fsp.mkdir(childRoot, { recursive: true });
    await fsp.writeFile(outsidePath, "export const outside = 1;\n", "utf8");
    await fsp.writeFile(childEntryPath, 'import { outside } from "../outside";\nexport { outside };\n', "utf8");

    const parentIndex = await buildProjectIndex(parentRoot, options);
    const parentCacheRoot = buildCache.cacheRoot(parentRoot, options);
    const childCacheRoot = buildCache.cacheRoot(childRoot, options);
    const parentManifest = await fsp.readFile(path.join(parentCacheRoot, "manifest.json"), "utf8");
    await fsp.mkdir(childCacheRoot, { recursive: true });
    await fsp.writeFile(path.join(childCacheRoot, "manifest.json"), parentManifest, "utf8");
    expect(await buildCache.loadManifest(childRoot, options)).not.toBeNull();

    expect(parentCacheRoot).not.toBe(childCacheRoot);
    expect(
      parentIndex.graph.edges.some(
        (edge) =>
          edge.from === normalize(childEntryPath) && edge.to.type === "file" && edge.to.path === normalize(outsidePath),
      ),
    ).toBe(true);

    const childIndex = await buildProjectIndex(childRoot, options);

    expect(
      childIndex.graph.edges.some((edge) => edge.to.type === "file" && edge.to.path === normalize(outsidePath)),
    ).toBe(false);
    expect(
      Array.from(childIndex.byFile.keys()).some((file) => fileIdentityKey(file) === fileIdentityKey(outsidePath)),
    ).toBe(false);
  });

  it("rejects and rebuilds a pre-implementation-fingerprint manifest", async () => {
    const root = await mkTmpDir("dg-cache-legacy-manifest-");
    const entryPath = path.join(root, "entry.ts");
    const file = normalize(path.resolve(entryPath));
    await fsp.writeFile(entryPath, "export const current = 1;\n", "utf8");
    await fsp.mkdir(path.dirname(manifestPathFor(root)), { recursive: true });
    await fsp.writeFile(
      manifestPathFor(root),
      JSON.stringify({
        version: 2,
        projectRoot: normalize(path.resolve(root)),
        updatedAt: Date.now(),
        graphOptions: {},
        buildOptions: { cache: "disk" },
        files: {
          [file]: {
            sig: "legacy-signature",
            edges: [
              {
                from: file,
                to: { type: "file" as const, path: normalize(path.join(root, "stale.ts")) },
                raw: "./stale",
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk" });
    const manifest = await readManifest(root);
    expect(rebuilt.graph.edges.some((edge) => edge.to.type === "file" && edge.to.path.endsWith("/stale.ts"))).toBe(
      false,
    );
    expect(manifest.version).toBe(MANIFEST_VERSION);
    expect(manifest.buildOptions?.implementationFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  // The implementation fingerprint written by the release before `behavior.grammar` was
  // dropped from the language-definition descriptor, captured at package version 2.1.2 from
  // commit 6b706fa. Regenerate by checking out that commit and printing
  // `getImplementationFingerprint()` from `src/indexer/build-cache/options.js`.
  //
  // Post-change, the same tree at the same version produces
  // cd265cf53c5dc654bfb305b4191c3cb58219bdf52a8736ab42c4b0b9a72b54df, so dropping the field
  // really did move every stored value rather than leaving the descriptor unchanged. Pinning
  // the literal keeps that a fact the suite can check instead of an assumption: a synthetic
  // value such as 64 zeroes would exercise the generic mismatch path just as well and would
  // still pass had the removal been a no-op on the fingerprint.
  const PRE_GRAMMAR_REMOVAL_FINGERPRINT = "d4e0bcab722e969fb2d91c8b1bccf283b138baf9fd99d7a155fed0b7bec14e9c";

  it("rebuilds cleanly from a manifest written before behavior.grammar left the fingerprint", async () => {
    useTypeScriptEngine("parsed files");
    // Removing `behavior.grammar` changes every stored fingerprint value. That is a one-time
    // rebuild by design rather than a schema migration, so the guarantee under test is that a
    // manifest written by the previous implementation is discarded and rebuilt, never
    // partially trusted.
    const root = await mkTmpDir("dg-cache-superseded-fingerprint-");
    const entryPath = path.join(root, "entry.ts");
    const file = normalize(path.resolve(entryPath));
    await fsp.writeFile(entryPath, "export const current = 1;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const stored = await readManifest(root);
    // The pinned pre-change value is a real fingerprint, not a placeholder, so this also
    // asserts that today's descriptor cannot collide with the superseded one.
    expect(PRE_GRAMMAR_REMOVAL_FINGERPRINT).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.buildOptions?.implementationFingerprint).not.toBe(PRE_GRAMMAR_REMOVAL_FINGERPRINT);

    // Rewrite the manifest as the previous implementation would have left it: a
    // well-formed manifest carrying that release's fingerprint, plus an edge that only
    // a stale read could resurrect.
    stored.buildOptions = { ...stored.buildOptions, implementationFingerprint: PRE_GRAMMAR_REMOVAL_FINGERPRINT };
    stored.files = {
      [file]: {
        sig: "superseded-signature",
        edges: [
          { from: file, to: { type: "file" as const, path: normalize(path.join(root, "stale.ts")) }, raw: "./stale" },
        ],
      },
    };
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(stored), "utf8");

    const report: BuildReport = { timings: {} };
    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk", report });

    expect(report.manifest?.optionsMismatch).toContain("implementation");
    expect(report.files?.parsed).toBe(1);
    expect(rebuilt.graph.edges.some((edge) => edge.to.type === "file" && edge.to.path.endsWith("/stale.ts"))).toBe(
      false,
    );
    expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "current")).toBe(true);
    const refreshed = await readManifest(root);
    expect(refreshed.buildOptions?.implementationFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(refreshed.buildOptions?.implementationFingerprint).not.toBe(PRE_GRAMMAR_REMOVAL_FINGERPRINT);
  });

  it("rejects and rewrites a project snapshot stored for another root", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-cache-snapshot-root-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const rooted = 1;\n", "utf8");
    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifest = await readManifest(root);
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    const otherRoot = await mkTmpDir("dg-cache-other-root-");
    snapshot.projectRoot = normalize(otherRoot);
    await writeProjectSnapshot(snapshotPath, snapshot);

    expect(await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest)).not.toBeNull();

    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk" });
    const rewritten = await readProjectSnapshot(snapshotPath);
    expect(moduleForPath(rebuilt, entryPath)?.locals.some((local) => local.localName === "rooted")).toBe(true);
    expect(rewritten.projectRoot).toBe(normalize(otherRoot));
  });

  it("supports incremental rebuilds with manifest reuse", async () => {
    const root = await mkTmpDir("dg-incremental-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const a = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const fileId = normalize(path.resolve(filePath));
    const dbPath = diskCacheDbPathFor(root);
    expect(fs.existsSync(dbPath)).toBe(true);
    const beforeUpdatedAt = readModuleCacheUpdatedAt(root, fileId);
    if (beforeUpdatedAt === null) throw new Error("missing disk cache row");
    const idxNoChange = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const afterUpdatedAt = readModuleCacheUpdatedAt(root, fileId);
    expect(afterUpdatedAt).toBe(beforeUpdatedAt);
    const modA = idxNoChange.byFile.get(fileIdentityKey(fileId))!;
    expect(modA.locals.some((l) => l.localName === "a")).toBe(true);

    await fsp.writeFile(filePath, `export const b = 2;\n`, "utf8");
    const beforeChangeUpdatedAt = readModuleCacheUpdatedAt(root, fileId);
    if (beforeChangeUpdatedAt === null) throw new Error("missing disk cache row before change");
    const idxChanged = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const afterChangeUpdatedAt = readModuleCacheUpdatedAt(root, fileId);
    if (afterChangeUpdatedAt === null) throw new Error("missing disk cache row after change");
    expect(afterChangeUpdatedAt).toBeGreaterThan(beforeChangeUpdatedAt);
    const modB = idxChanged.byFile.get(fileIdentityKey(fileId))!;
    expect(modB.locals.some((l) => l.localName === "b")).toBe(true);
  });

  it("rebuilds incremental indexes when discovery globRoot changes", async () => {
    const root = await mkTmpDir("dg-discovery-glob-root-cache-");
    const testsRoot = path.join(root, "tests");
    const unitPath = path.join(testsRoot, "unit", "app.test.ts");
    const samplePath = path.join(testsRoot, "samples", "fixture.ts");
    await fsp.mkdir(path.dirname(unitPath), { recursive: true });
    await fsp.mkdir(path.dirname(samplePath), { recursive: true });
    await fsp.writeFile(unitPath, "export const unit = 1;\n", "utf8");
    await fsp.writeFile(samplePath, "export const fixture = 1;\n", "utf8");

    const first = await buildProjectIndex(testsRoot, {
      cache: "disk",
      discovery: {
        globRoot: root,
        ignoreGlobs: ["tests/samples/**"],
        useGitignore: false,
      },
      logLevel: "silent",
    });
    const normalizedUnitPath = normalize(unitPath);
    const normalizedSamplePath = normalize(samplePath);
    expect(first.byFile.has(fileIdentityKey(normalizedUnitPath))).toBe(true);
    expect(first.byFile.has(fileIdentityKey(normalizedSamplePath))).toBe(false);

    const manifestAfterFirstBuild = await readManifest(testsRoot);
    expect(manifestAfterFirstBuild.buildOptions?.discovery?.globRoot).toBe(normalize(path.resolve(root)));

    const report: BuildReport = { timings: {} };
    const second = await buildProjectIndexIncremental(testsRoot, {
      cache: "disk",
      discovery: {
        ignoreGlobs: ["tests/samples/**"],
        useGitignore: false,
      },
      logLevel: "silent",
      report,
    });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
    expect(report.manifest?.optionsMismatch).toContain("discovery");
    expect(second.byFile.has(fileIdentityKey(normalizedUnitPath))).toBe(true);
    expect(second.byFile.has(fileIdentityKey(normalizedSamplePath))).toBe(true);
  });

  it("rediscovers newly supported files when language extensions change incrementally", async () => {
    const root = await mkTmpDir("dg-incremental-language-extension-discovery-");
    const mappedPath = path.join(root, "newly-supported.tpl");
    await fsp.writeFile(mappedPath, "<?php function newly_mapped() { return 1; }\n", "utf8");

    await buildProjectIndex(root, {
      cache: "disk",
      logLevel: "silent",
      threads: 1,
    });

    const afterMapping = await buildProjectIndexIncremental(root, {
      cache: "disk",
      languageExtensions: { ".tpl": "php" },
      logLevel: "silent",
      threads: 1,
    });

    expect(
      afterMapping.byFile.get(fileIdentityKey(normalize(mappedPath)))?.locals.map((local) => local.localName),
    ).toContain("newly_mapped");
  });

  it("recomputes manifest graph edges when a custom extension is remapped", async () => {
    const root = await mkTmpDir("dg-full-language-extension-graph-");
    const mappedPath = path.join(root, "entry.tpl");
    const dependencyPath = path.join(root, "dependency.ts");
    await fsp.writeFile(mappedPath, 'import "./dependency";\n', "utf8");
    await fsp.writeFile(dependencyPath, "export const dependency = 1;\n", "utf8");

    const htmlIndex = await buildProjectIndex(root, {
      cache: "disk",
      languageExtensions: { ".tpl": "html" },
      logLevel: "silent",
      threads: 1,
    });
    expect(htmlIndex.graph.edges.filter((edge) => edge.from === normalize(mappedPath))).toEqual([]);

    const tsIndex = await buildProjectIndex(root, {
      cache: "disk",
      languageExtensions: { ".tpl": "ts" },
      logLevel: "silent",
      threads: 1,
    });

    expect(tsIndex.graph.edges).toContainEqual({
      from: normalize(mappedPath),
      to: { type: "file" as const, path: normalize(dependencyPath) },
      raw: "./dependency",
    });
  });

  it("normalizes discovery glob separators before comparing manifest build options", () => {
    const buildOptions = summarizeBuildOptions({
      discovery: {
        includeGlobs: ["src\\**\\*.ts"],
        ignoreGlobs: [" tests\\samples\\** ", "tests/samples/**"],
        useGitignore: false,
      },
    });

    expect(buildOptions.discovery?.includeGlobs).toEqual(["src/**/*.ts"]);
    expect(buildOptions.discovery?.ignoreGlobs).toEqual(["tests/samples/**"]);
  });

  it("falls back to a full incremental rebuild when the manifest commit no longer exists", async () => {
    const root = await mkTmpDir("dg-stale-manifest-commit-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "test@example.com"]);
    runGit(root, ["config", "user.name", "Test User"]);

    const entry = path.join(root, "entry.ts");
    await fsp.writeFile(entry, "export const value = 1;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);

    await buildProjectIndex(root, { cache: "disk", logLevel: "silent" });

    const manifestPath = manifestPathFor(root);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as IndexManifest;
    await fsp.writeFile(
      manifestPath,
      JSON.stringify(
        {
          ...manifest,
          lastCommit: "05a528dfce570141bfe11d066824d2bed9d72ce2",
        },
        null,
        2,
      ),
      "utf8",
    );

    const report: BuildReport = { timings: {} };
    const index = await buildProjectIndexIncremental(root, {
      cache: "disk",
      logLevel: "silent",
      report,
    });

    expect(index.byFile.has(fileIdentityKey(normalize(entry)))).toBe(true);
    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
    expect(report.manifest?.reason).toBe("staleGitCommit");
  });

  it("persists SQL corpus signatures so disk graph cache reuses SQL edges", async () => {
    const root = await mkTmpDir("dg-sql-edge-cache-manifest-");
    const schemaPath = path.join(root, "schema.sql");
    const reportPath = path.join(root, "report.sql");
    await fsp.writeFile(schemaPath, "CREATE TABLE users (id integer);\n", "utf8");
    await fsp.writeFile(reportPath, "SELECT id FROM users;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const reportFile = normalize(path.resolve(reportPath));
    const schemaFile = normalize(path.resolve(schemaPath));
    const manifest = await readManifest(root);
    const reportEntry = manifest.files[reportFile];
    expect(reportEntry?.sqlCorpusSig).toEqual(expect.any(String));
    if (!reportEntry) throw new Error("missing SQL report manifest entry");
    reportEntry.edges = reportEntry.edges.map((edge) =>
      edge.raw === "sql:reads_from:users" ? { ...edge, raw: "sql:cached:reads_from:users" } : edge,
    );
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(manifest, null, 2), "utf8");

    const rebuilt = await buildProjectIndex(root, { threads: 2, cache: "disk" });

    expect(rebuilt.graph.edges).toContainEqual(
      expect.objectContaining({
        from: reportFile,
        raw: "sql:cached:reads_from:users",
        to: { type: "file" as const, path: schemaFile },
      }),
    );
  });

  it("rebuilds cross-file SQL edges when a custom-mapped SQL definition changes", async () => {
    const root = await mkTmpDir("dg-mapped-sql-corpus-cache-");
    const schemaPath = path.join(root, "schema.ddl");
    const reportPath = path.join(root, "report.sql");
    const schemaFile = normalize(path.resolve(schemaPath));
    const reportFile = normalize(path.resolve(reportPath));
    await fsp.writeFile(schemaPath, "CREATE TABLE users (id integer);\n", "utf8");
    await fsp.writeFile(reportPath, "SELECT id FROM users;\nSELECT id FROM accounts;\n", "utf8");

    const initial = await buildProjectIndex(root, {
      threads: 2,
      cache: "disk",
      languageExtensions: { ".ddl": "sql" },
    });

    expect(initial.graph.edges).toContainEqual(
      expect.objectContaining({
        from: reportFile,
        raw: "sql:reads_from:users",
        to: { type: "file" as const, path: schemaFile },
      }),
    );

    await fsp.writeFile(schemaPath, "CREATE TABLE accounts (id integer, active boolean);\n", "utf8");
    const rebuilt = await buildProjectIndex(root, {
      threads: 2,
      cache: "disk",
      languageExtensions: { ".ddl": "sql" },
    });

    expect(rebuilt.graph.edges).not.toContainEqual(
      expect.objectContaining({
        from: reportFile,
        raw: "sql:reads_from:users",
        to: { type: "file" as const, path: schemaFile },
      }),
    );
    expect(rebuilt.graph.edges).toContainEqual(
      expect.objectContaining({
        from: reportFile,
        raw: "sql:reads_from:accounts",
        to: { type: "file" as const, path: schemaFile },
      }),
    );
  });

  it("reuses cached SQL edges without rereading the SQL corpus", async () => {
    const root = await mkTmpDir("dg-sql-edge-cache-no-read-");
    const schemaPath = path.join(root, "schema.sql");
    const reportPath = path.join(root, "report.sql");
    await fsp.writeFile(schemaPath, "CREATE TABLE users (id integer);\n", "utf8");
    await fsp.writeFile(reportPath, "SELECT id FROM users;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: false });

    const originalReadFile = fsp.readFile.bind(fsp);
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(originalReadFile);
    try {
      const rebuilt = await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: false });
      const reportFile = normalize(path.resolve(reportPath));
      const schemaFile = normalize(path.resolve(schemaPath));

      expect(rebuilt.graph.edges).toContainEqual(
        expect.objectContaining({
          from: reportFile,
          raw: "sql:reads_from:users",
          to: { type: "file" as const, path: schemaFile },
        }),
      );
      const sqlReads = readSpy.mock.calls
        .map((call) => String(call[0]).replace(/\\/g, "/"))
        .filter((file) => file.endsWith(".sql"));
      expect(sqlReads.length).toBeLessThanOrEqual(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("stores git signatures for tracked files and reuses cached edges by git hash", async () => {
    const root = await mkTmpDir("dg-git-sig-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    const trackedPath = path.join(root, "tracked.ts");
    const depPath = path.join(root, "dep.ts");
    const untrackedPath = path.join(root, "untracked.ts");
    await fsp.writeFile(trackedPath, `import './dep';\n`, "utf8");
    await fsp.writeFile(depPath, `export const dep = 1;\n`, "utf8");
    await fsp.writeFile(untrackedPath, `export const scratch = 2;\n`, "utf8");

    runGit(root, ["add", "tracked.ts", "dep.ts"]);
    runGit(root, ["commit", "-m", "init"]);

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifest = await readManifest(root);
    const trackedEntry = manifest.files[normalize(trackedPath)];
    const untrackedEntry = manifest.files[normalize(untrackedPath)];
    expect(typeof trackedEntry.gitSig).toBe("string");
    expect(untrackedEntry.gitSig).toBeUndefined();

    const gitSig = (await getGitBlobHashes(root, [trackedPath])).get(normalize(trackedPath));
    expect(typeof gitSig).toBe("string");

    const cachedEdges = [
      {
        from: normalize(trackedPath),
        to: { type: "file" as const, path: normalize(depPath) },
        raw: "./dep",
      },
    ];

    const fileSignatures = new Map<string, { sig: string; gitSig?: string }>([
      [normalize(trackedPath), { sig: "mtime:changed", ...(gitSig ? { gitSig } : {}) }],
    ]);
    const cachedFileEdges = new Map<string, { sig: string; gitSig?: string; edges: typeof cachedEdges }>([
      [
        normalize(trackedPath),
        {
          sig: "old-sig",
          ...(gitSig ? { gitSig } : {}),
          edges: cachedEdges,
        },
      ],
    ]);

    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    const graph = await collectGraph(root, [trackedPath], {
      fileSignatures,
      cachedFileEdges,
    });

    expect(prepSpy).not.toHaveBeenCalled();

    prepSpy.mockRestore();
    expect(graph.edges.length).toBe(1);
    expect(graph.edges[0]?.from).toBe(normalize(trackedPath));
  });

  it("returns git signatures for every file even past the Windows command-line argv limit", async () => {
    const root = await mkTmpDir("dg-git-sig-argv-limit-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    // Windows caps a single process's command line around 32,767 characters. Passing one
    // argv entry per requested file used to fail the whole `git ls-files` call with
    // ENAMETOOLONG, silently discarding every git signature and falling back to full
    // content hashing for the entire project. A subdirectory name pads each relative path
    // enough that 700 files reliably crosses the threshold (~36,000 argv characters using
    // the old one-argument-per-file form) without needing thousands of files.
    const subdir = "padding-directory-for-argv-length-testing";
    await fsp.mkdir(path.join(root, subdir), { recursive: true });
    const fileCount = 700;
    const fileNames = Array.from({ length: fileCount }, (_, i) => `${subdir}/f${i}.ts`);
    // Sanity-check the fixture still exceeds Windows' ~32,767-character argv limit under the
    // old one-path-per-argv form, so a later shrink of fileCount/subdir cannot silently
    // stop exercising the bug (CI runs on Linux and would not otherwise notice).
    const WINDOWS_ARGV_LIMIT = 32_767;
    const estimatedOldArgvChars = "ls-files".length + 1 + fileNames.reduce((sum, name) => sum + 1 + name.length, 0);
    expect(estimatedOldArgvChars).toBeGreaterThan(WINDOWS_ARGV_LIMIT);
    await Promise.all(
      fileNames.map((name, i) => fsp.writeFile(path.join(root, name), `export const v${i} = ${i};\n`, "utf8")),
    );
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "bulk"]);

    const filePaths = fileNames.map((name) => path.join(root, name));
    const hashes = await gitModule.getGitBlobHashes(root, filePaths);

    expect(hashes.size).toBe(fileCount);
    for (const filePath of filePaths) {
      const hash = hashes.get(normalize(filePath));
      expect(typeof hash).toBe("string");
      expect(hash?.length).toBe(40);
    }
    // Writing 700 files then running add/commit/hash-object is filesystem-bound, and a
    // Windows CI runner can exceed the 30s default. The assertions are deterministic; only
    // the wall clock is host-dependent, so give it headroom instead of letting it flake.
  }, 120_000);

  it("resolves git signatures when the project root is a repository subdirectory (C1)", async () => {
    const root = await mkTmpDir("dg-git-sig-subdir-root-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    // `git hash-object --stdin-paths` resolves stdin paths against the repository root, not
    // the spawned cwd, unlike `git ls-files`. A project root that is a subdirectory of the
    // repo previously fed cwd-relative paths straight into that call, so every path failed
    // to open and the whole call silently discarded every git signature for the build.
    const subdirRoot = path.join(root, "src");
    await fsp.mkdir(subdirRoot, { recursive: true });
    const filePath = path.join(subdirRoot, "a.ts");
    await fsp.writeFile(filePath, "export const a = 1;\n", "utf8");
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "init"]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hashes = await gitModule.getGitBlobHashes(subdirRoot, [filePath]);

      expect(hashes.size).toBe(1);
      const hash = hashes.get(normalize(filePath));
      expect(typeof hash).toBe("string");
      expect(hash?.length).toBe(40);
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes("Failed to read Git blob hashes"))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns git signatures for tracked paths containing leading whitespace", async () => {
    const root = await mkTmpDir("dg-git-sig-special-paths-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    const filePaths = [path.join(root, " leading-and-internal whitespace.ts"), path.join(root, "ordinary.ts")];
    await Promise.all(
      filePaths.map((file, index) => fsp.writeFile(file, `export const value${index} = ${index};\n`, "utf8")),
    );
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "special paths"]);

    const hashes = await gitModule.getGitBlobHashes(root, filePaths);

    expect(hashes.size).toBe(filePaths.length);
    for (const filePath of filePaths) {
      expect(hashes.get(normalize(filePath))).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  // `hash-object --stdin-paths` newline-delimits its input, so it cannot represent a
  // pathname that itself contains a newline; this is the specific case the argv-based
  // implementation in `hashGitPaths` exists to support. NTFS rejects `\n` in filenames, so
  // this only runs on POSIX filesystems.
  it.skipIf(process.platform === "win32")(
    "returns a git signature for a tracked path containing a newline",
    async () => {
      const root = await mkTmpDir("dg-git-sig-newline-path-");
      runGit(root, ["init"]);
      runGit(root, ["config", "user.email", "cache@test.local"]);
      runGit(root, ["config", "user.name", "Cache Test"]);

      const filePath = path.join(root, "line1\nline2.ts");
      await fsp.writeFile(filePath, "export const value = 1;\n", "utf8");
      runGit(root, ["add", "-A"]);
      runGit(root, ["commit", "-m", "newline path"]);

      const hashes = await gitModule.getGitBlobHashes(root, [filePath]);

      expect(hashes.size).toBe(1);
      expect(hashes.get(normalize(filePath))).toMatch(/^[0-9a-f]{40}$/);
    },
  );

  it("surfaces a genuine git invocation failure instead of silently discarding signatures", async () => {
    const root = await mkTmpDir("dg-git-sig-invocation-failure-");
    // No `git init`: the directory is not a repository, so `git ls-files` genuinely fails
    // (non-zero exit), distinct from the caller-known "no git repo" case that already
    // short-circuits before any command runs. This exercises the catch block, which used
    // to return an empty Map with no signal at all.
    const scratchPath = path.join(root, "scratch.ts");
    await fsp.writeFile(scratchPath, "export const scratch = 1;\n", "utf8");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hashes = await gitModule.getGitBlobHashes(root, [scratchPath], { gitAvailable: true });

      expect(hashes.size).toBe(0);
      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes("Failed to read Git blob hashes"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not reparse dirty worktree files once their signatures already match the cache", async () => {
    const root = await mkTmpDir("dg-dirty-worktree-settle-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    const mainPath = path.join(root, "main.ts");
    const helperPath = path.join(root, "helper.ts");
    await fsp.writeFile(mainPath, `import { helper } from "./helper";\nexport const main = helper;\n`, "utf8");
    await fsp.writeFile(helperPath, `export const helper = 1;\n`, "utf8");
    runGit(root, ["add", "main.ts", "helper.ts"]);
    runGit(root, ["commit", "-m", "init"]);

    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    await fsp.writeFile(helperPath, `export const helper = 2;\n`, "utf8");
    const firstDirtyReport: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      report: firstDirtyReport,
    });
    expect((firstDirtyReport.files?.parsed ?? 0) > 0).toBe(true);

    const secondDirtyReport: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      report: secondDirtyReport,
    });
    expect(secondDirtyReport.files?.parsed ?? 0).toBe(0);
    expect(secondDirtyReport.files?.changed ?? 0).toBe(0);
  });

  it("ignores Codegraph cache and lifecycle paths during discovery even with broad includes", async () => {
    const root = await mkTmpDir("dg-ignore-codegraph-cache-");
    await fsp.mkdir(path.join(root, "src"), { recursive: true });
    await fsp.mkdir(path.join(root, ".codegraph-cache", "index-v1"), { recursive: true });
    await fsp.mkdir(cacheFolder(root), { recursive: true });
    await fsp.writeFile(path.join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
    await fsp.writeFile(path.join(cacheFolder(root), "stale.ts"), "export const stale = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, ".codegraph", "note.md"), "# note\n", "utf8");

    const discovered = await listProjectFiles(root, ["**/*.{ts,md}"], { ignoreGlobs: [] });
    const normalized = discovered.map(normalize);
    expect(normalized.some((file) => file.endsWith("/src/app.ts"))).toBe(true);
    expect(normalized.some((file) => file.includes("/.codegraph-cache/"))).toBe(false);
    expect(normalized.some((file) => file.includes("/.codegraph/"))).toBe(false);
  });

  it("rebuilds when cache verification detects manifest mismatches", async () => {
    const root = await mkTmpDir("dg-cache-verify-");
    const filePath = path.join(root, "verify.ts");
    await fsp.writeFile(filePath, `export const a = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifestPath = path.join(cacheFolder(root), "manifest.json");
    const manifest = await readManifest(root);
    manifest.files[normalize(filePath)].sig = "bad-signature";
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    // Create a ghost file that is not in the manifest.
    // In a purely incremental build (without git), this file would be ignored.
    // A full build will find it via filesystem scanning.
    const ghostPath = path.join(root, "ghost.ts");
    await fsp.writeFile(ghostPath, `export const ghost = 1;\n`, "utf8");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const idx = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      cacheVerify: true,
    });
    expect(warnSpy).toHaveBeenCalled();

    // If full build triggered, ghost file should be indexed
    expect(idx.byFile.has(fileIdentityKey(normalize(ghostPath)))).toBe(true);

    warnSpy.mockRestore();
  });

  it("keeps unchanged graph edges and refreshes changed ones during incremental builds", async () => {
    const root = await mkTmpDir("dg-incremental-edges-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");
    const cPath = path.join(root, "c.ts");
    const dPath = path.join(root, "d.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `import './c';\n`, "utf8");
    await fsp.writeFile(cPath, `export const c = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifestBefore = await readManifest(root);
    const aEntryBefore = manifestBefore.files[normalize(aPath)];
    const bEntryBefore = manifestBefore.files[normalize(bPath)];

    expect(aEntryBefore.edges).toEqual([
      {
        from: normalize(aPath),
        to: { type: "file" as const, path: normalize(bPath) },
        raw: "./b",
      },
    ]);
    expect(bEntryBefore.edges).toEqual([
      {
        from: normalize(bPath),
        to: { type: "file" as const, path: normalize(cPath) },
        raw: "./c",
      },
    ]);

    await fsp.writeFile(bPath, `import './d';\n`, "utf8");
    await fsp.writeFile(dPath, `export const d = 2;\n`, "utf8");

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const manifestAfter = await readManifest(root);
    const aEntryAfter = manifestAfter.files[normalize(aPath)];
    const bEntryAfter = manifestAfter.files[normalize(bPath)];

    expect(aEntryAfter.edges).toEqual(aEntryBefore.edges);
    expect(bEntryAfter.edges).toEqual([
      {
        from: normalize(bPath),
        to: { type: "file" as const, path: normalize(dPath) },
        raw: "./d",
      },
    ]);

    const aEdges = incremental.graph.edges.filter((edge) => edge.from === normalize(aPath));
    const bEdges = incremental.graph.edges.filter((edge) => edge.from === normalize(bPath));

    expect(aEdges).toEqual(aEntryAfter.edges);
    expect(bEdges).toEqual(bEntryAfter.edges);
  });

  it("invalidates transitive dependents when an imported file changes", async () => {
    useTypeScriptEngine("parsed files");
    const root = await mkTmpDir("dg-incremental-dependents-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");
    const cPath = path.join(root, "c.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `import './c';\nexport { c } from './c';\n`, "utf8");
    await fsp.writeFile(cPath, `export const c = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    await fsp.writeFile(cPath, `export const c = 2;\nexport const c2 = 3;\n`, "utf8");

    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      report,
    });

    const preparedFiles = prepSpy.mock.calls.map(([filePath]) => normalize(String(filePath))).sort();
    prepSpy.mockRestore();

    expect(report.files?.changed).toBe(3);
    expect(report.files?.cached ?? 0).toBe(0);
    expect(report.files?.parsed).toBe(3);
    expect(new Set(preparedFiles)).toEqual(new Set([normalize(aPath), normalize(bPath), normalize(cPath)]));
  });

  it("reuses cached graph edges when no files change", async () => {
    const root = await mkTmpDir("dg-incremental-nochange-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `export const b = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifestBefore = await readManifest(root);
    const aEntryBefore = manifestBefore.files[normalize(aPath)];

    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    const report: BuildReport = { timings: {} };
    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      report,
    });
    expect(prepSpy).not.toHaveBeenCalled();
    prepSpy.mockRestore();

    const aEdges = incremental.graph.edges.filter((edge) => edge.from === normalize(aPath));
    expect(aEdges).toEqual(aEntryBefore.edges);
    expect(report.files?.total).toBe(2);
    expect(report.files?.cached).toBe(2);
    expect(report.timings?.manifestMs).toEqual(expect.any(Number));
    expect(report.timings?.graphMs).toEqual(expect.any(Number));
    expect(report.timings?.writeManifestMs).toBeUndefined();
    expect(report.timings?.totalMs).toEqual(expect.any(Number));
  });

  it("rejects manifest edges outside the project before probing or reusing them", async () => {
    const root = await mkTmpDir("dg-manifest-edge-confinement-");
    const sourcePath = path.join(root, "source.ts");
    const dependencyPath = path.join(root, "dependency.ts");
    const outsideRoot = await mkTmpDir("dg-manifest-edge-outside-");
    const outsideSource = normalize(path.join(outsideRoot, "source.ts"));
    const outsideDependency = normalize(path.join(outsideRoot, "dependency.ts"));
    await fsp.writeFile(sourcePath, "import { value } from './dependency';\nexport { value };\n", "utf8");
    await fsp.writeFile(dependencyPath, "export const value = 1;\n", "utf8");
    await fsp.writeFile(outsideSource, "export const outsideSource = true;\n", "utf8");
    await fsp.writeFile(outsideDependency, "export const outsideDependency = true;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const manifestPath = manifestPathFor(root);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as IndexManifest;
    const sourceEntry = manifest.files["source.ts"];
    if (!sourceEntry?.edges.length) throw new Error("expected a persisted source edge");
    sourceEntry.edges[0] = {
      ...sourceEntry.edges[0],
      from: normalize(path.relative(root, outsideSource)),
      to: { type: "file" as const, path: normalize(path.relative(root, outsideDependency)) },
    };
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const accessSpy = vi.spyOn(fsp, "access");
    try {
      const rebuilt = await buildProjectIndexFromFiles(root, [sourcePath, dependencyPath], {
        cache: "disk",
        threads: 1,
      });

      expect(accessSpy).not.toHaveBeenCalledWith(outsideDependency);
      expect(rebuilt.graph.edges).not.toContainEqual(
        expect.objectContaining({
          from: outsideSource,
          to: { type: "file" as const, path: outsideDependency },
          raw: outsideDependency,
        }),
      );
      expect(rebuilt.graph.edges).toContainEqual(
        expect.objectContaining({
          from: normalize(sourcePath),
          to: { type: "file" as const, path: normalize(dependencyPath) },
        }),
      );
    } finally {
      accessSpy.mockRestore();
    }
  });

  it("loads unchanged incremental indexes from a project snapshot", async () => {
    const root = await mkTmpDir("dg-incremental-project-snapshot-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const snap = 1;\n`, "utf8");
    runGit(root, ["init"]);
    runGit(root, ["add", "foo.ts"]);
    runGit(root, ["commit", "-m", "initial"]);

    const initial = await buildProjectIndex(root, { threads: 2, cache: "disk" });
    await expect(fsp.stat(projectSnapshotPathFor(root))).resolves.toBeTruthy();
    const persistedSnapshot = await readProjectSnapshot(projectSnapshotPathFor(root));
    expect(persistedSnapshot.fileSignatures).toMatchObject({
      "foo.ts": expect.objectContaining({
        sig: expect.any(String),
      }),
    });

    const manifestBefore = await fsp.readFile(manifestPathFor(root), "utf8");
    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    const signatureSpy = vi.spyOn(buildCache, "fileSignature");
    try {
      const incremental = await buildProjectIndexIncremental(root, {
        threads: 2,
        cache: "disk",
      });

      expect(prepSpy).not.toHaveBeenCalled();
      expect(signatureSpy).not.toHaveBeenCalled();
      expect(await fsp.readFile(manifestPathFor(root), "utf8")).toBe(manifestBefore);
      const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
      expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
      // Compare sig/gitSig identity only: `cacheSig` is an optional strengthening field whose
      // presence depends on which internal reuse path populated the entry (fresh computation
      // vs. disk-manifest-derived reuse), not a guarantee both builds must expose identically.
      const toIdentity = (entries: [string, { sig: string; gitSig?: string }][]) =>
        entries.map(([file, entry]) => [file, { sig: entry.sig, gitSig: entry.gitSig }]);
      expect(toIdentity([...(incremental.manifestEntries?.entries() ?? [])])).toEqual(
        toIdentity([...(initial.manifestEntries?.entries() ?? [])]),
      );
    } finally {
      prepSpy.mockRestore();
      signatureSpy.mockRestore();
    }
  });

  it("loads unchanged project snapshots when a build report is requested", async () => {
    const root = await mkTmpDir("dg-incremental-project-snapshot-report-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const reportedSnap = 1;\n`, "utf8");

    const initialReport: BuildReport = { timings: {} };
    await buildProjectIndex(root, { threads: 2, cache: "disk", report: initialReport });
    const snapshotPath = projectSnapshotPathFor(root);
    await expect(fsp.stat(snapshotPath)).resolves.toBeTruthy();
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      analysis?: {
        backend?: unknown;
        label?: unknown;
      };
      analysisReport?: {
        backend?: unknown;
      };
    };
    expect(typeof snapshot.analysis?.backend).toBe("string");
    expect(typeof snapshot.analysis?.label).toBe("string");
    expect(snapshot.analysisReport?.backend).toBeDefined();

    const report: BuildReport = { timings: {} };
    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    try {
      const incremental = await buildProjectIndexIncremental(root, {
        threads: 2,
        cache: "disk",
        report,
      });

      expect(prepSpy).not.toHaveBeenCalled();
      expect(incremental.buildReport).toBe(report);
      expect(incremental.analysis?.backend).toBe(snapshot.analysis?.backend);
      expect(incremental.analysis?.label).toBe(snapshot.analysis?.label);
      expect(report.backend).toEqual(snapshot.analysisReport?.backend);
      const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
      expect(moduleIndex?.locals.some((local) => local.localName === "reportedSnap")).toBe(true);
    } finally {
      prepSpy.mockRestore();
    }
  });

  it("reuses an unchanged session index without reparsing or redoing metadata discovery", async () => {
    const root = await mkTmpDir("dg-incremental-project-scope-report-");
    const firstPath = path.join(root, "first.ts");
    const secondPath = path.join(root, "second.ts");
    await fsp.writeFile(firstPath, "export const first = 1;\n", "utf8");
    await fsp.writeFile(secondPath, "export const second = 2;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk", threads: 2 });

    const report: BuildReport = { timings: {} };
    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    const discoverSpy = vi.spyOn(projectFilesModule, "discoverProjectFiles");
    try {
      const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 2, report } });
      const { index: incremental } = await session.loadProject({ symbolGraph: "skip" });

      expect(prepSpy).not.toHaveBeenCalled();
      expect(discoverSpy).not.toHaveBeenCalled();
      expect(report.files?.total).toBe(2);
      expect(report.files?.changed).toBe(0);
      expect(report.files?.cached).toBe(2);
      expect(incremental.byFile.has(fileIdentityKey(normalize(firstPath)))).toBe(true);
      expect(incremental.byFile.has(fileIdentityKey(normalize(secondPath)))).toBe(true);
    } finally {
      prepSpy.mockRestore();
      discoverSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back when the project snapshot payload is malformed", async () => {
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const snap = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    snapshot.modules = [{}];
    await writeProjectSnapshot(snapshotPath, snapshot);

    const report: BuildReport = { timings: {} };
    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      report,
    });
    expect(report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json"))).toBe(
      true,
    );

    const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
    expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
  });
  it.each([
    ["array", []],
    ["primitive string", "corrupt"],
    ["primitive null", null],
  ])("reports a malformed %s project snapshot as corruption", async (_description, corruptedPayload) => {
    const root = await mkTmpDir("dg-project-snapshot-structural-corruption-");
    const filePath = path.join(root, "entry.ts");
    await fsp.writeFile(filePath, "export const projectSnapshot = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    await writeProjectSnapshot(projectSnapshotPathFor(root), corruptedPayload);
    const manifest = await readManifest(root);
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadProjectIndexSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        manifest,
        report,
      );

      expect(loaded).toBeNull();
      expect(
        report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json")),
      ).toBe(true);
      expect(warnSpy.mock.calls.flat().join(" ")).toContain("Corrupt cache artifact");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports a project snapshot implementation fingerprint mismatch as invalidation", async () => {
    const root = await mkTmpDir("dg-project-snapshot-identity-mismatch-");
    const filePath = path.join(root, "entry.ts");
    await fsp.writeFile(filePath, "export const projectSnapshot = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });

    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    snapshot.implementationFingerprint = "0".repeat(64);
    await writeProjectSnapshot(snapshotPath, snapshot);
    const manifest = await readManifest(root);
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadProjectIndexSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        manifest,
        report,
      );

      expect(loaded).toBeNull();
      expect(report.manifest?.corruptions).toBeUndefined();
      expect(debugSpy.mock.calls.flat().join(" ")).toContain("Cache artifact invalidated");
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("Corrupt cache artifact");
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it.each([
    ["array", []],
    ["primitive string", "corrupt"],
    ["primitive null", null],
  ])("reports a malformed %s bloom sidecar as corruption", async (_description, corruptedPayload) => {
    const root = await mkTmpDir("dg-bloom-sidecar-structural-corruption-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const bloomSnapshot = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1, useBloomFilters: true });

    await writeProjectSnapshot(path.join(cacheFolder(root), "bloom-filters.json"), corruptedPayload);
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await buildCache.tryLoadPersistedBloomFilters(root, { cache: "disk", logLevel: "debug" }, report);

      expect(report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("bloom-filters.json"))).toBe(true);
      expect(warnSpy.mock.calls.flat().join(" ")).toContain("Corrupt cache artifact");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports a bloom sidecar implementation fingerprint mismatch as invalidation", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-bloom-sidecar-identity-mismatch-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const bloomSnapshot = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1, useBloomFilters: true });

    const sidecarPath = path.join(cacheFolder(root), "bloom-filters.json");
    const sidecar = await readProjectSnapshot(sidecarPath);
    sidecar.implementationFingerprint = "0".repeat(64);
    await writeProjectSnapshot(sidecarPath, sidecar);
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      await buildCache.tryLoadPersistedBloomFilters(root, { cache: "disk", logLevel: "debug" }, report);

      expect(report.manifest?.corruptions).toBeUndefined();
      expect(debugSpy.mock.calls.flat().join(" ")).toContain("Cache artifact invalidated");
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("Corrupt cache artifact");
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  /** A project with one function, its disk-cached index, and the detailed sidecar written for them. */
  async function writeDetailedSidecarFixture(prefix: string): Promise<{ root: string; index: ProjectIndex }> {
    const root = await mkTmpDir(prefix);
    await fsp.writeFile(path.join(root, "entry.ts"), "export function detailedSnapshot() { return 1; }\n", "utf8");
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const graph = await buildSymbolGraphDetailed(index);
    await buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, graph);
    return { root, index };
  }

  it.each([
    ["a JSON array", "[]"],
    ["a JSON string", '"corrupt"'],
    ["JSON null", "null"],
    ["an empty file", ""],
  ])("reports %s in place of the detailed symbol graph sidecar as corruption", async (_description, content) => {
    const { root, index } = await writeDetailedSidecarFixture("dg-detailed-sidecar-structural-corruption-");
    await fsp.writeFile(detailedSidecarPath(root), content, "utf8");
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        index,
        report,
      );

      expect(loaded).toBeNull();
      expect(
        report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith(DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME)),
      ).toBe(true);
      expect(warnSpy.mock.calls.flat().join(" ")).toContain("Corrupt cache artifact");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports a detailed symbol graph sidecar header that does not describe a graph as corruption", async () => {
    const { root, index } = await writeDetailedSidecarFixture("dg-detailed-sidecar-header-corruption-");
    await patchDetailedSidecarHeader(detailedSidecarPath(root), { counts: "many" });
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        index,
        report,
      );

      expect(loaded).toBeNull();
      expect(report.manifest?.corruptions).toHaveLength(1);
      expect(warnSpy.mock.calls.flat().join(" ")).toContain("Corrupt cache artifact");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports a detailed symbol graph implementation fingerprint mismatch as invalidation", async () => {
    const { root, index } = await writeDetailedSidecarFixture("dg-detailed-sidecar-identity-mismatch-");
    await patchDetailedSidecarHeader(detailedSidecarPath(root), { implementationFingerprint: "0".repeat(64) });
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        index,
        report,
      );

      expect(loaded).toBeNull();
      expect(report.manifest?.corruptions).toBeUndefined();
      expect(debugSpy.mock.calls.flat().join(" ")).toContain("Cache artifact invalidated");
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("Corrupt cache artifact");
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("rejects a previous-version detailed symbol graph sidecar as invalidation, not corruption", async () => {
    const { root, index } = await writeDetailedSidecarFixture("dg-detailed-sidecar-previous-version-");
    const sidecarPath = detailedSidecarPath(root);
    await patchDetailedSidecarHeader(sidecarPath, { version: DETAILED_SYMBOL_GRAPH_SNAPSHOT_VERSION - 1 });
    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        index,
        report,
      );

      expect(loaded).toBeNull();
      expect(report.manifest?.corruptions).toBeUndefined();
      expect(debugSpy.mock.calls.flat().join(" ")).toContain("Cache artifact invalidated");
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("Corrupt cache artifact");
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }

    // Recovery persists the current schema again instead of leaving the stale version behind.
    const rebuilt = await buildSymbolGraphDetailed(index);
    await buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, rebuilt);
    expect((await readDetailedSidecarHeader(sidecarPath)).version).toBe(DETAILED_SYMBOL_GRAPH_SNAPSHOT_VERSION);
  });

  describe("with a graph whose text passes the string limit", () => {
    /** The JSON text of the nodes, edges, and aliases: what the persisted graph was once built as, in one string. */
    function wholeGraphText(graph: SymbolGraph): string {
      const descriptor: unknown = Object.getOwnPropertyDescriptor(graph, "nodeAliases")?.value;
      const nodeAliases = descriptor instanceof Map ? [...descriptor.entries()] : [];
      return JSON.stringify({ nodes: [...graph.nodes.values()], edges: graph.edges, nodeAliases });
    }

    async function createOverloadedProject(): Promise<string> {
      const root = path.join(
        await mkTmpDir("dg-detailed-overloaded-"),
        "a-deliberately-long-directory-name",
        "project",
      );
      await fsp.mkdir(root, { recursive: true });
      await fsp.writeFile(
        path.join(root, "entry.ts"),
        [
          "export function overloaded(a: string): string;",
          "export function overloaded(a: number): number;",
          "export function overloaded(a: unknown): unknown { return a; }",
          "export function first() { return overloaded('x'); }",
          "export function second() { return overloaded(2) + first(); }",
          "",
        ].join("\n"),
        "utf8",
      );
      return root;
    }

    /** Forty functions in a chain: tens of kilobytes of JSON text for their nodes and call edges. */
    async function createChainProject(): Promise<string> {
      const root = await mkTmpDir("dg-detailed-chain-");
      const links = 40;
      await fsp.writeFile(
        path.join(root, "chain.ts"),
        Array.from({ length: links }, (_, index) =>
          index + 1 < links
            ? `export function link${index}() { return link${index + 1}(); }`
            : `export function link${index}() { return 1; }`,
        ).join("\n"),
        "utf8",
      );
      return root;
    }

    it("persists and reloads a graph whose JSON text passes the string limit", async () => {
      const root = await createChainProject();
      const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const limitChars = 4_000;
      // A repository with millions of edges passes V8's string limit with the nodes and edges alone. Here the
      // limit falls far below the text of this graph, so a sidecar written as JSON text cannot be built.
      expect(wholeGraphText(graph).length).toBeGreaterThan(limitChars * 3);

      const limit = limitJsonStringLength(limitChars);
      try {
        await buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, graph);
        const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index);

        if (!loaded) throw new Error("the detailed symbol graph was not persisted under the string limit");
        expect([...loaded.nodes]).toEqual([...graph.nodes]);
        expect(loaded.edges).toEqual(graph.edges);
      } finally {
        limit.mockRestore();
      }
    });

    it("persists node aliases and call sites exactly", async () => {
      useTypeScriptEngine("snapshot files");
      const root = await createOverloadedProject();
      const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const aliases = Object.getOwnPropertyDescriptor(graph, "nodeAliases")?.value;
      expect(aliases).toBeInstanceOf(Map);
      await buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, graph);

      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index);

      if (!loaded) throw new Error("the detailed symbol graph was not persisted");
      expect(Object.getOwnPropertyDescriptor(loaded, "nodeAliases")?.value).toEqual(aliases);
      expect([...loaded.nodes]).toEqual([...graph.nodes]);
      expect(loaded.edges).toEqual(graph.edges);
      expect(loaded.edges.some((edge) => edge.site !== undefined)).toBe(true);
    });

    it("leaves no cache instead of failing when not even the header text can be built", async () => {
      const root = await createOverloadedProject();
      const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const limit = limitJsonStringLength(200);
      try {
        await expect(
          buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, graph),
        ).resolves.toBeUndefined();
      } finally {
        limit.mockRestore();
      }

      await expect(fsp.stat(detailedSidecarPath(root))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(buildCache.tryLoadDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index)).resolves.toBeNull();
    });

    it("leaves no cache instead of failing when the sidecar cannot be published", async () => {
      const root = await createChainProject();
      const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const sidecarPath = detailedSidecarPath(root);
      const originalRename = fsp.rename.bind(fsp);
      const rename = vi.spyOn(fsp, "rename").mockImplementation(async (source, target) => {
        if (path.resolve(String(target)) === path.resolve(sidecarPath)) {
          throw Object.assign(new Error("injected publish failure"), { code: "EIO" });
        }
        await originalRename(source, target);
      });
      try {
        await expect(
          buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index, graph),
        ).resolves.toBeUndefined();
      } finally {
        rename.mockRestore();
      }

      await expect(fsp.stat(sidecarPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(buildCache.tryLoadDetailedSymbolGraphSnapshot(root, { cache: "disk" }, index)).resolves.toBeNull();
    });
  });

  it("rejects a detailed symbol graph sidecar built from stale input after a signature change", async () => {
    useTypeScriptEngine("a call with too many arguments");
    const root = await mkTmpDir("dg-detailed-sidecar-stale-input-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(
      entryPath,
      [
        "export class Box {",
        "  target(value = 1) { return value; }",
        "  zeroArgCaller() { return this.target(); }",
        "  oneArgCaller() { return this.target(1); }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const staleIndex = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const staleGraph = await buildSymbolGraphDetailed(staleIndex);
    const targetId = `${normalize(entryPath)}::target`;
    expect(detailedCallTargets(staleGraph, "zeroArgCaller")).toContain(targetId);
    await buildCache.writeDetailedSymbolGraphSnapshot(root, { cache: "disk" }, staleIndex, staleGraph);

    // Removing the default invalidates the persisted zero-argument edge. The sidecar on disk
    // predates the change and must be rejected against the rebuilt index.
    await fsp.writeFile(
      entryPath,
      [
        "export class Box {",
        "  target(value: number) { return value; }",
        "  zeroArgCaller() { return this.target(); }",
        "  oneArgCaller() { return this.target(1); }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const freshIndex = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
    expect(freshIndex.projectSnapshotIdentity).not.toBe(staleIndex.projectSnapshotIdentity);

    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      const loaded = await buildCache.tryLoadDetailedSymbolGraphSnapshot(
        root,
        { cache: "disk", logLevel: "debug" },
        freshIndex,
        report,
      );

      expect(loaded).toBeNull();
      expect(report.manifest?.corruptions).toBeUndefined();
      expect(debugSpy.mock.calls.flat().join(" ")).toContain("Cache artifact invalidated");
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("Corrupt cache artifact");
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }

    const freshGraph = await buildSymbolGraphDetailed(freshIndex);
    expect(detailedCallTargets(freshGraph, "zeroArgCaller")).not.toContain(targetId);
    expect(detailedCallTargets(freshGraph, "oneArgCaller")).toContain(targetId);
  });

  it("falls back when project snapshot symbol entries are malformed", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-symbol-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const snap = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      modules?: Array<{ locals?: unknown[]; file?: string }>;
    };
    embedSqliteModulesInSnapshot(root, snapshot);
    if (snapshot.modules?.[0]) snapshot.modules[0].locals = [{}];
    await writeProjectSnapshot(snapshotPath, snapshot);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
    expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
  });

  it("falls back when project snapshot imports or exports are malformed", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-bindings-");
    const depPath = path.join(root, "dep.ts");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(depPath, `export const dep = 1;\n`, "utf8");
    await fsp.writeFile(filePath, `import { dep } from "./dep";\nexport const snap = dep;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      modules?: Array<{ file?: string; imports?: unknown[]; exports?: unknown[] }>;
    };
    embedSqliteModulesInSnapshot(root, snapshot);
    const moduleSnapshot = snapshot.modules?.find((moduleIndex) => moduleIndex.file === "foo.ts");
    if (moduleSnapshot) {
      moduleSnapshot.imports = [{}];
      moduleSnapshot.exports = [{}];
    }
    await writeProjectSnapshot(snapshotPath, snapshot);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
    expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
  });

  it("rejects project snapshot import bindings with malformed token ranges", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-binding-ranges-");
    const depPath = path.join(root, "dep.ts");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(depPath, `export const dep = 1;\n`, "utf8");
    await fsp.writeFile(filePath, `import { dep as renamed } from "./dep";\nexport const snap = renamed;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      modules?: Array<{ file?: string; imports?: unknown[] }>;
    };
    embedSqliteModulesInSnapshot(root, snapshot);
    const moduleSnapshot = snapshot.modules?.find((moduleIndex) => moduleIndex.file === "foo.ts");
    if (!moduleSnapshot) throw new Error("expected foo.ts snapshot module");
    // `importedRange` stays well-formed; only `localRange` is malformed, so rejection
    // must come from the new range validation rather than a generic binding failure.
    moduleSnapshot.imports = [
      {
        kind: "named",
        local: "renamed",
        imported: "dep",
        from: "./dep",
        importedRange: { start: { line: 1, column: 8 }, end: { line: 1, column: 11 } },
        localRange: { start: { line: 1 }, end: { line: 1, column: 11 } },
      },
    ];
    await writeProjectSnapshot(snapshotPath, snapshot);

    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const incremental = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk", report });
      expect(
        report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json")),
      ).toBe(true);
      const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
      expect(moduleIndex?.imports.some((binding) => binding.kind === "named" && binding.local === "renamed")).toBe(
        true,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects disk module cache entries with malformed token ranges", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-module-cache-binding-range-");
    const depPath = path.join(root, "dep.ts");
    const filePath = path.join(root, "entry.ts");
    await fsp.writeFile(depPath, `export const dep = 1;\n`, "utf8");
    await fsp.writeFile(filePath, `import { dep } from "./dep";\nexport const snap = dep;\n`, "utf8");

    await buildProjectIndex(root, { threads: 1, cache: "disk" });
    const normalizedFile = normalize(path.resolve(filePath));
    const sig = readModuleCacheSignature(root, filePath);
    if (!sig) throw new Error("missing disk module cache signature");
    // Control read proves the signature/version/path wiring, so the later null is the
    // range guard rejecting the payload rather than an unrelated cache miss.
    expect(await tryLoadFromCache(root, normalizedFile, sig, { cache: "disk" })).not.toBeNull();

    buildCache.closeDiskCacheDatabase(root, { cache: "disk" });
    const db = new DatabaseSync(diskCacheDbPathFor(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, filePath)) as {
        payload: Uint8Array;
      };
      const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
        imports: Array<Record<string, unknown>>;
      };
      if (!parsed.imports[0]) throw new Error("expected a cached import binding");
      parsed.imports[0].localRange = { start: { line: 1 }, end: { line: 1, column: 11 } };
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(parsed)),
        cacheFile(root, filePath),
      );
    } finally {
      db.close();
    }

    expect(await tryLoadFromCache(root, normalizedFile, sig, { cache: "disk" })).toBeNull();
  });

  it.each(["star", "named"] as const)(
    "rejects malformed JVM package completeness in a %s module binding",
    async (kind) => {
      useTypeScriptEngine("snapshot files");
      const root = await mkTmpDir("cg-jvm-package-completeness-row-");
      const declaration = path.join(root, "Only.kt");
      const consumer = path.join(root, "Use.kt");
      const imported = kind === "star" ? "*" : "select";
      const call = "fun use() = select(1)";
      await fsp.writeFile(declaration, "package p\n\nfun select(x: Int) = x\n");
      await fsp.writeFile(consumer, `package app\nimport p.${imported}\n${call}\n`);
      const options = { cache: "disk", threads: 1 } as const;
      await buildProjectIndexFromFiles(root, [declaration, consumer], options);
      const sig = readModuleCacheSignature(root, consumer);
      if (!sig) throw new Error("expected cached JVM importer");
      expect(await tryLoadFromCache(root, normalize(consumer), sig, options)).not.toBeNull();
      buildCache.closeDiskCacheDatabase(root, options);
      const db = new DatabaseSync(diskCacheDbPathFor(root));
      try {
        const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, consumer)) as {
          payload: Uint8Array;
        };
        const module = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
          imports: Array<Record<string, unknown>>;
        };
        if (!module.imports[0]) throw new Error("expected JVM binding");
        module.imports[0].jvmPackageIncomplete = "false";
        db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
          brotliCompressSync(JSON.stringify(module)),
          cacheFile(root, consumer),
        );
      } finally {
        db.close();
      }
      expect(await tryLoadFromCache(root, normalize(consumer), sig, options)).toBeNull();
      const rebuilt = await buildProjectIndexFromFiles(root, [declaration, consumer], options);
      const result = await goToDefinition(rebuilt, { file: consumer, line: 3, column: call.indexOf("select") + 1 });
      expect(result.status).toBe("ok");
      if (result.status === "ok") expect(result.definition.file).toBe(normalize(declaration));
    },
  );

  it.each(["star", "named"] as const)(
    "rejects malformed JVM package completeness in a %s snapshot binding",
    async (kind) => {
      useTypeScriptEngine("snapshot files");
      const root = await mkTmpDir("cg-jvm-package-completeness-snapshot-");
      const declaration = path.join(root, "Only.kt");
      const consumer = path.join(root, "Use.kt");
      const imported = kind === "star" ? "*" : "select";
      const call = "fun use() = select(1)";
      await fsp.writeFile(declaration, "package p\n\nfun select(x: Int) = x\n");
      await fsp.writeFile(consumer, `package app\nimport p.${imported}\n${call}\n`);
      const options = { cache: "disk", threads: 1 } as const;
      await buildProjectIndex(root, options);
      const snapshotPath = projectSnapshotPathFor(root);
      const snapshot = (await readProjectSnapshot(snapshotPath)) as {
        modules?: Array<{ file?: string; imports?: Array<Record<string, unknown>> }>;
      };
      embedSqliteModulesInSnapshot(root, snapshot);
      const binding = snapshot.modules?.find((module) => module.file === "Use.kt")?.imports?.[0];
      if (!binding) throw new Error("expected snapshot JVM importer");
      binding.jvmPackageIncomplete = "false";
      await writeProjectSnapshot(snapshotPath, snapshot);
      const report: BuildReport = { timings: {} };
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const rebuilt = await buildProjectIndexIncremental(root, { ...options, report });
        expect(
          report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json")),
        ).toBe(true);
        const result = await goToDefinition(rebuilt, { file: consumer, line: 3, column: call.indexOf("select") + 1 });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(normalize(declaration));
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it("rebuilds module rows missing or corrupting indexed callable identity", async () => {
    useTypeScriptEngine("module rows");
    for (const damage of ["missing", "malformed"] as const) {
      const root = await mkTmpDir("dg-callable-identity-row-");
      const file = path.join(root, "entry.ts");
      const source = [
        "export function pick(x: number): number;",
        "export function pick(x: number, y: number): number;",
        "export function pick(x: number, y?: number) { return x; }",
        "export namespace Other { export function pick(x: number, y: number) { return x; } }",
        "export const answer = pick(1, 2);",
        "export const decoy = Other.pick(1, 2);",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const signature = readModuleCacheSignature(root, file);
      if (!signature) throw new Error("expected cached callable module");
      const normalizedFile = normalize(path.resolve(file));
      expect(await tryLoadFromCache(root, normalizedFile, signature, { cache: "disk" })).not.toBeNull();
      buildCache.closeDiskCacheDatabase(root, { cache: "disk" });
      const db = new DatabaseSync(diskCacheDbPathFor(root));
      try {
        const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, file)) as {
          payload: Uint8Array;
        };
        const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
          locals: Array<{ localName: string; callable?: unknown }>;
        };
        const pick = parsed.locals.find((local) => local.localName === "pick");
        if (!pick) throw new Error("expected callable in cached module");
        if (damage === "missing") delete pick.callable;
        else pick.callable = { key: "bad", owner: "module", kind: "function", arity: { minArgs: -1, maxArgs: 1 } };
        db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
          brotliCompressSync(JSON.stringify(parsed)),
          cacheFile(root, file),
        );
      } finally {
        db.close();
      }
      expect(await tryLoadFromCache(root, normalizedFile, signature, { cache: "disk" })).toBeNull();
      const rebuilt = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const result = await goToDefinition(rebuilt, {
        file,
        line: 5,
        column: source.split("\n")[4]!.indexOf("pick") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.definition.range.start.line).toBe(3);
        expect(result.definition.localName).toBe("pick");
      }
      const decoy = await goToDefinition(rebuilt, {
        file,
        line: 6,
        column: source.split("\n")[5]!.lastIndexOf("pick") + 1,
      });
      expect(decoy.status).toBe("ok");
      if (decoy.status === "ok") {
        expect(decoy.definition.range.start.line).toBe(4);
        expect(decoy.definition.localName).toBe("pick");
      }
    }
  });

  it("rebuilds module rows with a malformed Java package-private flag", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-java-package-private-row-");
    const hidden = path.join(root, "p", "Hidden.java");
    const use = path.join(root, "q", "Use.java");
    await fsp.mkdir(path.dirname(hidden), { recursive: true });
    await fsp.mkdir(path.dirname(use), { recursive: true });
    await fsp.writeFile(hidden, "package p;\nclass Hidden {}\n", "utf8");
    await fsp.writeFile(path.join(root, "p", "Open.java"), "package p;\npublic class Open {}\n", "utf8");
    const useLine = "class Use { Hidden h; Open o; }";
    await fsp.writeFile(use, `package q;\nimport p.*;\n${useLine}\n`, "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const signature = readModuleCacheSignature(root, hidden);
    if (!signature) throw new Error("expected cached Java module");
    const normalizedFile = normalize(path.resolve(hidden));
    buildCache.closeDiskCacheDatabase(root, { cache: "disk" });
    const db = new DatabaseSync(diskCacheDbPathFor(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, hidden)) as {
        payload: Uint8Array;
      };
      const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
        locals: Array<{ localName: string; javaPackagePrivate?: unknown }>;
      };
      const local = parsed.locals.find((entry) => entry.localName === "Hidden");
      if (!local) throw new Error("expected Hidden in cached module");
      expect(local.javaPackagePrivate).toBe(true);
      local.javaPackagePrivate = "yes";
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(parsed)),
        cacheFile(root, hidden),
      );
    } finally {
      db.close();
    }
    expect(await tryLoadFromCache(root, normalizedFile, signature, { cache: "disk" })).toBeNull();
    const rebuilt = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const hiddenUse = await goToDefinition(rebuilt, { file: use, line: 3, column: useLine.indexOf("Hidden") + 1 });
    expect(hiddenUse.status).toBe("not_found");
    const openUse = await goToDefinition(rebuilt, { file: use, line: 3, column: useLine.indexOf("Open") + 1 });
    expect(openUse.status === "ok" && path.basename(openUse.definition.file)).toBe("Open.java");
  });

  it("rebuilds module rows with a malformed type-parameter flag", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-type-parameter-row-");
    const main = path.join(root, "Main.kt");
    await fsp.mkdir(path.join(root, "lib"), { recursive: true });
    await fsp.writeFile(path.join(root, "lib", "T.kt"), "package lib\nclass T { fun hello() = 1 }\n", "utf8");
    const useLine = "fun use() { val t = T(); t.hello() }";
    await fsp.writeFile(main, `import lib.T\n\nfun <T> f(x: T) = x\n${useLine}\n`, "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const signature = readModuleCacheSignature(root, main);
    if (!signature) throw new Error("expected cached Kotlin module");
    const normalizedFile = normalize(path.resolve(main));
    buildCache.closeDiskCacheDatabase(root, { cache: "disk" });
    const db = new DatabaseSync(diskCacheDbPathFor(root));
    try {
      const row = db.prepare("SELECT payload FROM module_cache WHERE file = ?").get(cacheFile(root, main)) as {
        payload: Uint8Array;
      };
      const parsed = JSON.parse(brotliDecompressSync(row.payload).toString("utf8")) as {
        locals: Array<{ localName: string; kind: string; typeParameter?: unknown }>;
      };
      const local = parsed.locals.find((entry) => entry.localName === "T" && entry.kind === "type");
      if (!local) throw new Error("expected the type parameter in the cached module");
      expect(local.typeParameter).toBe(true);
      local.typeParameter = "yes";
      db.prepare("UPDATE module_cache SET payload = ? WHERE file = ?").run(
        brotliCompressSync(JSON.stringify(parsed)),
        cacheFile(root, main),
      );
    } finally {
      db.close();
    }
    expect(await tryLoadFromCache(root, normalizedFile, signature, { cache: "disk" })).toBeNull();
    const rebuilt = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const member = await goToDefinition(rebuilt, { file: main, line: 4, column: useLine.lastIndexOf("hello") + 1 });
    expect(member.status === "ok" && path.basename(member.definition.file)).toBe("T.kt");
  });

  it("rejects a project snapshot with a malformed type-parameter flag", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-type-parameter-snapshot-");
    const main = path.join(root, "Main.kt");
    await fsp.mkdir(path.join(root, "lib"), { recursive: true });
    await fsp.writeFile(path.join(root, "lib", "T.kt"), "package lib\nclass T { fun hello() = 1 }\n", "utf8");
    const useLine = "fun use() { val t = T(); t.hello() }";
    await fsp.writeFile(main, `import lib.T\n\nfun <T> f(x: T) = x\n${useLine}\n`, "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    embedSqliteModulesInSnapshot(root, snapshot);
    const modules = snapshot.modules as Array<{ locals: Array<{ localName: string; typeParameter?: unknown }> }>;
    const parameter = modules.flatMap((module) => module.locals).find((local) => local.typeParameter === true);
    if (!parameter) throw new Error("expected the type parameter in the project snapshot");
    parameter.typeParameter = "yes";
    await writeProjectSnapshot(snapshotPath, snapshot);

    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report });
      expect(
        report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json")),
      ).toBe(true);
      const member = await goToDefinition(rebuilt, { file: main, line: 4, column: useLine.lastIndexOf("hello") + 1 });
      expect(member.status === "ok" && path.basename(member.definition.file)).toBe("T.kt");
    } finally {
      warnSpy.mockRestore();
    }
  });
  it("rejects a project snapshot missing indexed callable identity", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-callable-identity-snapshot-");
    const file = path.join(root, "entry.ts");
    await fsp.writeFile(
      file,
      "export function pick(x: number) { return x; }\nexport const answer = pick(1);\n",
      "utf8",
    );
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    embedSqliteModulesInSnapshot(root, snapshot);
    const modules = snapshot.modules as Array<{ locals: Array<{ localName: string; callable?: unknown }> }>;
    const pick = modules.flatMap((module) => module.locals).find((local) => local.localName === "pick");
    if (!pick) throw new Error("expected callable in project snapshot");
    delete pick.callable;
    await writeProjectSnapshot(snapshotPath, snapshot);

    const report: BuildReport = { timings: {} };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, report });
      expect(
        report.manifest?.corruptions?.some((entry) => entry.artifact.endsWith("project-index-snapshot.json")),
      ).toBe(true);
      const result = await goToDefinition(rebuilt, { file, line: 2, column: 23 });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.definition.localName).toBe("pick");
        expect(result.definition.range.start.line).toBe(1);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("falls back when project snapshot metadata fields are malformed", async () => {
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-metadata-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const snap = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    snapshot.projectRoot = 1;
    snapshot.projectFiles = [{}];
    await writeProjectSnapshot(snapshotPath, snapshot);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
    expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
  });

  it("falls back when project snapshot graph edges are malformed", async () => {
    const root = await mkTmpDir("dg-incremental-bad-project-snapshot-edge-");
    const filePath = path.join(root, "foo.ts");
    await fsp.writeFile(filePath, `export const snap = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = await readProjectSnapshot(snapshotPath);
    snapshot.graph = { nodes: [normalize(filePath)], edges: [{ from: normalize(filePath), to: {} }] };
    await writeProjectSnapshot(snapshotPath, snapshot);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    const moduleIndex = incremental.byFile.get(fileIdentityKey(normalize(filePath)));
    expect(moduleIndex?.locals.some((local) => local.localName === "snap")).toBe(true);
  });
  it("drops manifest edges for deleted files during incremental builds", async () => {
    const root = await mkTmpDir("dg-incremental-delete-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `export const b = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    await fsp.unlink(aPath);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const manifestAfter = await readManifest(root);

    expect(manifestAfter.files[normalize(aPath)]).toBeUndefined();
    const aEdges = incremental.graph.edges.filter((edge) => edge.from === normalize(aPath));
    expect(aEdges).toEqual([]);
  });

  it("recomputes unchanged importers when a referenced dependency is deleted", async () => {
    const root = await mkTmpDir("dg-incremental-deleted-dependency-");
    const mainPath = path.join(root, "main.ts");
    const utilPath = path.join(root, "util.ts");

    await fsp.writeFile(mainPath, `import { helper } from "./util";\nexport const run = () => helper();\n`, "utf8");
    await fsp.writeFile(utilPath, `export function helper() { return 1; }\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    await fsp.unlink(utilPath);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const manifestAfter = await readManifest(root);
    const normalizedMain = normalize(mainPath);
    const normalizedUtil = normalize(utilPath);

    expect(manifestAfter.files[normalizedUtil]).toBeUndefined();
    expect(incremental.graph.nodes.has(normalizedUtil)).toBe(false);
    expect(
      incremental.graph.edges.some(
        (edge) => edge.from === normalizedMain && edge.to.type === "file" && edge.to.path === normalizedUtil,
      ),
    ).toBe(false);

    const mainModule = incremental.byFile.get(fileIdentityKey(normalizedMain));
    expect(mainModule).toBeDefined();
    expect(mainModule?.imports.some((imp) => typeof imp.resolved === "string" && imp.resolved === normalizedUtil)).toBe(
      false,
    );
  });

  it("persists an empty manifest when incremental rebuild deletes the last tracked file", async () => {
    const root = await mkTmpDir("dg-incremental-empty-after-delete-");
    const onlyPath = path.join(root, "only.ts");

    await fsp.writeFile(onlyPath, `export const value = 1;\n`, "utf8");
    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    await fsp.unlink(onlyPath);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });
    const manifestAfter = await readManifest(root);

    expect(incremental.graph.nodes.size).toBe(0);
    expect(incremental.graph.edges).toEqual([]);
    expect(Object.keys(manifestAfter.files)).toEqual([]);
  });

  it("updates only explicit files in incremental builds", async () => {
    const root = await mkTmpDir("dg-incremental-explicit-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");
    const cPath = path.join(root, "c.ts");
    const dPath = path.join(root, "d.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `export const b = 1;\n`, "utf8");
    await fsp.writeFile(cPath, `import './d';\n`, "utf8");
    await fsp.writeFile(dPath, `export const d = 1;\n`, "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk" });
    const manifestBefore = await readManifest(root);
    const cEntryBefore = manifestBefore.files[normalize(cPath)];

    await fsp.writeFile(aPath, `import './d';\n`, "utf8");

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      files: [aPath],
    });
    const manifestAfter = await readManifest(root);

    expect(manifestAfter.files[normalize(cPath)].edges).toEqual(cEntryBefore.edges);
    const cEdges = incremental.graph.edges.filter((edge) => edge.from === normalize(cPath));
    expect(cEdges).toEqual(cEntryBefore.edges);
  });

  it("rejects explicit incremental files outside the project root", async () => {
    const root = await createTempProjectRoot("dg-incremental-explicit-root-", [
      { path: "inside.ts", contents: "export const inside = 1;\n" },
    ]);
    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    await expect(
      buildProjectIndexIncremental(root, {
        threads: 2,
        cache: "disk",
        files: [path.resolve("README.md")],
      }),
    ).rejects.toThrow(/outside project root/);
  });

  it("drops out-of-root manifest entries during incremental reuse", async () => {
    const root = await mkTmpDir("dg-incremental-manifest-sanitize-");
    const insideFile = path.join(root, "inside.ts");
    const outsideFile = path.join(os.tmpdir(), `dg-outside-${Date.now()}.ts`);

    await fsp.writeFile(insideFile, `export const inside = 1;\n`, "utf8");
    await fsp.writeFile(outsideFile, `export const outside = 1;\n`, "utf8");
    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    const manifest = await readManifest(root);
    manifest.files[normalize(outsideFile)] = {
      sig: "synthetic",
      edges: [],
    };
    await fsp.writeFile(path.join(cacheFolder(root), "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    try {
      const incremental = await buildProjectIndexIncremental(root, {
        threads: 2,
        cache: "disk",
      });
      const manifestAfter = await readManifest(root);

      expect(incremental.byFile.has(fileIdentityKey(normalize(outsideFile)))).toBe(false);
      expect([...incremental.graph.nodes].includes(normalize(outsideFile))).toBe(false);
      expect(Object.keys(manifestAfter.files)).not.toContain(normalize(outsideFile));
    } finally {
      await fsp.rm(outsideFile, { force: true });
    }
  });

  it("rebuilds when graph options change", async () => {
    const root = await mkTmpDir("dg-incremental-graph-opts-");
    await fsp.writeFile(path.join(root, "a.c"), "#include <b.h>\n", "utf8");
    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      graph: { resolutionHints: ["include"] },
    });

    expect(prepSpy).toHaveBeenCalled();
    prepSpy.mockRestore();
  });

  it("keeps cached imports and graph edges consistent when resolution hints are reordered", async () => {
    const root = await mkTmpDir("dg-resolution-hint-cache-");
    const mainPath = path.join(root, "main.ts");
    const oneFoo = path.join(root, "one", "foo.ts");
    const twoFoo = path.join(root, "two", "foo.ts");
    await fsp.mkdir(path.dirname(oneFoo), { recursive: true });
    await fsp.mkdir(path.dirname(twoFoo), { recursive: true });
    await fsp.writeFile(mainPath, `import { value } from "foo";\nexport { value };\n`, "utf8");
    await fsp.writeFile(oneFoo, "export const value = 1;\n", "utf8");
    await fsp.writeFile(twoFoo, "export const value = 2;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolutionHints: ["one", "two"] } });

    const refreshed = await buildProjectIndex(root, {
      cache: "disk",
      threads: 1,
      graph: { resolutionHints: ["two", "one"] },
    });

    const mainModule = moduleForPath(refreshed, mainPath);
    const resolvedImport = mainModule?.imports.find((imp) => imp.from === "foo")?.resolved;
    expect(resolvedImport).toBe(normalize(twoFoo));
    expect(refreshed.graph.edges.filter((edge) => edge.from === normalize(mainPath)).map((edge) => edge.to)).toEqual([
      { type: "file", path: normalize(twoFoo) },
    ]);
  });

  it("reuses cached module state when resolutionHints are unchanged after normalization", async () => {
    const root = await mkTmpDir("dg-resolution-hint-cache-stable-");
    const mainPath = path.join(root, "main.ts");
    const oneFoo = path.join(root, "one", "foo.ts");
    await fsp.mkdir(path.dirname(oneFoo), { recursive: true });
    await fsp.writeFile(mainPath, `import { value } from "foo";\nexport { value };\n`, "utf8");
    await fsp.writeFile(oneFoo, "export const value = 1;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolutionHints: ["one"] } });

    const report: BuildReport = { timings: {} };
    const reused = await buildProjectIndex(root, {
      cache: "disk",
      threads: 1,
      graph: { resolutionHints: [" one "] },
      report,
    });

    expect(report.files?.parsed).toBe(0);
    const mainModule = moduleForPath(reused, mainPath);
    expect(mainModule?.imports.find((imp) => imp.from === "foo")?.resolved).toBe(normalize(oneFoo));
  });

  it.each(["memory", "disk", "incremental"] as const)(
    "refreshes inherited TypeScript baseUrl and paths with %s caching",
    async (mode) => {
      if (mode !== "incremental") useTypeScriptEngine("parsed files");
      const root = await fsp.realpath(await mkTmpDir("dg-tsconfig-resolution-cache-"));
      const main = path.join(root, "app", "main.ts");
      const config = path.join(root, "resolver-options.json");
      const first = path.join(root, "one", "foo.ts");
      const second = path.join(root, "two", "foo.ts");
      const third = path.join(root, "two", "bar.ts");
      const decoy = path.join(root, "three", "foo.ts");
      const cache = mode === "incremental" ? "disk" : mode;
      const build = mode === "incremental" ? buildProjectIndexIncremental : buildProjectIndex;
      try {
        for (const file of [main, first, second, third, decoy])
          await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(main, 'import { value } from "target";\nexport function use() { return value(); }\n');
        // `three/foo.ts` is a same-named declaration that no `paths` entry reaches.
        for (const [file, result] of [
          [first, 1],
          [second, 2],
          [third, 3],
          [decoy, 4],
        ] as const) {
          await fsp.writeFile(file, `export function value() { return ${result}; }\n`);
        }
        await fsp.writeFile(path.join(root, "app", "tsconfig.json"), '{"extends":"../resolver-options.json"}');
        const update = async (baseUrl: string, target: string) =>
          await fsp.writeFile(config, JSON.stringify({ compilerOptions: { baseUrl, paths: { target: [target] } } }));
        const targets = (index: ProjectIndex) => ({
          imports: moduleForPath(index, main)?.imports.map((entry) => entry.resolved),
          edges: index.graph.edges.filter((edge) => edge.from === normalize(main)).map((edge) => edge.to),
        });
        const declarations = ["one/foo.ts", "two/foo.ts", "two/bar.ts", "three/foo.ts"];
        const probe = valueProbe("app/main.ts", declarations);
        await update("./one", "foo.ts");
        const seeded = await build(root, { cache, threads: 1 });
        expect(targets(seeded)).toEqual({
          imports: [normalize(first)],
          edges: [{ type: "file", path: normalize(first) }],
        });
        expect(await consumersLikeCold(root, seeded, probe)).toEqual(
          valueAnswers("app/main.ts", declarations, "one/foo.ts"),
        );
        for (const [baseUrl, target, expected, bound] of [
          ["./two", "foo.ts", second, "two/foo.ts"],
          ["./two", "bar.ts", third, "two/bar.ts"],
        ] as const) {
          await update(baseUrl, target);
          const rebuilt = await build(root, { cache, threads: 1 });
          expect(targets(rebuilt)).toEqual({
            imports: [normalize(expected)],
            edges: [{ type: "file", path: normalize(expected) }],
          });
          const answers = valueAnswers("app/main.ts", declarations, bound);
          expect(await consumersLikeCold(root, rebuilt, probe)).toEqual(answers);
          // A later process reads the disk cache alone.
          if (mode !== "memory") buildCache.clearMemoryCache();
          expect(await consumersLikeCold(root, await build(root, { cache, threads: 1 }), probe)).toEqual(answers);
        }
        const report: BuildReport = { timings: {} };
        await build(root, { cache, threads: 1, report });
        if (mode === "incremental") expect(report.files?.parsed).toBe(0);
        else expect(report.cache?.hits).toBe(5);
      } finally {
        buildCache.clearMemoryCache();
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["memory", "disk", "incremental"] as const)(
    "drops, restores, and loses the declaration of a tsconfig paths mapping with exact consumer answers like a cold build (%s)",
    async (mode) => {
      useTypeScriptEngine("a name without a mapping");
      const root = await fsp.realpath(await mkTmpDir("dg-tsconfig-mapping-cache-"));
      const cache = mode === "incremental" ? "disk" : mode;
      const build = mode === "incremental" ? buildProjectIndexIncremental : buildProjectIndex;
      const tsconfig = (mapped: boolean) =>
        JSON.stringify({ compilerOptions: { baseUrl: ".", ...(mapped ? { paths: { "@lib/*": ["lib/*"] } } : {}) } });
      const declaration = "export function value() { return 1; }\n";
      try {
        for (const [file, text] of Object.entries({
          "tsconfig.json": tsconfig(true),
          "app/main.ts": 'import { value } from "@lib/thing";\nexport function use() { return value(); }\n',
          "lib/thing.ts": declaration,
          // A same-named declaration that the mapping does not reach.
          "other/thing.ts": declaration,
        })) {
          await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
          await fsp.writeFile(path.join(root, file), text);
        }
        const both = ["lib/thing.ts", "other/thing.ts"];
        const steps = [
          { name: "seed", change: async () => {}, declarations: both, bound: "lib/thing.ts" },
          {
            name: "remove the mapping",
            change: () => fsp.writeFile(path.join(root, "tsconfig.json"), tsconfig(false)),
            declarations: both,
            bound: null,
          },
          {
            name: "restore the mapping",
            change: () => fsp.writeFile(path.join(root, "tsconfig.json"), tsconfig(true)),
            declarations: both,
            bound: "lib/thing.ts",
          },
          {
            name: "remove the mapping again",
            change: () => fsp.writeFile(path.join(root, "tsconfig.json"), tsconfig(false)),
            declarations: both,
            bound: null,
          },
          {
            name: "delete the declaration while the mapping is removed",
            change: () => fsp.writeFile(path.join(root, "lib/thing.ts"), "export function other() { return 2; }\n"),
            declarations: ["other/thing.ts"],
            bound: null,
          },
          {
            name: "restore the mapping while the declaration is gone",
            change: () => fsp.writeFile(path.join(root, "tsconfig.json"), tsconfig(true)),
            declarations: ["other/thing.ts"],
            bound: null,
          },
          {
            name: "restore the declaration",
            change: () => fsp.writeFile(path.join(root, "lib/thing.ts"), declaration),
            declarations: both,
            bound: "lib/thing.ts",
          },
        ] as const;
        for (const step of steps) {
          await step.change();
          const probe = valueProbe("app/main.ts", step.declarations);
          const expected = valueAnswers("app/main.ts", step.declarations, step.bound);
          const warm = await build(root, { cache, threads: 1 });
          expect(await consumersLikeCold(root, warm, probe), step.name).toEqual(expected);
          if (mode !== "memory") {
            // A later process reads the disk cache alone.
            buildCache.clearMemoryCache();
            const reopened = await build(root, { cache, threads: 1 });
            expect(await consumersLikeCold(root, reopened, probe), `${step.name}, reopened`).toEqual(expected);
          }
        }
      } finally {
        buildCache.clearMemoryCache();
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("refreshes incremental manifest when HEAD diverges and picks up new commit files", async () => {
    const root = await mkTmpDir("dg-manifest-head-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "cache@test.local"]);
    runGit(root, ["config", "user.name", "Cache Test"]);

    const firstPath = path.join(root, "first.ts");
    await fsp.writeFile(firstPath, `export const first = 1;\n`, "utf8");
    runGit(root, ["add", "first.ts"]);
    runGit(root, ["commit", "-m", "first"]);

    await buildProjectIndex(root, { threads: 2, cache: "disk" });

    const nextPath = path.join(root, "next.ts");
    await fsp.writeFile(nextPath, `export const next = 2;\n`, "utf8");
    runGit(root, ["add", "next.ts"]);
    runGit(root, ["commit", "-m", "next"]);

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    const nextModule = incremental.byFile.get(fileIdentityKey(normalize(nextPath)));
    expect(nextModule).toBeDefined();
    expect(nextModule?.locals.some((l) => l.localName === "next")).toBe(true);
  });

  it("parses an unchanged project snapshot once across repeated loads", async () => {
    useTypeScriptEngine("module rows");
    const root = await mkTmpDir("dg-snapshot-parse-memo-");
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const manifest = await readManifest(root);
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshotBytes = await fsp.readFile(snapshotPath);
    await fsp.writeFile(snapshotPath, Buffer.concat([snapshotBytes, Buffer.from("\n")]));
    const originalReadFile = fsp.readFile.bind(fsp);
    let snapshotReads = 0;
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(snapshotPath)) snapshotReads++;
      return await originalReadFile(...args);
    });

    const first = await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    const firstModule = first?.index.byFile.get(fileIdentityKey(normalize(path.join(root, "main.ts"))));
    if (!firstModule) throw new Error("Expected cached module.");
    expect(() => {
      firstModule.locals.length = 0;
    }).toThrow(TypeError);
    const second = await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    const beforeRewrite = await fsp.stat(snapshotPath);
    const unchangedBytes = (await originalReadFile(snapshotPath)) as Buffer;
    await fsp.writeFile(snapshotPath, unchangedBytes);
    await fsp.utimes(snapshotPath, beforeRewrite.atime, beforeRewrite.mtime);
    const third = await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    readSpy.mockRestore();

    expect(
      second?.index.byFile.get(fileIdentityKey(normalize(path.join(root, "main.ts"))))?.locals.length,
    ).toBeGreaterThan(0);
    expect(third?.index.byFile.size).toBe(1);
    expect(snapshotReads).toBe(2);
  });

  it("memoizes module-only snapshot transforms without cloning the graph", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-module-transform-memo-");
    const filePath = path.join(root, "main.ts");
    await fsp.writeFile(filePath, "export const moduleMemo = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const manifest = await readManifest(root);
    const signatures = new Map<string, SnapshotComparableSignature>(
      Object.entries(manifest.files).map(([file, entry]) => [
        file,
        {
          sig: entry.sig,
          ...(entry.gitSig ? { gitSig: entry.gitSig } : {}),
        },
      ]),
    );
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshotBytes = await fsp.readFile(snapshotPath);
    await fsp.writeFile(snapshotPath, snapshotBytes);

    const decompressSpy = vi.mocked(zlib.brotliDecompressSync);
    decompressSpy.mockClear();
    const cloneSpy = vi.spyOn(globalThis, "structuredClone");
    try {
      const first = await buildCache.tryLoadProjectSnapshotModules(root, { cache: "disk" }, manifest, signatures);
      expect(() => {
        first?.modules.get(fileIdentityKey(filePath))?.locals.splice(0);
      }).toThrow(TypeError);
      const decompressCallsAfterFirst = decompressSpy.mock.calls.length;
      expect(decompressCallsAfterFirst).toBeGreaterThan(0);
      const second = await buildCache.tryLoadProjectSnapshotModules(root, { cache: "disk" }, manifest, signatures);

      expect(
        second?.modules.get(fileIdentityKey(filePath))?.locals.some((local) => local.localName === "moduleMemo"),
      ).toBe(true);
      expect(decompressSpy.mock.calls.length).toBe(decompressCallsAfterFirst);
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
      decompressSpy.mockClear();
    }
  });

  it("passes the incremental thread gate into graph collection", async () => {
    useTypeScriptEngine("native workers");
    const root = await mkTmpDir("dg-incremental-graph-threads-");
    await fsp.writeFile(path.join(root, "dependency.ts"), "export const dependency = 1;\n", "utf8");
    await fsp.writeFile(
      path.join(root, "entry.ts"),
      "import { dependency } from './dependency';\nexport { dependency };\n",
      "utf8",
    );
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    await fsp.writeFile(path.join(root, "dependency.ts"), "export const dependency = 2;\n", "utf8");

    let activeCollections = 0;
    let maxActiveCollections = 0;
    const { assembleGraph } = graphBuilder;
    const graphSpy = vi.spyOn(graphBuilder, "assembleGraph").mockImplementation(async (projectRoot, files, options) => {
      activeCollections += 1;
      maxActiveCollections = Math.max(maxActiveCollections, activeCollections);
      try {
        return await assembleGraph(projectRoot, files, options);
      } finally {
        activeCollections -= 1;
      }
    });
    try {
      const index = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
      expect(index.graph.nodes.has(normalize(path.join(root, "entry.ts")))).toBe(true);
      expect(graphSpy.mock.calls.map(([, , options]) => options?.threads)).toEqual([1]);
      expect(maxActiveCollections).toBe(1);
    } finally {
      graphSpy.mockRestore();
    }
  });

  it("builds reverse dependencies once while invalidating changed dependents", async () => {
    const root = await mkTmpDir("dg-incremental-reverse-dependency-once-");
    const dependencyPath = path.join(root, "dependency.ts");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(dependencyPath, "export const dependency = 1;\n", "utf8");
    await fsp.writeFile(
      entryPath,
      "import { dependency } from './dependency';\nexport const entry = dependency;\n",
      "utf8",
    );
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    await fsp.writeFile(dependencyPath, "export const dependency = 2;\n", "utf8");

    const reverseDependencySpy = vi.spyOn(incrementalPlan, "buildTrackedFileReverseDependencies");
    try {
      const index = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
      expect(reverseDependencySpy).toHaveBeenCalledTimes(1);
      expect(
        moduleForPath(index, entryPath)?.imports.some((entry) => entry.resolved === normalize(dependencyPath)),
      ).toBe(true);
    } finally {
      reverseDependencySpy.mockRestore();
    }
  });
  it("writes project snapshots atomically and cleans only stale temporary files", async () => {
    const root = await mkTmpDir("dg-snapshot-atomic-");
    const sourcePath = path.join(root, "main.ts");
    await fsp.writeFile(sourcePath, "export const value = 1;\n", "utf8");
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshotPath = projectSnapshotPathFor(root);
    const initialSnapshot = await readProjectSnapshot(snapshotPath);
    expect(await projectSnapshotTempNames(root)).toEqual([]);
    let snapshotTempSyncs = 0;
    const originalOpen = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const candidate = typeof args[0] === "string" ? args[0] : undefined;
      if (candidate && path.basename(candidate).startsWith(`.${path.basename(snapshotPath)}.`) && args[1] === "r+") {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          snapshotTempSyncs += 1;
          await sync();
        };
      }
      return handle;
    });

    try {
      index.graph.nodes.add(normalize(path.join(root, "rename-failure.ts")));
      const originalRename = fsp.rename.bind(fsp);
      const renameSpy = vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) === path.resolve(snapshotPath)) {
          throw new Error("simulated interrupted snapshot rename");
        }
        return await originalRename(from, to);
      });
      try {
        await rewriteProjectSnapshot(root, index);
      } finally {
        renameSpy.mockRestore();
      }
      expect(await readProjectSnapshot(snapshotPath)).toEqual(initialSnapshot);
      expect(await projectSnapshotTempNames(root)).toEqual([]);

      index.graph.nodes.add(normalize(path.join(root, "partial-write.ts")));
      let readableDuringPartialWrite = false;
      const originalWriteFile = fsp.writeFile.bind(fsp);
      const partialWriteSpy = vi.spyOn(fsp, "writeFile").mockImplementation(async (...args) => {
        const candidate = typeof args[0] === "string" ? args[0] : undefined;
        const snapshotPrefix = `.${path.basename(snapshotPath)}.`;
        if (!candidate || !path.basename(candidate).startsWith(snapshotPrefix)) {
          return await originalWriteFile(...args);
        }
        await originalWriteFile(candidate, Buffer.from("truncated snapshot"), { flag: "wx" });
        try {
          await readProjectSnapshot(snapshotPath);
          readableDuringPartialWrite = true;
        } catch {
          readableDuringPartialWrite = false;
        }
        throw new Error("simulated interrupted snapshot write");
      });
      try {
        await rewriteProjectSnapshot(root, index);
      } finally {
        partialWriteSpy.mockRestore();
      }
      expect(readableDuringPartialWrite).toBe(true);
      expect(await readProjectSnapshot(snapshotPath)).toEqual(initialSnapshot);
      expect(await projectSnapshotTempNames(root)).toEqual([]);

      const staleTempPath = path.join(
        path.dirname(snapshotPath),
        `.${path.basename(snapshotPath)}.123.00000000-0000-0000-0000-000000000001.tmp`,
      );
      const freshTempPath = path.join(
        path.dirname(snapshotPath),
        `.${path.basename(snapshotPath)}.456.00000000-0000-0000-0000-000000000002.tmp`,
      );
      await fsp.writeFile(staleTempPath, "stale", "utf8");
      const staleTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
      await fsp.utimes(staleTempPath, staleTime, staleTime);
      await fsp.writeFile(freshTempPath, "active", "utf8");

      index.graph.nodes.add(normalize(path.join(root, "successful-write.ts")));
      await rewriteProjectSnapshot(root, index);

      await expect(fsp.stat(staleTempPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fsp.readFile(freshTempPath, "utf8")).resolves.toBe("active");
      expect(await projectSnapshotTempNames(root)).toEqual([path.basename(freshTempPath)]);
      const finalSnapshot = await readProjectSnapshot(snapshotPath);
      expect(finalSnapshot.graph).not.toEqual(initialSnapshot.graph);
      expect(snapshotTempSyncs).toBeGreaterThan(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  it("retries transient snapshot rename contention and leaves no temporary file", async () => {
    const root = await mkTmpDir("dg-snapshot-rename-retry-");
    await fsp.writeFile(path.join(root, "main.ts"), "export const value = 1;\n", "utf8");
    const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshotPath = projectSnapshotPathFor(root);
    const initialSnapshot = await readProjectSnapshot(snapshotPath);
    index.graph.nodes.add(normalize(path.join(root, "retried-write.ts")));

    const originalRename = fsp.rename.bind(fsp);
    let snapshotRenames = 0;
    const renameSpy = vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(snapshotPath)) {
        snapshotRenames += 1;
        if (snapshotRenames === 1) {
          throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
        }
      }
      return await originalRename(from, to);
    });
    try {
      await rewriteProjectSnapshot(root, index);
    } finally {
      renameSpy.mockRestore();
    }

    expect(snapshotRenames).toBe(2);
    expect((await readProjectSnapshot(snapshotPath)).graph).not.toEqual(initialSnapshot.graph);
    expect(await projectSnapshotTempNames(root)).toEqual([]);
  });

  it("does not read unchanged tracked source files for partial cache validation", async () => {
    const root = await mkTmpDir("dg-git-signature-reuse-");
    const unchangedPath = path.join(root, "unchanged.ts");
    const changedPath = path.join(root, "changed.ts");
    await fsp.writeFile(unchangedPath, "export const unchanged = 1;\n", "utf8");
    await fsp.writeFile(changedPath, "export const changed = 1;\n", "utf8");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk", cacheStrict: false, threads: 1, useBloomFilters: false });
    await fsp.writeFile(changedPath, "export const changed = 2;\n", "utf8");
    const originalReadFile = fsp.readFile.bind(fsp);
    let unchangedReads = 0;
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(unchangedPath)) unchangedReads++;
      return await originalReadFile(...args);
    });

    await buildProjectIndexIncremental(root, {
      cache: "disk",
      cacheStrict: false,
      threads: 1,
      useBloomFilters: false,
    });
    readSpy.mockRestore();

    expect(unchangedReads).toBe(0);
  });

  it("reuses persisted bloom filters from the project snapshot on unchanged incremental loads", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-bloom-reuse-");
    const alphaPath = path.join(root, "alpha.ts");
    const betaPath = path.join(root, "beta.ts");
    await fsp.writeFile(alphaPath, "export const alphaValue = 1;\n", "utf8");
    await fsp.writeFile(
      betaPath,
      'import { alphaValue } from "./alpha";\nexport const betaValue = alphaValue;\n',
      "utf8",
    );

    await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: true });

    const bloomSpy = vi.spyOn(buildCache, "buildBloomFilterForFile");

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      useBloomFilters: true,
    });

    expect(bloomSpy).not.toHaveBeenCalled();
    expect(incremental.bloomFilters?.size()).toBe(2);
    expect(incremental.bloomFilters?.get(normalize(alphaPath))?.mightContain("alphaValue")).toBe(true);

    bloomSpy.mockRestore();
  });

  it("reuses persisted bloom filters for unchanged files during a genuine incremental rebuild", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-bloom-partial-reuse-");
    const alphaPath = path.join(root, "alpha.ts");
    const betaPath = path.join(root, "beta.ts");
    const gammaPath = path.join(root, "gamma.ts");
    await fsp.writeFile(alphaPath, "export const alphaValue = 1;\n", "utf8");
    await fsp.writeFile(betaPath, "export const betaValue = 2;\n", "utf8");
    await fsp.writeFile(gammaPath, "export const gammaValue = 3;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: true });
    const bloomSidecarPath = path.join(cacheFolder(root), "bloom-filters.json");
    expect(await fsp.stat(bloomSidecarPath)).toBeTruthy();
    await fsp.rm(bloomSidecarPath);

    // Modify only gamma.ts: alpha.ts and beta.ts stay genuine, provable cache hits, but the
    // snapshot as a whole can no longer be reused wholesale (`changedFiles.size` is nonzero),
    // so the incremental builder must fall through to the per-file cache-hit loop -- exactly
    // the path that used to rebuild every unchanged file's bloom filter from source even
    // though the persisted snapshot already had it.
    await fsp.writeFile(gammaPath, "export const gammaValue = 999;\n", "utf8");

    const bloomSpy = vi.spyOn(buildCache, "buildBloomFilterForFile");

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      useBloomFilters: true,
    });

    // alpha.ts and beta.ts are unchanged cache hits: their filters come from the persisted
    // snapshot. gamma.ts is reparsed fresh and gets its filter from the in-memory source
    // during parsing, not from `buildBloomFilterForFile`. Neither path re-reads any file
    // from disk just to rebuild a filter it already has.
    expect(bloomSpy).not.toHaveBeenCalled();
    expect(incremental.bloomFilters?.size()).toBe(3);
    expect(incremental.bloomFilters?.get(normalize(alphaPath))?.mightContain("alphaValue")).toBe(true);
    expect(incremental.bloomFilters?.get(normalize(betaPath))?.mightContain("betaValue")).toBe(true);
    expect(incremental.bloomFilters?.get(normalize(gammaPath))?.mightContain("gammaValue")).toBe(true);

    bloomSpy.mockRestore();
  });

  it("rejects version 3 bloom sidecars instead of reusing their filters", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-stale-bloom-version-");
    const alphaPath = path.join(root, "alpha.ts");
    const triggerPath = path.join(root, "trigger.ts");
    await fsp.writeFile(alphaPath, "export const alphaValue = 1;\n", "utf8");
    await fsp.writeFile(triggerPath, "export const triggerValue = 1;\n", "utf8");
    await buildProjectIndex(root, { threads: 1, cache: "disk", useBloomFilters: true });

    const sidecarPath = path.join(cacheFolder(root), "bloom-filters.json");
    const staleSidecar = await readProjectSnapshot(sidecarPath);
    staleSidecar.version = 3;
    await writeProjectSnapshot(sidecarPath, staleSidecar);

    const snapshotPath = projectSnapshotPathFor(root);
    const projectSnapshot = await readProjectSnapshot(snapshotPath);
    delete projectSnapshot.bloomFilters;
    await writeProjectSnapshot(snapshotPath, projectSnapshot);

    await fsp.writeFile(triggerPath, "export const triggerValue = 2;\n", "utf8");
    const bloomSpy = vi.spyOn(buildCache, "buildBloomFilterForFile");
    const incremental = await buildProjectIndexIncremental(root, {
      threads: 1,
      cache: "disk",
      useBloomFilters: true,
    });

    expect(bloomSpy).toHaveBeenCalled();
    expect(incremental.bloomFilters?.get(normalize(alphaPath))?.mightContain("alphaValue")).toBe(true);
    bloomSpy.mockRestore();
  });

  it("rebuilds the filters that the previous release stored with the callee fused to a Unicode separator", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-previous-bloom-tokens-");
    const apiPath = path.join(root, "api.ts");
    const usePath = path.join(root, "use.ts");
    const useSource = 'import { Api } from "./api";\nexport const separated = Api.helper\u00a0("x");\n';
    await fsp.writeFile(apiPath, "export class Api {\n  static helper(a: string) {\n    return a;\n  }\n}\n", "utf8");
    await fsp.writeFile(usePath, useSource, "utf8");
    await buildProjectIndex(root, { threads: 1, cache: "disk", useBloomFilters: true });

    // The previous release stored the token `helper\u00a0` for use.ts and no `helper`, under snapshot version 13 and
    // bloom sidecar version 4, in both the project snapshot and the sidecar.
    const previousTokens = new Set(useSource.match(new RegExp(BLOOM_FILTER_IDENTIFIER_SOURCE, "gu")));
    const previousFilter = BloomFilter.createOptimal(previousTokens.size);
    for (const token of previousTokens) previousFilter.add(token);
    expect(previousFilter.mightContain("helper")).toBe(false);
    const { size, hashCount } = previousFilter.getMetadata();
    const previousRecord = { size, hashCount, bitsBase64: previousFilter.toBuffer().toString("base64") };
    const persistPreviousRelease = async (artifactPath: string, version: number): Promise<void> => {
      const artifact = await readProjectSnapshot(artifactPath);
      const filters = artifact.bloomFilters as Record<string, unknown>;
      const key = Object.keys(filters).find((file) => file.endsWith("use.ts"));
      if (!key) throw new Error(`Expected a persisted filter for use.ts in ${artifactPath}`);
      artifact.version = version;
      artifact.bloomFilters = { ...filters, [key]: previousRecord };
      await writeProjectSnapshot(artifactPath, artifact);
    };
    const sidecarPath = path.join(cacheFolder(root), "bloom-filters.json");
    await persistPreviousRelease(projectSnapshotPathFor(root), 13);
    await persistPreviousRelease(sidecarPath, 4);

    const rebuilt = await buildProjectIndexIncremental(root, { threads: 1, cache: "disk", useBloomFilters: true });

    expect(rebuilt.bloomFilters?.get(normalize(usePath))?.mightContain("helper")).toBe(true);
    expect((await readProjectSnapshot(projectSnapshotPathFor(root))).version).toBe(buildCache.PROJECT_SNAPSHOT_VERSION);
    expect((await readProjectSnapshot(sidecarPath)).version).toBe(buildCache.BLOOM_FILTER_SNAPSHOT_VERSION);
  });

  it("rejects stale snapshot modules after the manifest has advanced", async () => {
    const root = await mkTmpDir("dg-stale-snapshot-modules-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const staleSnapshotValue = 1;\n", "utf8");
    await buildProjectIndex(root, { threads: 1, cache: "disk", useBloomFilters: true });

    const snapshotPath = projectSnapshotPathFor(root);
    const staleSnapshot = await fsp.readFile(snapshotPath);
    await fsp.writeFile(entryPath, "export const currentSnapshotValue = 2;\n", "utf8");
    await buildProjectIndexIncremental(root, { threads: 1, cache: "disk", useBloomFilters: true });
    await fsp.writeFile(snapshotPath, staleSnapshot);

    const recovered = await buildProjectIndexIncremental(root, {
      threads: 1,
      cache: "disk",
      useBloomFilters: true,
    });
    const entry = recovered.byFile.get(fileIdentityKey(normalize(entryPath)));

    expect(entry?.locals.some((local) => local.localName === "currentSnapshotValue")).toBe(true);
    expect(entry?.locals.some((local) => local.localName === "staleSnapshotValue")).toBe(false);
  });

  it("rejects stale bloom sidecars and recovers semantic references", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-stale-bloom-sidecar-");
    const definitionPath = path.join(root, "definition.ts");
    const consumerPath = path.join(root, "consumer.ts");
    const triggerPath = path.join(root, "trigger.ts");
    await fsp.writeFile(definitionPath, "export class Worker { staleBloomMethod() {} }\n", "utf8");
    await fsp.writeFile(
      consumerPath,
      'import { Worker } from "./definition";\nexport const consumer = new Worker().staleBloomMethod();\n',
      "utf8",
    );
    await fsp.writeFile(triggerPath, "export const trigger = 1;\n", "utf8");
    await buildProjectIndex(root, { threads: 1, cache: "disk", useBloomFilters: true });

    const snapshotPath = projectSnapshotPathFor(root);
    const sidecarPath = path.join(cacheFolder(root), "bloom-filters.json");
    const staleSnapshot = await fsp.readFile(snapshotPath);
    const staleSidecar = await fsp.readFile(sidecarPath);
    await fsp.writeFile(definitionPath, "export class Worker { currentBloomMethod() {} }\n", "utf8");
    await fsp.writeFile(
      consumerPath,
      'import { Worker } from "./definition";\nexport const consumer = new Worker().currentBloomMethod();\n',
      "utf8",
    );
    await buildProjectIndexIncremental(root, { threads: 1, cache: "disk", useBloomFilters: true });
    await fsp.writeFile(snapshotPath, staleSnapshot);
    await fsp.writeFile(sidecarPath, staleSidecar);
    await fsp.writeFile(triggerPath, "export const trigger = 2;\n", "utf8");

    const recovered = await buildProjectIndexIncremental(root, {
      threads: 1,
      cache: "disk",
      useBloomFilters: true,
    });
    const definition = recovered.byFile
      .get(fileIdentityKey(normalize(definitionPath)))
      ?.locals.find((local) => local.localName === "currentBloomMethod");
    if (!definition) throw new Error("Expected current bloom definition");

    const references = await findReferences(recovered, { def: definition });

    expect(recovered.bloomFilters?.get(normalize(consumerPath))?.mightContain("currentBloomMethod")).toBe(true);
    expect(references.status).toBe("ok");
    if (references.status === "ok") {
      expect(references.references.some((reference) => normalize(reference.file) === normalize(consumerPath))).toBe(
        true,
      );
    }
  });

  it("does not hydrate persisted bloom filters when bloom filters are disabled", async () => {
    const root = await mkTmpDir("dg-snapshot-bloom-disabled-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const disabledBloom = 1;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: true });

    const incremental = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      useBloomFilters: false,
    });

    expect(
      incremental.byFile
        .get(fileIdentityKey(normalize(entryPath)))
        ?.locals.some((local) => local.localName === "disabledBloom"),
    ).toBe(true);
    expect(incremental.bloomFilters).toBeUndefined();
  });

  it("rejects same-length invalid-base64 bloom payloads", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-bloom-malformed-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const guarded = 1;\n", "utf8");

    await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: true });
    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as {
      bloomFilters?: Record<string, { bitsBase64?: string }>;
    };
    const [key, original] = Object.entries(snapshot.bloomFilters ?? {})[0] ?? [];
    if (!key || !original?.bitsBase64) throw new Error("missing persisted bloom filter");
    snapshot.bloomFilters = {
      [key]: { ...original, bitsBase64: `!${original.bitsBase64.slice(1)}` },
    };
    await writeProjectSnapshot(snapshotPath, snapshot);

    const rebuilt = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      useBloomFilters: true,
    });

    expect(
      rebuilt.byFile.get(fileIdentityKey(normalize(entryPath)))?.locals.some((local) => local.localName === "guarded"),
    ).toBe(true);
    expect(rebuilt.bloomFilters?.get(normalize(entryPath))?.mightContain("guarded")).toBe(true);
  });

  it("falls back from older project snapshot versions and rewrites the current schema", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-snapshot-version-upgrade-");
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const versioned = 1;\n", "utf8");

    const initial = await buildProjectIndex(root, { threads: 2, cache: "disk", useBloomFilters: true });
    const snapshotPath = projectSnapshotPathFor(root);
    const originalSnapshot = (await readProjectSnapshot(snapshotPath)) as {
      version: number;
      filesSignature: string;
      graph: unknown;
      modules: unknown;
      projectRoot?: string;
      projectFiles?: unknown;
    };

    await writeProjectSnapshot(snapshotPath, {
      version: 1,
      filesSignature: originalSnapshot.filesSignature,
      graph: originalSnapshot.graph,
      modules: originalSnapshot.modules,
      ...(originalSnapshot.projectRoot ? { projectRoot: originalSnapshot.projectRoot } : {}),
      ...(originalSnapshot.projectFiles ? { projectFiles: originalSnapshot.projectFiles } : {}),
    });

    const rebuilt = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
      useBloomFilters: true,
    });
    const rewrittenSnapshot = (await readProjectSnapshot(snapshotPath)) as {
      version: number;
      bloomFilters?: Record<string, unknown>;
      nativeRuntimeFingerprint?: string;
      implementationFingerprint?: string;
    };
    expect(rewrittenSnapshot.version).toBe(buildCache.PROJECT_SNAPSHOT_VERSION);
    expect(initial.byFile.has(fileIdentityKey(normalize(entryPath)))).toBe(true);
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(entryPath)))).toBe(true);
    expect(rebuilt.bloomFilters?.get(normalize(entryPath))?.mightContain("versioned")).toBe(true);
    expect(rewrittenSnapshot.nativeRuntimeFingerprint).toBeTypeOf("string");
    expect(rewrittenSnapshot.implementationFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(rewrittenSnapshot.bloomFilters?.["entry.ts"]).toBeDefined();
  });

  it("clears stale negative resolve caches when requested", async () => {
    const root = await mkTmpDir("dg-resolve-cache-clear-");
    const main = path.join(root, "main.ts");
    await fsp.writeFile(main, "import { dep } from './dep'\n", "utf8");

    const missing = await resolveSpecifier(main, "./dep", root);
    expect(typeof missing).toBe("object");

    const depPath = path.join(root, "dep.ts");
    await fsp.writeFile(depPath, "export const dep = 1\n", "utf8");

    const stale = await resolveSpecifier(main, "./dep", root);
    expect(typeof stale).toBe("object");

    clearResolutionCaches();

    const fresh = await resolveSpecifier(main, "./dep", root);
    expect(typeof fresh).toBe("string");
    if (typeof fresh === "string") {
      expect(normalize(fresh)).toBe(normalize(depPath));
    }
  });

  it("resolves an explicit empty tsconfig baseUrl from the child config", async () => {
    const root = await mkTmpDir("dg-tsconfig-empty-base-url-");
    const appRoot = path.join(root, "packages", "app");
    const sourceFile = path.join(appRoot, "src", "main.ts");
    const targetFile = path.join(appRoot, "src", "value.ts");
    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify({ compilerOptions: { baseUrl: "." } }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(appRoot, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.base.json",
        compilerOptions: { baseUrl: "", paths: { "@app/*": ["src/*"] } },
      }),
      "utf8",
    );
    await fsp.writeFile(sourceFile, "import { value } from '@app/value';\nexport { value };\n", "utf8");
    await fsp.writeFile(targetFile, "export const value = 1;\n", "utf8");

    try {
      const { matchPath } = await loadNearestTsconfigFor(sourceFile, root);
      const resolved = await resolveSpecifier(sourceFile, "@app/value", root, matchPath);
      expect(typeof resolved).toBe("string");
      if (typeof resolved === "string") {
        expect(normalize(resolved)).toBe(normalize(targetFile));
      }
    } finally {
      clearResolutionCaches();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("ignores a non-string tsconfig baseUrl", async () => {
    const root = await mkTmpDir("dg-tsconfig-null-base-url-");
    const sourceFile = path.join(root, "src", "main.ts");
    const targetFile = path.join(root, "src", "value.ts");
    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: null, paths: { "@broken/*": "src/*", "@/*": ["src/*"] } } }),
      "utf8",
    );
    await fsp.writeFile(sourceFile, "import { value } from '@/value';\nexport { value };\n", "utf8");
    await fsp.writeFile(targetFile, "export const value = 1;\n", "utf8");

    try {
      const { matchPath } = await loadNearestTsconfigFor(sourceFile, root);
      const resolved = await resolveSpecifier(sourceFile, "@/value", root, matchPath);
      expect(typeof resolved).toBe("string");
      if (typeof resolved === "string") {
        expect(normalize(resolved)).toBe(normalize(targetFile));
      }
    } finally {
      clearResolutionCaches();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves inherited tsconfig baseUrl and paths from the declaring config", async () => {
    const root = await mkTmpDir("dg-tsconfig-inherited-base-url-");
    const appRoot = path.join(root, "packages", "app");
    const sourceFile = path.join(appRoot, "src", "main.ts");
    const sharedFile = path.join(root, "shared", "value.ts");
    await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
    await fsp.mkdir(path.dirname(sharedFile), { recursive: true });
    await fsp.writeFile(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify({ compilerOptions: { baseUrl: "." } }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(appRoot, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.base.json",
        compilerOptions: { paths: { "@shared/*": ["shared/*"] } },
      }),
      "utf8",
    );
    await fsp.writeFile(sourceFile, "import { value } from '@shared/value';\nexport { value };\n", "utf8");
    await fsp.writeFile(sharedFile, "export const value = 1;\n", "utf8");

    try {
      const { matchPath } = await loadNearestTsconfigFor(sourceFile, root);
      const resolved = await resolveSpecifier(sourceFile, "@shared/value", root, matchPath);
      expect(typeof resolved).toBe("string");
      if (typeof resolved === "string") {
        expect(normalize(resolved)).toBe(normalize(sharedFile));
      }
    } finally {
      clearResolutionCaches();
    }
  });

  it("clears stale positive resolve caches across index builds", async () => {
    const root = await mkTmpDir("dg-resolve-cache-positive-");
    const main = path.join(root, "main.ts");
    const depPath = path.join(root, "dep.ts");

    await fsp.writeFile(main, "import { dep } from './dep'\n", "utf8");
    await fsp.writeFile(depPath, "export const dep = 1\n", "utf8");

    const first = await buildProjectIndex(root);
    expect(
      first.graph.edges.some(
        (edge) => edge.from === normalize(main) && edge.to.type === "file" && edge.to.path === normalize(depPath),
      ),
    ).toBe(true);

    await fsp.unlink(depPath);

    const rebuilt = await buildProjectIndex(root);
    expect(
      rebuilt.graph.edges.some(
        (edge) => edge.from === normalize(main) && edge.to.type === "file" && edge.to.path === normalize(depPath),
      ),
    ).toBe(false);
    const mainModule = rebuilt.byFile.get(fileIdentityKey(normalize(main)));
    expect(mainModule).toBeDefined();
    expect(
      mainModule?.imports.some((imp) => typeof imp.resolved === "string" && imp.resolved === normalize(depPath)),
    ).toBe(false);
  });

  it("writes a string config hash after incremental updates and reuses it", async () => {
    const root = await mkTmpDir("dg-incremental-config-hash-");
    const entryFile = path.join(root, "entry.ts");
    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk" });
    await fsp.writeFile(entryFile, "export const value = 2;\n", "utf8");

    await buildProjectIndexIncremental(root, { cache: "disk" });

    const manifestPath = path.join(cacheFolder(root), "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as { configHash?: unknown };
    expect(typeof manifest.configHash).toBe("string");

    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, {
      cache: "disk",
      logLevel: "silent",
      report,
    });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(true);
    expect(report.manifest?.reason).toBeUndefined();
  });

  it("invalidates the disk manifest cache when codegraph.config.json content changes", async () => {
    const root = await mkTmpDir("dg-config-json-hash-");
    const entryFile = path.join(root, "entry.ts");
    const configPath = path.join(root, "codegraph.config.json");

    await fsp.writeFile(entryFile, "export const value = 1;\n", "utf8");
    await fsp.writeFile(configPath, JSON.stringify({ discovery: { ignoreGlobs: ["dist/**"] } }), "utf8");

    await buildProjectIndex(root, { cache: "disk" });

    const manifestPath = path.join(cacheFolder(root), "manifest.json");
    const manifestBefore = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as { configHash?: unknown };
    expect(typeof manifestBefore.configHash).toBe("string");

    await fsp.writeFile(configPath, JSON.stringify({ discovery: { ignoreGlobs: ["build/**"] } }), "utf8");

    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, {
      cache: "disk",
      logLevel: "silent",
      report,
    });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
    expect(report.manifest?.reason).toBeTruthy();

    const manifestAfter = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as { configHash?: unknown };
    expect(typeof manifestAfter.configHash).toBe("string");
    expect(manifestAfter.configHash).not.toBe(manifestBefore.configHash);
  });

  it("preserves stable config caches when clearing import resolution state", async () => {
    const root = await mkTmpDir("dg-import-cache-preserve-");
    const srcDir = path.join(root, "src");
    const pkgDir = path.join(root, "packages", "shared");
    const tsconfigPath = path.join(root, "tsconfig.json");
    const packageJsonPath = path.join(root, "package.json");
    const sourceFile = path.join(srcDir, "main.ts");
    const sharedManifestPath = path.join(pkgDir, "package.json");

    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@shared/*": ["packages/shared/src/*"] },
        },
      }),
      "utf8",
    );
    await fsp.writeFile(packageJsonPath, JSON.stringify({ private: true, workspaces: ["packages/*"] }), "utf8");
    await fsp.writeFile(sharedManifestPath, JSON.stringify({ name: "@shared/core" }), "utf8");
    await fsp.writeFile(sourceFile, "import { shared } from '@shared/core';\nexport const main = shared;\n", "utf8");

    const originalReadFile = fsp.readFile.bind(fsp);
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (filePath, options) => {
      return await originalReadFile(filePath, options as never);
    });

    try {
      await loadNearestTsconfigFor(sourceFile, root);
      await loadWorkspaceConfig(root);

      clearImportResolutionCaches();

      await loadNearestTsconfigFor(sourceFile, root);
      await loadWorkspaceConfig(root);

      const tsconfigReads = readSpy.mock.calls.filter(
        ([filePath]) => normalize(String(filePath)) === normalize(tsconfigPath),
      );
      const rootPackageReads = readSpy.mock.calls.filter(
        ([filePath]) => normalize(String(filePath)) === normalize(packageJsonPath),
      );
      const sharedManifestReads = readSpy.mock.calls.filter(
        ([filePath]) => normalize(String(filePath)) === normalize(sharedManifestPath),
      );
      expect(tsconfigReads).toHaveLength(1);
      expect(rootPackageReads).toHaveLength(3);
      expect(sharedManifestReads).toHaveLength(1);
    } finally {
      readSpy.mockRestore();
      clearResolutionCaches();
    }
  });

  it("rebuilds when .gitignore files change", async () => {
    const root = await mkTmpDir("dg-gitignore-config-");
    const trackedPath = path.join(root, "src", "main.ts");
    const generatedPath = path.join(root, "src", "generated.ts");

    await fsp.mkdir(path.dirname(trackedPath), { recursive: true });
    await fsp.writeFile(trackedPath, "export const main = 1;\n", "utf8");
    await fsp.writeFile(generatedPath, "export const generated = 1;\n", "utf8");

    const initial = await buildProjectIndex(root, {
      threads: 2,
      cache: "disk",
    });
    expect(initial.byFile.has(fileIdentityKey(normalize(generatedPath)))).toBe(true);

    await fsp.writeFile(path.join(root, ".gitignore"), "src/generated.ts\n", "utf8");

    const rebuilt = await buildProjectIndexIncremental(root, {
      threads: 2,
      cache: "disk",
    });

    expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(generatedPath)))).toBe(false);
  });

  it("rebuilds when Git info exclude changes", async () => {
    const root = await mkTmpDir("dg-info-exclude-config-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const entry = 1;\n", "utf8");
    runGit(root, ["add", "entry.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk" });

    await fsp.writeFile(path.join(root, ".git", "info", "exclude"), "entry.ts\n", "utf8");

    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, { cache: "disk", report });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
  });

  it("rebuilds and indexes a file exposed by removing an ignore rule", async () => {
    // The inverse of "rebuilds when .gitignore files change": a rule edit that widens
    // the visible file set, not narrows it, must still be recognized as a config change.
    const root = await mkTmpDir("dg-gitignore-unignore-config-");
    const trackedPath = path.join(root, "src", "main.ts");
    const formerlyHiddenPath = path.join(root, "src", "generated.ts");

    await fsp.mkdir(path.dirname(trackedPath), { recursive: true });
    await fsp.writeFile(trackedPath, "export const main = 1;\n", "utf8");
    await fsp.writeFile(formerlyHiddenPath, "export const generated = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, ".gitignore"), "src/generated.ts\n", "utf8");

    const initial = await buildProjectIndex(root, { threads: 2, cache: "disk" });
    expect(initial.byFile.has(fileIdentityKey(normalize(formerlyHiddenPath)))).toBe(false);

    await fsp.writeFile(path.join(root, ".gitignore"), "\n", "utf8");

    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk" });

    expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(formerlyHiddenPath)))).toBe(true);
  });

  it("rebuilds when the configured core.excludesFile changes", async () => {
    const root = await mkTmpDir("dg-global-excludes-config-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const entryPath = path.join(root, "entry.ts");
    await fsp.writeFile(entryPath, "export const entry = 1;\n", "utf8");
    runGit(root, ["add", "entry.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk" });

    const excludesFile = path.join(root, "global-excludes.txt");
    await fsp.writeFile(excludesFile, "entry.ts\n", "utf8");
    runGit(root, ["config", "core.excludesFile", excludesFile]);

    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, { cache: "disk", report });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
  });

  it("rebuilds when a submodule's .gitignore changes", async () => {
    const submodule = await mkTmpDir("dg-submodule-gitignore-src-");
    runGit(submodule, ["init"]);
    runGit(submodule, ["config", "user.email", "tests@example.com"]);
    runGit(submodule, ["config", "user.name", "Tests"]);
    await fsp.writeFile(path.join(submodule, "plugin.ts"), "export const plugin = 1;\n", "utf8");
    runGit(submodule, ["add", "."]);
    runGit(submodule, ["commit", "-m", "plugin"]);

    const root = await mkTmpDir("dg-submodule-gitignore-super-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    await fsp.writeFile(path.join(root, "app.ts"), "export const app = 1;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "app"]);
    runGit(root, ["-c", "protocol.file.allow=always", "submodule", "add", normalize(submodule), "plugins/example"]);
    const initializedSubmodule = path.join(root, "plugins", "example");

    await buildProjectIndex(root, { cache: "disk" });

    await fsp.writeFile(path.join(initializedSubmodule, ".gitignore"), "plugin.ts\n", "utf8");

    const report: BuildReport = { timings: {} };
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", report });

    expect(report.manifest?.used).toBe(true);
    expect(report.manifest?.reused).toBe(false);
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(path.join(initializedSubmodule, "plugin.ts"))))).toBe(false);
  });

  it("picks up a newly created untracked file on an incremental build without an explicit file list", async () => {
    const root = await mkTmpDir("dg-incremental-untracked-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const trackedPath = path.join(root, "tracked.ts");
    await fsp.writeFile(trackedPath, "export const tracked = 1;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk" });

    const freshPath = path.join(root, "fresh.ts");
    await fsp.writeFile(freshPath, "export const fresh = 1;\n", "utf8");
    // build-index.ts imports listProjectFiles directly from util/project-files.js, not
    // through the src/util.js barrel, so the spy must target that module to actually
    // intercept the call this test is asserting against.
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
    try {
      // No explicit `files` override: the incremental builder must discover the new
      // untracked file itself via Git rather than requiring a caller-supplied file list.
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk" });

      expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
      expect(rebuilt.byFile.has(fileIdentityKey(normalize(freshPath)))).toBe(true);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }
  });

  it("re-resolves a cached unresolved SCSS @use when a directory index partial appears", async () => {
    for (const entry of ["_index.scss", "index.scss"] as const) {
      const root = await mkTmpDir(`dg-scss-dir-index-${entry.replace(/\./g, "-")}-`);
      runGit(root, ["init"]);
      runGit(root, ["config", "user.email", "tests@example.com"]);
      runGit(root, ["config", "user.name", "Tests"]);
      const main = path.join(root, "main.scss");
      const source = '@use "lib";\n.a { color: lib.$tone; }\n';
      await fsp.writeFile(main, source, "utf8");
      runGit(root, ["add", "."]);
      runGit(root, ["commit", "-m", "base"]);
      const cached = await buildProjectIndex(root, { cache: "disk" });
      const column = source.split("\n")[1]!.indexOf("$tone") + 1;
      const before = await goToDefinition(cached, { file: main, line: 2, column });
      expect(before.status, entry).toBe("not_found");

      const partial = path.join(root, "lib", entry);
      await fsp.mkdir(path.dirname(partial), { recursive: true });
      await fsp.writeFile(partial, "$tone: blue;\n", "utf8");
      const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
      try {
        const warm = await buildProjectIndexIncremental(root, { cache: "disk" });
        expect(scanSpy, entry).not.toHaveBeenCalled();
        const cold = await buildProjectIndex(root, { cache: "off" });
        const warmGoto = await goToDefinition(warm, { file: main, line: 2, column });
        const coldGoto = await goToDefinition(cold, { file: main, line: 2, column });
        const site = (result: typeof warmGoto) =>
          result.status === "ok"
            ? {
                status: result.status,
                file: result.definition.file.replace(/\\/g, "/"),
                line: result.definition.range.start.line,
                localName: result.definition.localName,
              }
            : { status: result.status };
        expect(site(warmGoto), entry).toEqual(site(coldGoto));
        expect(warmGoto.status, entry).toBe("ok");
        if (warmGoto.status === "ok") {
          expect(warmGoto.definition.file.replace(/\\/g, "/"), entry).toContain(`/lib/${entry}`);
          expect(warmGoto.definition.localName, entry).toBe("$tone");
        }
      } finally {
        scanSpy.mockRestore();
      }
    }
  });

  it("skips full signature validation on a warm run when an already-indexed untracked file is unchanged", async () => {
    const root = await mkTmpDir("dg-incremental-untracked-warm-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const trackedPath = path.join(root, "tracked.ts");
    await fsp.writeFile(trackedPath, "export const tracked = 1;\n", "utf8");
    runGit(root, ["add", "tracked.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    // A file that is untracked from Git's perspective (never added or committed) but has
    // already been indexed once, mirroring a routine build artifact or scratch file that
    // stays untracked forever. Its mere presence must not permanently disable the snapshot
    // fast path on every later run.
    const scratchPath = path.join(root, "scratch.ts");
    await fsp.writeFile(scratchPath, "export const scratch = 1;\n", "utf8");
    // Explicit cacheStrict:false writes non-strict `${mtimeMs}:${size}` signatures (no
    // trailing :hash). The untracked freshness gate must accept that form, not only the
    // strict `${mtimeMs}:${size}:${hash}` shape.
    await buildProjectIndex(root, { cache: "disk", cacheStrict: false });

    // `getGitBlobHashes` is only reached once the whole-snapshot fast path is skipped, and
    // (unlike `tryLoadFromCache`) it runs before the later full-validation pass can also
    // find nothing changed and short-circuit on its own -- so it is a reliable signal that
    // the *early* snapshot fast path, gated on untracked-file presence, was actually taken.
    const gitSigSpy = vi.spyOn(gitModule, "getGitBlobHashes");
    try {
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk", cacheStrict: false });

      expect(gitSigSpy).not.toHaveBeenCalled();
      expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
      expect(rebuilt.byFile.has(fileIdentityKey(normalize(scratchPath)))).toBe(true);
    } finally {
      gitSigSpy.mockRestore();
    }
  });

  it("still detects a content change to an already-indexed untracked file", async () => {
    const root = await mkTmpDir("dg-incremental-untracked-stale-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const trackedPath = path.join(root, "tracked.ts");
    await fsp.writeFile(trackedPath, "export const tracked = 1;\n", "utf8");
    runGit(root, ["add", "tracked.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    const scratchPath = path.join(root, "scratch.ts");
    await fsp.writeFile(scratchPath, "export const scratchOriginal = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk" });

    // Git has no diff history for an untracked file, so nothing short of re-checking this
    // specific file's own signature can prove it is still current. An already-known
    // untracked file must therefore stay eligible for the fast path only while its content
    // provably has not changed -- never unconditionally once it is merely "seen before".
    await fsp.writeFile(scratchPath, "export const scratchUpdated = 2;\n", "utf8");
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk" });

    const scratchModule = rebuilt.byFile.get(fileIdentityKey(normalize(scratchPath)));
    expect(scratchModule?.locals.some((local) => local.localName === "scratchUpdated")).toBe(true);
    expect(scratchModule?.locals.some((local) => local.localName === "scratchOriginal")).toBe(false);
  });

  it("picks up a newly staged (git add, not committed) file on an incremental build", async () => {
    const root = await mkTmpDir("dg-incremental-staged-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const trackedPath = path.join(root, "tracked.ts");
    await fsp.writeFile(trackedPath, "export const tracked = 1;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk" });

    // Staging a new file removes it from `git ls-files --others` (it is no longer
    // "untracked"), and it has no manifest entry either, so only a diff against the
    // working tree (not just the last commit) can find it while HEAD is unmoved.
    const stagedPath = path.join(root, "staged.ts");
    await fsp.writeFile(stagedPath, "export const staged = 1;\n", "utf8");
    runGit(root, ["add", "staged.ts"]);
    const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
    try {
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk" });

      expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
      expect(rebuilt.byFile.has(fileIdentityKey(normalize(stagedPath)))).toBe(true);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
    }
  });

  it("falls back to a full rebuild instead of an incomplete index when listing untracked files fails", async () => {
    const root = await mkTmpDir("dg-incremental-untracked-failure-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "tests@example.com"]);
    runGit(root, ["config", "user.name", "Tests"]);
    const trackedPath = path.join(root, "tracked.ts");
    await fsp.writeFile(trackedPath, "export const tracked = 1;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndex(root, { cache: "disk" });

    const freshPath = path.join(root, "fresh.ts");
    await fsp.writeFile(freshPath, "export const fresh = 1;\n", "utf8");
    const untrackedSpy = vi
      .spyOn(incrementalPlan, "listUntrackedProjectFiles")
      .mockRejectedValue(new Error("simulated git failure"));
    try {
      // A failure discovering untracked files must not silently produce an index that is
      // missing a real project file; it must fall back to a full rebuild instead, which
      // reaches `fresh.ts` through the ordinary full-scan path.
      const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk" });

      expect(rebuilt.byFile.has(fileIdentityKey(normalize(trackedPath)))).toBe(true);
      expect(rebuilt.byFile.has(fileIdentityKey(normalize(freshPath)))).toBe(true);
    } finally {
      untrackedSpy.mockRestore();
    }
  });

  it("records the symlinks a full build screened in the manifest", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-persist-");
    const packageDir = path.join(root, "packages", "core");
    const linkedPackage = path.join(root, "linked-core");
    await fsp.mkdir(path.join(packageDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(packageDir, "src", "index.ts"), "export const core = 1;\n", "utf8");

    try {
      await fsp.symlink(packageDir, linkedPackage, "junction");
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    await buildProjectIndex(root, { cache: "disk" });
    const manifest = await readManifest(root);

    expect(manifest.symlinks).toContain("linked-core");
  });

  it("drops a removed symlink from the manifest record on the next build", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-prune-stale-");
    const packageDir = path.join(root, "packages", "core");
    const linkedPackage = path.join(root, "linked-core");
    await fsp.mkdir(path.join(packageDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(packageDir, "src", "index.ts"), "export const core = 1;\n", "utf8");

    try {
      await fsp.symlink(packageDir, linkedPackage, "junction");
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    await buildProjectIndex(root, { cache: "disk" });
    const recordedManifest = await readManifest(root);
    expect(recordedManifest.symlinks).toContain("linked-core");

    await fsp.rm(linkedPackage, { recursive: true, force: true });
    await buildProjectIndex(root, { cache: "disk" });
    const refreshedManifest = await readManifest(root);

    expect(refreshedManifest.symlinks).toEqual([]);
  });

  it("discovers a symlinked directory created after the manifest recorded none on a default full build", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-force-reprobe-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk" });
    const recordedManifest = await readManifest(root);
    expect(recordedManifest.symlinks).toEqual([]);

    // A symlinked directory created after the "no symlinks" record was written (e.g. an `npm link`)
    // must be discovered by the next full build whatever the options, not skipped because of the record.
    const packageDir = path.join(root, "packages", "core");
    const linkedPackage = path.join(root, "linked-core");
    await fsp.mkdir(path.join(packageDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(packageDir, "src", "index.ts"), "export const core = 1;\n", "utf8");
    try {
      await fsp.symlink(packageDir, linkedPackage, "junction");
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    const rebuilt = await buildProjectIndex(root, { cache: "disk" });

    expect(rebuilt.byFile.has(fileIdentityKey(normalize(path.join(linkedPackage, "src", "index.ts"))))).toBe(true);
    const refreshedManifest = await readManifest(root);
    expect(refreshedManifest.symlinks).toContain("linked-core");
  });
  it("ignores the symlinked-directory hint a manifest from an earlier version recorded", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-warm-discovery-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk" });
    const packageDir = path.join(root, "packages", "core");
    const linkedPackage = path.join(root, "linked-core");
    await fsp.mkdir(path.join(packageDir, "src"), { recursive: true });
    await fsp.writeFile(path.join(packageDir, "src", "index.ts"), "export const core = 1;\n", "utf8");
    try {
      await fsp.symlink(packageDir, linkedPackage, "junction");
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    // An earlier version recorded `symlinkDirectories` with the project root's mtime and trusted the list while the
    // mtime held. The record is not read: the rebuilt index holds the link, and the rewritten manifest no longer has it.
    const legacyManifest = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as Record<string, unknown>;
    delete legacyManifest.symlinks;
    legacyManifest.symlinkDirectories = [];
    legacyManifest.symlinkDirectoriesRootMtimeMs = (await fsp.stat(root)).mtimeMs;
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(legacyManifest, null, 2), "utf8");

    const rebuilt = await buildProjectIndex(root, { cache: "disk" });
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(path.join(linkedPackage, "src", "index.ts"))))).toBe(true);
    const rewritten = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as Record<string, unknown>;
    expect(rewritten.symlinkDirectories).toBeUndefined();
    expect(rewritten.symlinkDirectoriesRootMtimeMs).toBeUndefined();
    expect(rewritten.symlinks).toEqual(["linked-core"]);
  });

  it("records an empty symlink list for projects without symlinks", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-empty-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");

    await buildProjectIndex(root, { cache: "disk" });
    const manifest = await readManifest(root);

    expect(manifest.symlinks).toEqual([]);
  });

  it("rebuilds successfully from a pre-existing manifest that predates the symlinks field", async () => {
    const root = await mkTmpDir("dg-manifest-symlink-migration-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await fsp.mkdir(cacheFolder(root), { recursive: true });
    const oldSchemaManifest = createManifest(root);
    expect("symlinks" in oldSchemaManifest).toBe(false);
    expect("transientFiles" in oldSchemaManifest).toBe(false);
    await fsp.writeFile(manifestPathFor(root), JSON.stringify(oldSchemaManifest, null, 2), "utf8");

    // graphOptions mismatch (missing on the fixture manifest) forces a full rebuild path,
    // exercising exactly the branch that reads a possibly-absent symlink record.
    const rebuilt = await buildProjectIndexIncremental(root, { cache: "disk" });
    expect(rebuilt.byFile.has(fileIdentityKey(normalize(path.join(root, "a.ts"))))).toBe(true);

    const backfilledManifest = await readManifest(root);
    expect(backfilledManifest.symlinks).toEqual([]);
    expect(backfilledManifest.transientFiles).toEqual([]);
  });

  it("reuses relative caches after moving a project tree", async () => {
    useTypeScriptEngine("snapshot files");
    const sourceRoot = await mkTmpDir("dg-cache-move-source-");
    const movedRoot = `${sourceRoot}-moved`;
    await fsp.writeFile(path.join(sourceRoot, "dependency.ts"), "export const dependency = 1;\n", "utf8");
    await fsp.writeFile(path.join(sourceRoot, "entry.ts"), "export { dependency } from './dependency';\n", "utf8");
    await buildProjectIndex(sourceRoot, { cache: "disk", threads: 1 });
    const snapshot = (await readProjectSnapshot(projectSnapshotPathFor(sourceRoot))) as {
      version?: number;
      modules?: Array<{ file?: string; exports?: Array<{ type?: string; fromModule?: string }> }>;
    };
    embedSqliteModulesInSnapshot(sourceRoot, snapshot);
    const entryModule = snapshot.modules?.find((module) => module.file === "entry.ts");
    const reexport = entryModule?.exports?.find((entry) => entry.type === "reexport");
    if (!reexport) throw new Error("expected persisted reexport");
    snapshot.version = 5;
    reexport.fromModule = normalize(path.join(sourceRoot, "dependency.ts"));
    await writeProjectSnapshot(projectSnapshotPathFor(sourceRoot), snapshot);
    await renameProjectTree(sourceRoot, movedRoot);

    const report: BuildReport = { timings: {} };
    const moved = await buildProjectIndexIncremental(movedRoot, { cache: "disk", threads: 1, report });
    expect(moved.byFile.has(fileIdentityKey(normalize(path.join(movedRoot, "entry.ts"))))).toBe(true);
    const resolved = resolveExport(moved, normalize(path.join(movedRoot, "entry.ts")), "dependency");
    expect(resolved?.kind).toBe("resolved");
    if (resolved?.kind === "resolved") {
      expect(resolved.def.file).toBe(normalize(path.join(movedRoot, "dependency.ts")));
    }
    expect(report.cache?.misses ?? 0).toBe(0);
    expect(report.files?.cached).toBeGreaterThan(0);
  });

  it("rebases cached analysis report paths after moving a project tree", async () => {
    useTypeScriptEngine("snapshot files");
    const sourceRoot = await mkTmpDir("dg-cache-move-analysis-report-source-");
    const movedRoot = `${sourceRoot}-moved`;
    const entryFile = normalize(path.join(sourceRoot, "entry.ts"));
    const dependencyFile = normalize(path.join(sourceRoot, "dependency.ts"));
    await fsp.writeFile(entryFile, "export const entry = 1;\n", "utf8");
    await fsp.writeFile(dependencyFile, "export const dependency = 1;\n", "utf8");

    const initial = await buildProjectIndex(sourceRoot, { cache: "disk", threads: 1 });
    initial.buildReport = {
      timings: {},
      backend: {
        native: {
          available: true,
          enabled: false,
          supportedLanguageIds: ["ts"],
          filesUsed: 0,
          filesFellBack: 1,
          fallbackReasons: { unavailable: 0, unsupportedLanguage: 0, queryFailure: 1, sourceTooLarge: 0 },
          byLanguage: {},
          errors: [
            {
              file: entryFile,
              languageId: "ts",
              reason: "queryFailure",
              message: "synthetic native failure",
            },
          ],
        },
        parser: {
          total: 1,
          byLanguage: { ts: 1 },
          files: [{ file: dependencyFile, languageId: "ts", jsError: "synthetic parser failure" }],
        },
      },
    };
    await rewriteProjectSnapshot(sourceRoot, initial);

    const persisted = (await readProjectSnapshot(projectSnapshotPathFor(sourceRoot))) as {
      analysisReport?: {
        backend?: {
          native?: { errors?: Array<{ file?: string }> };
          parser?: { files?: Array<{ file?: string }> };
        };
      };
    };
    expect(persisted.analysisReport?.backend?.native?.errors?.[0]?.file).toBe("entry.ts");
    expect(persisted.analysisReport?.backend?.parser?.files?.[0]?.file).toBe("dependency.ts");

    // Current-version snapshots written before this fix stored these diagnostics as absolute paths.
    const persistedNativeError = persisted.analysisReport?.backend?.native?.errors?.[0];
    const persistedParserFile = persisted.analysisReport?.backend?.parser?.files?.[0];
    if (!persistedNativeError || !persistedParserFile) {
      throw new Error("Expected persisted analysis report paths");
    }
    persistedNativeError.file = entryFile;
    persistedParserFile.file = dependencyFile;
    await writeProjectSnapshot(projectSnapshotPathFor(sourceRoot), persisted);
    buildCache.closeDiskCacheDatabase(sourceRoot, { cache: "disk" });

    await renameProjectTree(sourceRoot, movedRoot);

    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(movedRoot, { cache: "disk", threads: 1, report });
    expect(report.backend?.native.errors[0]?.file).toBe(normalize(path.join(movedRoot, "entry.ts")));
    expect(report.backend?.parser?.files[0]?.file).toBe(normalize(path.join(movedRoot, "dependency.ts")));
  });

  it("reuses cached graph edges (not just modules) after moving a project tree", async () => {
    const sourceRoot = await mkTmpDir("dg-cache-move-edges-source-");
    const movedRoot = `${sourceRoot}-moved`;
    await fsp.writeFile(path.join(sourceRoot, "dependency.ts"), "export const dependency = 1;\n", "utf8");
    await fsp.writeFile(path.join(sourceRoot, "entry.ts"), "export { dependency } from './dependency';\n", "utf8");
    await buildProjectIndex(sourceRoot, { cache: "disk", threads: 1 });
    await renameProjectTree(sourceRoot, movedRoot);

    // A stale `manifest.projectRoot` (left pointing at the pre-move root after rebasing entries)
    // makes `collectEdgesForFile`'s `cachedFileEdgesProjectRoot` check reject every cached edge,
    // forcing every unchanged file back through source parsing on the very next rebuild.
    const prepSpy = vi.spyOn(filePrep, "prepareSourceInput");
    try {
      const moved = await buildProjectIndex(movedRoot, { cache: "disk", threads: 1 });
      expect(moved.byFile.has(fileIdentityKey(normalize(path.join(movedRoot, "entry.ts"))))).toBe(true);
      expect(prepSpy).not.toHaveBeenCalled();
    } finally {
      prepSpy.mockRestore();
    }
  });

  it("reuses the recorded symlinks after moving a project tree", async () => {
    const sourceRoot = await mkTmpDir("dg-cache-move-symlink-source-");
    const movedRoot = `${sourceRoot}-moved`;
    const sourcePackage = path.join(sourceRoot, "packages", "core");
    const sourceLink = path.join(sourceRoot, "linked-core");
    await fsp.mkdir(sourcePackage, { recursive: true });
    await fsp.writeFile(path.join(sourcePackage, "entry.ts"), "export const entry = 1;\n", "utf8");

    try {
      await fsp.symlink(sourcePackage, sourceLink, "junction");
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    await buildProjectIndex(sourceRoot, { cache: "disk", threads: 1 });
    const persisted = await readManifest(sourceRoot);
    expect(persisted.symlinks).toEqual(["linked-core"]);

    await renameProjectTree(sourceRoot, movedRoot);
    const movedPackage = path.join(movedRoot, "packages", "core");
    const movedLink = path.join(movedRoot, "linked-core");
    await fsp.rm(movedLink, { recursive: true, force: true });
    await fsp.symlink(movedPackage, movedLink, "junction");

    const report: BuildReport = { timings: {} };
    const moved = await buildProjectIndexIncremental(movedRoot, { cache: "disk", threads: 1, report });

    expect(moved.byFile.has(fileIdentityKey(normalize(path.join(movedLink, "entry.ts"))))).toBe(true);
    expect(report.cache?.misses ?? 0).toBe(0);
    expect(report.files?.cached).toBeGreaterThan(0);
  });

  it("namespaces cache roots under repository anchors and accepts a git file", async () => {
    const repoRoot = await mkTmpDir("dg-cache-anchor-repo-");
    const projectRoot = path.join(repoRoot, "packages", "app");
    await fsp.mkdir(projectRoot, { recursive: true });
    await fsp.writeFile(path.join(repoRoot, ".git"), "gitdir: external\n", "utf8");
    await fsp.writeFile(path.join(projectRoot, "entry.ts"), "export const entry = 1;\n", "utf8");
    const cachePath = buildCache.cacheRoot(projectRoot, { cache: "disk" });
    const siblingRoot = path.join(repoRoot, "packages", "other");
    await fsp.mkdir(siblingRoot, { recursive: true });
    const siblingCachePath = buildCache.cacheRoot(siblingRoot, { cache: "disk" });
    expect(cachePath).not.toBe(cacheFolder(projectRoot));
    expect(cachePath).not.toBe(siblingCachePath);
  });

  it("migrates a legacy cache into the consolidated project directory", async () => {
    const root = await mkTmpDir("dg-cache-legacy-migration-");
    const legacyCachePath = path.join(root, ".codegraph-cache", "index-v1");
    const legacyArtifactPath = path.join(legacyCachePath, "manifest.json");
    await fsp.mkdir(legacyCachePath, { recursive: true });
    await fsp.writeFile(legacyArtifactPath, '{"schemaVersion":1}\n', "utf8");

    const before = await fsp.readdir(root, { recursive: true });
    expect(buildCache.resolveCacheLocation(root, { cache: "disk" }, false).path).toBe(cacheFolder(root));
    expect(await fsp.readdir(root, { recursive: true })).toEqual(before);
    expect(await fsp.readFile(legacyArtifactPath, "utf8")).toBe('{"schemaVersion":1}\n');
    const resolution = buildCache.resolveCacheLocation(root, { cache: "disk" });

    expect(resolution.path).toBe(cacheFolder(root));
    const migrated = path.join(sharedCacheFolder(resolution.path), "manifest.json");
    await expect(fsp.readFile(migrated, "utf8")).resolves.toBe('{"schemaVersion":1}\n');
    await expect(fsp.stat(path.join(root, ".codegraph-cache"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps the legacy cache when migration rename fails and logs only at debug level", async () => {
    const cases = [
      { logLevel: undefined, debugCalls: 0 },
      { logLevel: "warn" as const, debugCalls: 0 },
      { logLevel: "debug" as const, debugCalls: 1 },
    ];

    for (const testCase of cases) {
      const root = await mkTmpDir(`dg-cache-legacy-migration-failure-${testCase.logLevel ?? "default"}-`);
      const legacyCachePath = path.join(root, ".codegraph-cache", "index-v1");
      const legacyArtifactPath = path.join(legacyCachePath, "manifest.json");
      const expectedCachePath = cacheFolder(root);
      const renameError = Object.assign(new Error("cross-device migration failure"), { code: "EXDEV" });
      await fsp.mkdir(legacyCachePath, { recursive: true });
      await fsp.writeFile(legacyArtifactPath, '{"schemaVersion":1}\n', "utf8");
      const originalRenameSync = fs.renameSync;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
        if (oldPath === legacyCachePath) throw renameError;
        originalRenameSync(oldPath, newPath);
      });
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      try {
        const resolution = buildCache.resolveCacheLocation(root, {
          cache: "disk",
          ...(testCase.logLevel ? { logLevel: testCase.logLevel } : {}),
        });

        expect(resolution.path).toBe(expectedCachePath);
        await expect(fsp.readFile(legacyArtifactPath, "utf8")).resolves.toBe('{"schemaVersion":1}\n');
        expect(debugSpy).toHaveBeenCalledTimes(testCase.debugCalls);
        if (testCase.logLevel === "debug") {
          expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(legacyCachePath), renameError);
        }
      } finally {
        debugSpy.mockRestore();
        renameSpy.mockRestore();
      }
    }
  });

  it("migrates only the matching repo-anchored cache namespace", async () => {
    const repoRoot = await mkTmpDir("dg-cache-namespaced-legacy-migration-");
    const projectRoot = path.join(repoRoot, "packages", "app");
    await fsp.mkdir(projectRoot, { recursive: true });
    await fsp.writeFile(path.join(repoRoot, ".git"), "gitdir: external\n", "utf8");
    const candidate = buildCache.cacheRoot(projectRoot, { cache: "disk" });
    const shared = sharedCacheFolder(candidate);
    const namespace = path.basename(shared);
    const legacyIndexRoot = path.join(repoRoot, ".codegraph-cache", "index-v1");
    const legacyNamespace = path.join(legacyIndexRoot, namespace);
    const siblingNamespace = path.join(legacyIndexRoot, "project-sibling");
    await fsp.mkdir(legacyNamespace, { recursive: true });
    await fsp.mkdir(siblingNamespace, { recursive: true });
    await fsp.writeFile(path.join(legacyNamespace, "manifest.json"), "matching\n", "utf8");
    await fsp.writeFile(path.join(siblingNamespace, "manifest.json"), "sibling\n", "utf8");

    const before = await fsp.readdir(repoRoot, { recursive: true });
    expect(buildCache.resolveCacheLocation(projectRoot, { cache: "disk" }, false).path).toBe(candidate);
    expect(await fsp.readdir(repoRoot, { recursive: true })).toEqual(before);
    expect(await fsp.readFile(path.join(legacyNamespace, "manifest.json"), "utf8")).toBe("matching\n");
    const resolution = buildCache.resolveCacheLocation(projectRoot, { cache: "disk" });

    expect(resolution.path).toBe(candidate);
    await expect(fsp.readFile(path.join(shared, "manifest.json"), "utf8")).resolves.toBe("matching\n");
    await expect(fsp.stat(legacyNamespace)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fsp.readFile(path.join(siblingNamespace, "manifest.json"), "utf8")).resolves.toBe("sibling\n");
  });

  it("migrates a nested project's legacy local fallback cache", async () => {
    const repoRoot = await mkTmpDir("dg-cache-local-fallback-migration-");
    const projectRoot = path.join(repoRoot, "packages", "app");
    const legacyCachePath = path.join(projectRoot, ".codegraph-cache", "index-v1");
    await fsp.mkdir(legacyCachePath, { recursive: true });
    await fsp.writeFile(path.join(repoRoot, ".git"), "gitdir: external\n", "utf8");
    await fsp.writeFile(path.join(legacyCachePath, "manifest.json"), "fallback\n", "utf8");

    const resolution = buildCache.resolveCacheLocation(projectRoot, { cache: "disk" });

    const migrated = path.join(sharedCacheFolder(resolution.path), "manifest.json");
    await expect(fsp.readFile(migrated, "utf8")).resolves.toBe("fallback\n");
    await expect(fsp.stat(path.join(projectRoot, ".codegraph-cache"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the repo-anchored cache namespace stable when the repository moves", async () => {
    const parent = await mkTmpDir("dg-cache-namespace-move-");
    const repoRoot = path.join(parent, "repo-a");
    const projectRoot = path.join(repoRoot, "packages", "app");
    await fsp.mkdir(projectRoot, { recursive: true });
    await fsp.writeFile(path.join(repoRoot, ".git"), "gitdir: external\n", "utf8");
    const before = buildCache.cacheRoot(projectRoot, { cache: "disk" });

    const movedRepoRoot = path.join(parent, "repo-a-renamed");
    await fsp.rename(repoRoot, movedRepoRoot);
    const movedProjectRoot = path.join(movedRepoRoot, "packages", "app");
    const after = buildCache.cacheRoot(movedProjectRoot, { cache: "disk" });

    expect(path.basename(after)).toBe(path.basename(before));
  });

  it("reports the environment cache anchor even when CODEGRAPH_CACHE_DIR does not exist yet", async () => {
    const root = await mkTmpDir("dg-cache-env-anchor-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const entry = 1;\n", "utf8");
    const envParent = await mkTmpDir("dg-cache-env-target-");
    const envTarget = path.join(envParent, "not-created-yet");
    vi.stubEnv("CODEGRAPH_CACHE_DIR", envTarget);
    try {
      const resolution = buildCache.resolveCacheLocation(root, { cache: "disk" });
      expect(fileIdentityKey(resolution.anchor)).toBe(fileIdentityKey(path.resolve(envTarget)));
      expect(resolution.layer).toBe("environment");
      expect(normalize(resolution.path).startsWith(normalize(path.resolve(envTarget)))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a cacheLocation that is not project/repo/user/absolute", async () => {
    const root = await mkTmpDir("dg-cache-invalid-location-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const entry = 1;\n", "utf8");
    expect(() => buildCache.resolveCacheLocation(root, { cacheLocation: "relative-dir" })).toThrow(
      /Cache location must be "project", "repo", "user", or an absolute path/,
    );
  });

  it("reuses a legacy v4 project snapshot missing fileSignatures instead of crashing to a forced miss", async () => {
    useTypeScriptEngine("snapshot files");
    const root = await mkTmpDir("dg-cache-legacy-v4-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const entry = 1;\n", "utf8");
    await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const manifest = await readManifest(root);

    const snapshotPath = projectSnapshotPathFor(root);
    const snapshot = (await readProjectSnapshot(snapshotPath)) as Record<string, unknown> & {
      modules?: Array<Record<string, unknown>>;
    };
    // A v4 snapshot embeds every module body and records no file signatures, so it has no generation to check rows by.
    embedSqliteModulesInSnapshot(root, snapshot);
    delete snapshot.fileSignatures;
    delete snapshot.projectFiles;
    delete snapshot.bloomFilters;
    snapshot.version = 4;
    await writeProjectSnapshot(snapshotPath, snapshot);

    // Previously, iterating the missing `fileSignatures` field during v4 migration threw and
    // was swallowed by the outer try/catch, forcing a cache miss even when the rest of the
    // migrated payload (fingerprints, files signature, graph) was otherwise still compatible.
    const loaded = await buildCache.tryLoadProjectIndexSnapshot(root, { cache: "disk" }, manifest);
    expect(loaded).not.toBeNull();
    expect(loaded?.index.byFile.has(fileIdentityKey(normalize(path.join(root, "entry.ts"))))).toBe(true);

    const rebuilt = await buildProjectIndexIncremental(root, { threads: 2, cache: "disk" });
    expect(rebuilt.byFile.size).toBeGreaterThan(0);
  });

  it("reuses per-file modules and bloom filters after a project move even when a sibling file changed", async () => {
    useTypeScriptEngine("module rows");
    const sourceRoot = await mkTmpDir("dg-cache-partial-move-source-");
    const movedRoot = `${sourceRoot}-moved`;
    await fsp.writeFile(path.join(sourceRoot, "unchanged.ts"), "export const unchanged = 1;\n", "utf8");
    await fsp.writeFile(path.join(sourceRoot, "entry.ts"), "export const entry = 1;\n", "utf8");
    await buildProjectIndex(sourceRoot, { cache: "disk", threads: 1 });
    await renameProjectTree(sourceRoot, movedRoot);

    const bloomFilters = await buildCache.tryLoadPersistedBloomFilters(movedRoot, { cache: "disk" });
    expect(bloomFilters).not.toBeNull();

    await fsp.writeFile(path.join(movedRoot, "entry.ts"), "export const entry = 2;\n", "utf8");
    const report: BuildReport = { timings: {} };
    const rebuilt = await buildProjectIndexIncremental(movedRoot, { cache: "disk", threads: 1, report });

    expect(rebuilt.byFile.has(fileIdentityKey(normalize(path.join(movedRoot, "unchanged.ts"))))).toBe(true);
    expect(report.files?.cached).toBeGreaterThan(0);
    expect(report.cache?.misses ?? 0).toBeLessThanOrEqual(1);
  });

  it("resolves ProjectIndex.projectRoot to an absolute path even when a relative root is passed in", async () => {
    const root = await mkTmpDir("dg-cache-relative-root-");
    await fsp.writeFile(path.join(root, "entry.ts"), "export const entry = 1;\n", "utf8");
    const relativeRoot = path.relative(process.cwd(), root);

    const index = await buildProjectIndex(relativeRoot, { cache: "off", threads: 1 });

    expect(index.projectRoot).toBe(normalize(path.resolve(root)));
  });

  it("rebases legacy v3 absolute transientFiles from the stored root after a project move", async () => {
    const sourceRoot = await mkTmpDir("dg-manifest-transient-move-source-");
    const movedRoot = `${sourceRoot}-moved`;
    await fsp.writeFile(path.join(sourceRoot, "entry.ts"), "export const entry = 1;\n", "utf8");
    await fsp.writeFile(path.join(sourceRoot, ".gitignore"), "outside/\n", "utf8");
    const outsideFile = path.join(sourceRoot, "outside", "extra.ts");
    await fsp.mkdir(path.dirname(outsideFile), { recursive: true });
    await fsp.writeFile(outsideFile, "export const extra = 1;\n", "utf8");

    await buildProjectIndexIncremental(sourceRoot, { cache: "disk", threads: 1, additionalFiles: [outsideFile] });
    const manifestPath = manifestPathFor(sourceRoot);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as {
      version: number;
      transientFiles?: string[];
    };
    expect(manifest.transientFiles).toEqual(["outside/extra.ts"]);
    // Simulate a genuine legacy v3 manifest, which persisted transientFiles as absolute paths.
    manifest.version = 3;
    manifest.transientFiles = [normalize(outsideFile)];
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    await renameProjectTree(sourceRoot, movedRoot);
    const movedOutsideFile = path.join(movedRoot, "outside", "extra.ts");
    // Force a genuine content change so the incremental diff/manifest-rewrite path runs
    // instead of the whole-snapshot fast path (which leaves manifest.json untouched when
    // nothing changed and would otherwise mask this migration).
    await fsp.writeFile(path.join(movedRoot, "entry.ts"), "export const entry = 2;\n", "utf8");

    const rebuilt = await buildProjectIndexIncremental(movedRoot, {
      cache: "disk",
      threads: 1,
      additionalFiles: [movedOutsideFile],
    });

    expect(rebuilt.byFile.has(fileIdentityKey(normalize(movedOutsideFile)))).toBe(true);
    const rebuiltManifest = JSON.parse(await fsp.readFile(manifestPathFor(movedRoot), "utf8")) as {
      version: number;
      transientFiles?: string[];
    };
    expect(rebuiltManifest.version).toBe(MANIFEST_VERSION);
    expect(rebuiltManifest.transientFiles).toEqual(["outside/extra.ts"]);
  });
  it("skips resolver environment fingerprinting when disk caching is off", async () => {
    const root = await mkTmpDir("dg-node-modules-no-cache-");
    const entryFile = path.join(root, "entry.ts");
    const fingerprint = vi.spyOn(resolverEnvironment, "readResolverEnvironment");
    try {
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });
      expect(fingerprint).toHaveBeenCalledTimes(1);
      fingerprint.mockClear();

      await buildProjectIndex(root, { cache: "off", threads: 1, graph: { resolveNodeModules: true } });

      expect(fingerprint).not.toHaveBeenCalled();
    } finally {
      fingerprint.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("skips the incremental resolver scan before a missing-manifest fallback", async () => {
    const root = await mkTmpDir("dg-node-modules-missing-manifest-");
    const entryFile = path.join(root, "entry.ts");
    const fingerprint = vi.spyOn(resolverEnvironment, "readResolverEnvironment");
    try {
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });
      await fsp.rm(path.join(root, ".codegraph"), { recursive: true, force: true });
      fingerprint.mockClear();

      await buildProjectIndexIncremental(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });

      expect(fingerprint).toHaveBeenCalledTimes(1);
    } finally {
      fingerprint.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("declines an unbounded node-module resolver environment", async () => {
    const root = await mkTmpDir("dg-node-modules-limit-");
    const files = Array.from({ length: 2_048 }, (_, index) =>
      path.join(root, "packages", `package-${index}`, "src", "entry.ts"),
    );

    await expect(
      resolverEnvironment.readResolverEnvironment(root, files, { graph: { resolveNodeModules: true } }, undefined),
    ).resolves.toMatchObject({ fingerprint: null });
  });

  it("bounds resolver fingerprint reads for oversized lockfiles", async () => {
    const root = await mkTmpDir("dg-node-modules-hash-cap-");
    const lockPath = path.join(root, "package-lock.json");
    const sampleBytes = 4 * 1024;
    const oversizedLock = Buffer.concat([
      Buffer.alloc(sampleBytes, 0x61),
      Buffer.alloc(1_048_576, 0x62),
      Buffer.alloc(sampleBytes, 0x63),
    ]);
    const readLengths: number[] = [];
    const open = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      if (path.resolve(String(target)) === lockPath) {
        const originalRead = handle.read.bind(handle);
        // FileHandle.read is overloaded (positional and options forms); this stub only
        // needs the positional one, which no single implementation signature can express.
        handle.read = (async <T extends NodeJS.ArrayBufferView>(
          buffer: T,
          offset?: number | null,
          length?: number | null,
          position?: number | null,
        ): Promise<fsp.FileReadResult<T>> => {
          if (typeof length === "number") readLengths.push(length);
          return await originalRead(buffer, offset, length, position);
        }) as typeof handle.read;
      }
      return handle;
    });
    try {
      await fsp.mkdir(path.join(root, "node_modules"), { recursive: true });
      await fsp.writeFile(lockPath, oversizedLock);

      const { fingerprint: first } = await resolverEnvironment.readResolverEnvironment(
        root,
        [],
        { graph: { resolveNodeModules: true } },
        undefined,
      );
      const { fingerprint: second } = await resolverEnvironment.readResolverEnvironment(
        root,
        [],
        { graph: { resolveNodeModules: true } },
        undefined,
      );

      expect(first).toBeTruthy();
      expect(second).toBe(first);
      expect(readLengths).toEqual([sampleBytes, sampleBytes, sampleBytes, sampleBytes]);
      expect(readLengths.every((length) => length <= 1_048_576)).toBe(true);
    } finally {
      openSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reads small resolver fingerprint inputs once", async () => {
    const root = await mkTmpDir("dg-node-modules-small-read-");
    const lockPath = path.join(root, "package-lock.json");
    const bytes = 512;
    const readLengths: number[] = [];
    const open = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      if (path.resolve(String(target)) === lockPath) {
        const read = handle.read.bind(handle);
        // See the note above: only the positional overload is exercised here.
        handle.read = (async <T extends NodeJS.ArrayBufferView>(
          buffer: T,
          offset?: number | null,
          length?: number | null,
          position?: number | null,
        ): Promise<fsp.FileReadResult<T>> => {
          if (typeof length === "number") readLengths.push(length);
          return await read(buffer, offset, length, position);
        }) as typeof handle.read;
      }
      return handle;
    });
    try {
      await fsp.mkdir(path.join(root, "node_modules"), { recursive: true });
      await fsp.writeFile(lockPath, Buffer.alloc(bytes, 0x61));

      await resolverEnvironment.readResolverEnvironment(root, [], { graph: { resolveNodeModules: true } }, undefined);
      await resolverEnvironment.readResolverEnvironment(root, [], { graph: { resolveNodeModules: true } }, undefined);

      expect(readLengths).toEqual([bytes, bytes]);
    } finally {
      openSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reuses nested node-module caches after manifest paths are rebased", async () => {
    const root = await mkTmpDir("dg-node-modules-reuse-");
    const entryFile = path.join(root, "packages", "app", "src", "entry.ts");
    // The full build derives this nested node_modules root from absolute discovered paths.
    // Incremental reuse receives rebased manifest paths and must derive the same root.
    const packageDir = path.join(root, "packages", "app", "node_modules", "example-package");
    const packageJson = path.join(packageDir, "package.json");
    const firstEntry = path.join(packageDir, "first.js");
    try {
      await fsp.mkdir(packageDir, { recursive: true });
      await fsp.mkdir(path.dirname(entryFile), { recursive: true });
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await fsp.writeFile(packageJson, JSON.stringify({ main: "./first.js" }), "utf8");
      await fsp.writeFile(firstEntry, "export const value = 1;\n", "utf8");

      await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });
      const report: BuildReport = { timings: {} };
      const reused = await buildProjectIndexIncremental(root, {
        cache: "disk",
        threads: 1,
        graph: { resolveNodeModules: true },
        report,
      });

      expect(report.manifest?.reused).toBe(true);
      expect(report.manifest?.reason).not.toBe("resolverEnvironmentChanged");
      expect(report.files?.cached).toBe(1);
      expect(report.files?.parsed).toBe(0);
      expect(
        reused.graph.edges.some(
          (edge) =>
            edge.from === normalize(entryFile) && edge.to.type === "file" && edge.to.path === normalize(firstEntry),
        ),
      ).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes memory-cached node-module edges when an installed package manifest changes", async () => {
    const root = await mkTmpDir("dg-node-modules-memory-refresh-");
    const entryFile = path.join(root, "entry.ts");
    const packageDir = path.join(root, "node_modules", "example-package");
    const packageJson = path.join(packageDir, "package.json");
    const firstEntry = path.join(packageDir, "first.js");
    const replacementEntry = path.join(packageDir, "replacement.js");
    try {
      await fsp.mkdir(packageDir, { recursive: true });
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await fsp.writeFile(packageJson, JSON.stringify({ main: "./first.js" }), "utf8");
      await fsp.writeFile(firstEntry, "export const value = 1;\n", "utf8");
      await fsp.writeFile(replacementEntry, "export const value = 2;\n", "utf8");

      await buildProjectIndex(root, { cache: "memory", threads: 1, graph: { resolveNodeModules: true } });
      await fsp.writeFile(packageJson, JSON.stringify({ main: "./replacement.js" }), "utf8");

      const report: BuildReport = { timings: {} };
      const refreshed = await buildProjectIndex(root, {
        cache: "memory",
        threads: 1,
        graph: { resolveNodeModules: true },
        report,
      });

      expect(report.files?.parsed).toBe(RUST_ENGINE ? 0 : 1);
      expect(
        refreshed.graph.edges.some(
          (edge) =>
            edge.from === normalize(entryFile) &&
            edge.to.type === "file" &&
            edge.to.path === normalize(replacementEntry),
        ),
      ).toBe(true);
      expect(
        refreshed.graph.edges.some(
          (edge) =>
            edge.from === normalize(entryFile) && edge.to.type === "file" && edge.to.path === normalize(firstEntry),
        ),
      ).toBe(false);
    } finally {
      buildCache.clearMemoryCache();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes resolved node-module edges when an installed package manifest changes", async () => {
    const root = await mkTmpDir("dg-node-modules-refresh-");
    const entryFile = path.join(root, "entry.ts");
    const packageDir = path.join(root, "node_modules", "example-package");
    const packageJson = path.join(packageDir, "package.json");
    const firstEntry = path.join(packageDir, "first.js");
    const replacementEntry = path.join(packageDir, "replacement.js");
    try {
      await fsp.mkdir(packageDir, { recursive: true });
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await fsp.writeFile(packageJson, JSON.stringify({ main: "./first.js" }), "utf8");
      await fsp.writeFile(firstEntry, "export const value = 1;\n", "utf8");
      await fsp.writeFile(replacementEntry, "export const value = 2;\n", "utf8");

      await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });
      const manifestBefore = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as {
        resolverEnvironmentFingerprint?: string;
      };
      await fsp.writeFile(packageJson, JSON.stringify({ main: "./replacement.js" }), "utf8");

      const report: BuildReport = { timings: {} };
      const refreshed = await buildProjectIndexIncremental(root, {
        cache: "disk",
        threads: 1,
        graph: { resolveNodeModules: true },
        report,
      });
      const manifestAfter = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as {
        resolverEnvironmentFingerprint?: string;
      };

      expect(report.files?.parsed).toBe(RUST_ENGINE ? 0 : 1);
      expect(manifestAfter.resolverEnvironmentFingerprint).not.toBe(manifestBefore.resolverEnvironmentFingerprint);
      expect(
        refreshed.graph.edges.some(
          (edge) =>
            edge.from === normalize(entryFile) &&
            edge.to.type === "file" &&
            edge.to.path === normalize(replacementEntry),
        ),
      ).toBe(true);
      expect(
        refreshed.graph.edges.some(
          (edge) =>
            edge.from === normalize(entryFile) && edge.to.type === "file" && edge.to.path === normalize(firstEntry),
        ),
      ).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("rebuilds a resolver-enabled manifest written before the environment fingerprint existed", async () => {
    const root = await mkTmpDir("dg-node-modules-manifest-migration-");
    const entryFile = path.join(root, "entry.ts");
    const packageDir = path.join(root, "node_modules", "example-package");
    try {
      await fsp.mkdir(packageDir, { recursive: true });
      await fsp.writeFile(entryFile, 'import { value } from "example-package";\nexport { value };\n', "utf8");
      await fsp.writeFile(path.join(packageDir, "package.json"), JSON.stringify({ main: "./index.js" }), "utf8");
      await fsp.writeFile(path.join(packageDir, "index.js"), "export const value = 1;\n", "utf8");
      await buildProjectIndex(root, { cache: "disk", threads: 1, graph: { resolveNodeModules: true } });

      const manifestPath = manifestPathFor(root);
      const olderManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as Record<string, unknown>;
      delete olderManifest.resolverEnvironmentFingerprint;
      await fsp.writeFile(manifestPath, JSON.stringify(olderManifest), "utf8");

      const report: BuildReport = { timings: {} };
      await buildProjectIndexIncremental(root, {
        cache: "disk",
        threads: 1,
        graph: { resolveNodeModules: true },
        report,
      });
      const migratedManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as {
        resolverEnvironmentFingerprint?: string;
      };

      expect(report.files?.parsed).toBe(RUST_ENGINE ? 0 : 1);
      expect(migratedManifest.resolverEnvironmentFingerprint).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("uses discovered workspace manifests without rediscovering excluded package manifests", async () => {
    const root = await mkTmpDir("dg-workspace-manifest-inputs-");
    const packageA = path.join(root, "packages", "a", "package.json");
    const packageB = path.join(root, "packages", "b", "package.json");
    const excludedPackage = path.join(root, "packages", "excluded", "package.json");
    try {
      await fsp.mkdir(path.dirname(packageA), { recursive: true });
      await fsp.mkdir(path.dirname(packageB), { recursive: true });
      await fsp.mkdir(path.dirname(excludedPackage), { recursive: true });
      await fsp.writeFile(
        packageA,
        JSON.stringify({ name: "@example/a", dependencies: { "@example/b": "1.0.0" } }),
        "utf8",
      );
      await fsp.writeFile(packageB, JSON.stringify({ name: "@example/b" }), "utf8");
      await fsp.writeFile(
        excludedPackage,
        JSON.stringify({ name: "@example/excluded", dependencies: { "@example/b": "1.0.0" } }),
        "utf8",
      );
      const fromDiscoveredFiles = await buildCache.collectWorkspaceManifestDependencyEdges(
        root,
        [normalize(packageA), normalize(packageB)],
        { ignoreGlobs: ["packages/excluded/**"] },
      );
      const fromFallbackDiscovery = await buildCache.collectWorkspaceManifestDependencyEdges(root, undefined, {
        ignoreGlobs: ["packages/excluded/**"],
      });

      expect(fromDiscoveredFiles).toEqual(fromFallbackDiscovery);
      expect(fromDiscoveredFiles).toEqual([
        { from: normalize(packageA), to: { type: "file" as const, path: normalize(packageB) }, raw: "@example/b" },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("omits the content hash from a non-strict signature when no cache consumer requires one", async () => {
    const root = await mkTmpDir("dg-no-content-hash-");
    const file = path.join(root, "entry.ts");
    try {
      await fsp.writeFile(file, "export const value = 1;\n", "utf8");
      const stat = await fsp.stat(file);
      const signature = await buildCache.fileSignature(file, false);

      expect(signature.contentHash).toBeUndefined();
      expect(signature.cacheSig).toBe(`${stat.mtimeMs}:${stat.size}`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
