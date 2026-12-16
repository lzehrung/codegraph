import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { cacheRoot } from "../src/indexer/build-cache/location.js";
import type { IndexManifest } from "../src/indexer/build-cache/manifest.js";
import { moduleRowHasOwner, unownedModuleRowKey } from "../src/indexer/build-cache/module-cache.js";
import type { IncrementalBuildOptions } from "../src/indexer/types.js";
import { sortProjectFiles } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
const diskCaches: Array<{ root: string; cacheDir: string }> = [];

afterEach(async () => {
  for (const { root, cacheDir } of diskCaches.splice(0)) closeDiskCacheDatabase(root, { cache: "disk", cacheDir });
  clearMemoryCache();
  await roots.cleanup();
});

const SAMPLES = fileURLToPath(new URL("./samples", import.meta.url));
const EDITED_FILE = path.join("astro", "util.ts");

type Project = { root: string; cacheDir: string };

type CacheArtifacts = {
  publicationId: string;
  /** Ordered manifest JSON without the write clock or publication IDs. */
  manifest: string;
  manifestKeys: { files: string[] };
  snapshotText: string;
  /**
   * The snapshot without its analysis summary and report. Those record how this build ran (how many files it parsed
   * natively against how many a cache served), so an update and a cold build of one tree differ there, in content.
   */
  snapshotBody: string;
  bloomFile: Buffer;
  snapshotKeys: { fileSignatures: string[]; bloomFilters: string[] };
};

async function copySamples(): Promise<Project> {
  const root = await roots.create("cg-key-order-");
  const cacheDir = await roots.create("cg-key-order-cache-");
  await fsp.cp(SAMPLES, root, { recursive: true });
  return { root, cacheDir };
}

function options(project: Project, extra: Partial<IncrementalBuildOptions> = {}): IncrementalBuildOptions {
  diskCaches.push(project);
  // Four workers finish files in an order that differs from run to run, which is what orders an unsorted map.
  return { cache: "disk", cacheDir: project.cacheDir, threads: 4, nativeThreads: 1, logLevel: "silent", ...extra };
}

async function coldBuild(project: Project): Promise<void> {
  await buildProjectIndex(project.root, options(project));
  closeDiskCacheDatabase(project.root, { cache: "disk", cacheDir: project.cacheDir });
}

async function warmBuild(project: Project): Promise<void> {
  await buildProjectIndexIncremental(project.root, options(project));
  closeDiskCacheDatabase(project.root, { cache: "disk", cacheDir: project.cacheDir });
}

async function readArtifacts(project: Project): Promise<CacheArtifacts> {
  const dir = cacheRoot(project.root, { cache: "disk", cacheDir: project.cacheDir });
  const manifestText = await fsp.readFile(path.join(dir, "manifest.json"), "utf8");
  const snapshotFile = await fsp.readFile(path.join(dir, "project-index-snapshot.json"));
  const bloomFile = await fsp.readFile(path.join(dir, "bloom-filters.json"));
  const manifest = JSON.parse(manifestText) as IndexManifest;
  const snapshot = JSON.parse(brotliDecompressSync(snapshotFile).toString("utf8")) as {
    publicationId?: string;
    fileSignatures: Record<string, { rowKey?: string }>;
    bloomFilters: Record<string, unknown>;
    analysis?: unknown;
    analysisReport?: unknown;
  };
  const publicationId = manifest.publicationId;
  if (!publicationId) throw new Error("Expected a published manifest.");
  expect(snapshot.publicationId).toBe(publicationId);
  for (const [file, signature] of Object.entries(snapshot.fileSignatures)) {
    const owner = manifest.files[file]?.rowOwner;
    const { rowKey } = signature;
    if (rowKey === undefined) {
      expect(owner, file).toBeUndefined();
      continue;
    }
    expect(moduleRowHasOwner(rowKey, owner), file).toBe(true);
    signature.rowKey = unownedModuleRowKey(rowKey);
  }
  // Independent publications have different IDs. Keep every ordered field, but normalize the ownership values.
  manifest.publicationId = "";
  snapshot.publicationId = "";
  manifest.updatedAt = 0;
  for (const entry of Object.values(manifest.files)) {
    if (entry.rowOwner !== undefined) entry.rowOwner = "";
  }
  const { analysis: _analysis, analysisReport: _analysisReport, ...body } = snapshot;
  return {
    publicationId,
    manifest: JSON.stringify(manifest),
    manifestKeys: { files: Object.keys(manifest.files) },
    snapshotText: JSON.stringify(snapshot),
    snapshotBody: JSON.stringify(body),
    bloomFile,
    snapshotKeys: {
      fileSignatures: Object.keys(snapshot.fileSignatures),
      bloomFilters: Object.keys(snapshot.bloomFilters),
    },
  };
}

function expectListingOrder(artifacts: CacheArtifacts): void {
  const { files } = artifacts.manifestKeys;
  const { fileSignatures, bloomFilters } = artifacts.snapshotKeys;
  expect(files.length).toBeGreaterThan(40);
  expect(files).toEqual(sortProjectFiles(files));
  expect(fileSignatures).toEqual(sortProjectFiles(fileSignatures));
  expect(bloomFilters).toEqual(sortProjectFiles(bloomFilters));
}

/** `wholeFiles`: also compare the full decoded snapshot, including the analysis reports of two like builds. */
function expectIdentical(actual: CacheArtifacts, expected: CacheArtifacts, wholeFiles: boolean): void {
  expect(actual.manifestKeys.files).toEqual(expected.manifestKeys.files);
  expect(actual.snapshotKeys.fileSignatures).toEqual(expected.snapshotKeys.fileSignatures);
  expect(actual.snapshotKeys.bloomFilters).toEqual(expected.snapshotKeys.bloomFilters);
  expect(actual.manifest).toBe(expected.manifest);
  expect(actual.snapshotBody).toBe(expected.snapshotBody);
  expect(actual.publicationId).not.toBe(expected.publicationId);
  if (wholeFiles) expect(actual.snapshotText).toBe(expected.snapshotText);
  expect(actual.bloomFile.equals(expected.bloomFile)).toBe(true);
}

async function editFile(project: Project): Promise<void> {
  const file = path.join(project.root, EDITED_FILE);
  await fsp.appendFile(file, "\nexport const keyOrderEdit = 1;\n");
}

describe("disk-cache artifact key order", () => {
  it("writes the manifest, snapshot, and Bloom filters in listing order, the same for two cold builds", async () => {
    const first = await copySamples();
    const second = { root: first.root, cacheDir: await roots.create("cg-key-order-cache-") };
    await coldBuild(first);
    await coldBuild(second);
    const firstArtifacts = await readArtifacts(first);
    const secondArtifacts = await readArtifacts(second);
    expectListingOrder(firstArtifacts);
    expectListingOrder(secondArtifacts);
    expectIdentical(secondArtifacts, firstArtifacts, true);
  });

  it("writes an update after no change in the order of the cold build", async () => {
    const project = await copySamples();
    const reference = { root: project.root, cacheDir: await roots.create("cg-key-order-cache-") };
    await coldBuild(project);
    await warmBuild(project);
    await coldBuild(reference);
    expectIdentical(await readArtifacts(project), await readArtifacts(reference), false);
  });

  it("writes an update after one edited file in the order of a cold build of the edited tree", async () => {
    const project = await copySamples();
    const reference = { root: project.root, cacheDir: await roots.create("cg-key-order-cache-") };
    await coldBuild(project);
    await editFile(project);
    await warmBuild(project);
    await coldBuild(reference);
    const updated = await readArtifacts(project);
    expectListingOrder(updated);
    expectIdentical(updated, await readArtifacts(reference), false);
  });
});
