import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  type BuildReport,
  type ProjectIndex,
} from "../src/index.js";
import * as edgeCollector from "../src/graph-edge-collector.js";
import * as buildCache from "../src/indexer/build-cache.js";
import { clearMemoryCache, closeDiskCacheDatabase, peekCachedModule } from "../src/indexer/build-cache.js";
import { edgeKey, toRelativeEdge } from "../src/indexer/shared.js";
import type { BuildOptions } from "../src/indexer/types.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { isFilePathWithinRoot, normalizePath } from "../src/util/paths.js";
import {
  bindings,
  edges,
  moveFile,
  probeAnswers,
  snapshotOf,
  writeFiles,
  type ProbeSites,
  type ProbedAnswers,
} from "./helpers/warm-builds.js";

// A build over an explicit file list omits files without deleting them, so it keeps a deleted file's cached row.
// A file that returns then looks like an unchanged hit, and the importers that bound the file as missing keep that
// binding. These tests delete, restore, edit and move a target between builds over file lists, in the memory cache,
// the disk cache, and a disk cache another process reopens, with and without Git, and compare every consumer's answer
// with a cold build of the same list.

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

type CacheMode = "memory" | "disk" | "disk reopened";
const CACHE_MODES: readonly CacheMode[] = ["memory", "disk", "disk reopened"];
const MATRIX = CACHE_MODES.flatMap((mode) => [false, true].map((git) => ({ mode, git })));
const DISK_MATRIX = MATRIX.filter(({ mode }) => mode !== "memory");

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

type Fixture = { root: string; options: BuildOptions; mode: CacheMode };

async function createFixture(
  files: Record<string, string>,
  { mode, git }: { mode: CacheMode; git: boolean },
): Promise<Fixture> {
  const root = await roots.create("cg-file-list-restore-");
  await writeFiles(root, files);
  if (git) {
    runGit(root, ["init", "-q"]);
    runGit(root, ["config", "core.autocrlf", "false"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "base"]);
  }
  const cacheDir = await roots.create("cg-file-list-restore-cache-");
  const options: BuildOptions =
    mode === "memory" ? { ...SETTINGS, cache: "memory" } : { ...SETTINGS, cache: "disk", cacheDir };
  return { root, options, mode };
}

/** What a process that reopens the disk cache starts with: the module rows on disk and nothing in memory. */
function reopen(fixture: Fixture): void {
  if (fixture.mode !== "disk reopened") return;
  closeDiskCacheDatabase(fixture.root, fixture.options);
  clearMemoryCache();
}

const absolute = (fixture: Fixture, files: readonly string[]): string[] =>
  files.map((file) => path.join(fixture.root, file));

async function listBuild(fixture: Fixture, files: readonly string[], report?: BuildReport): Promise<ProjectIndex> {
  reopen(fixture);
  const options = report ? { ...fixture.options, report } : fixture.options;
  return await buildProjectIndexFromFiles(fixture.root, absolute(fixture, files), options);
}

/** Every edge of the detailed symbol graph, as `label from -> to`, sorted. */
function detailedGraphEdges(root: string, snapshot: Awaited<ReturnType<typeof snapshotOf>>): string[] {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  const { nodes, edges: graphEdges } = snapshot.symbolGraph;
  return graphEdges
    .map((edge) => {
      const from = nodes.get(edge.from);
      const to = nodes.get(edge.to);
      return `${edge.label} ${relative(from?.file ?? "")}::${from?.name} -> ${relative(to?.file ?? "")}::${to?.name}`;
    })
    .sort();
}

/**
 * The answers of a warm build and of a cold build over the same list, which must be equal: every consumer's answer,
 * each module's import bindings, the file graph, and every edge of the detailed graph. Returns the cold answers and the
 * report of the warm build.
 */
async function checkList(
  fixture: Fixture,
  label: string,
  files: readonly string[],
  probe: ProbeSites,
): Promise<{ answers: ProbedAnswers; report: BuildReport }> {
  const report: BuildReport = { timings: {} };
  const warm = await listBuild(fixture, files, report);
  const cold = await buildProjectIndexFromFiles(fixture.root, absolute(fixture, files), { ...SETTINGS, cache: "off" });
  return { answers: await checkAnswers(fixture.root, label, warm, cold, probe), report };
}

async function checkAnswers(
  root: string,
  label: string,
  warm: ProjectIndex,
  cold: ProjectIndex,
  probe: ProbeSites,
): Promise<ProbedAnswers> {
  const warmSnapshot = await snapshotOf(root, warm);
  const coldSnapshot = await snapshotOf(root, cold);
  const warmAnswers = await probeAnswers(root, warmSnapshot, probe);
  const coldAnswers = await probeAnswers(root, coldSnapshot, probe);
  expect(warmAnswers, label).toEqual(coldAnswers);
  expect(bindings(warm, root), `${label}: bindings`).toEqual(bindings(cold, root));
  expect(edges(warm, root), `${label}: file graph`).toEqual(edges(cold, root));
  expect(detailedGraphEdges(root, warmSnapshot), `${label}: detailed graph`).toEqual(
    detailedGraphEdges(root, coldSnapshot),
  );
  return coldAnswers;
}

async function checkDelta(fixture: Fixture, before: ProjectIndex, cold: ProjectIndex): Promise<void> {
  reopen(fixture);
  const { root, options } = fixture;
  const delta = await buildGraphDelta(root, options);
  expect(delta.requiresFullGraph).toBeUndefined();
  const keys = (index: ProjectIndex) => index.graph.edges.map((edge) => edgeKey(toRelativeEdge(root, edge)));
  const held = new Set(keys(before));
  for (const edge of delta.removed) expect(held.delete(edgeKey(edge))).toBe(true);
  for (const edge of delta.added) {
    const key = edgeKey(edge);
    expect(held.has(key)).toBe(false);
    held.add(key);
  }
  expect(held).toEqual(new Set(keys(cold)));
}

/** How many modules an unchanged build over `files` reuses. Files that have no module row never count. */
async function reusedModules(fixture: Fixture, files: readonly string[]): Promise<number> {
  const report: BuildReport = { timings: {} };
  await listBuild(fixture, files, report);
  return report.files?.cached ?? 0;
}

/**
 * How many modules the second of two unchanged builds over `files` reuses in a fixture of its own, so that this
 * count does not change the cache of the build under test.
 */
async function steadyReuse(files: Record<string, string>, listed: readonly string[], mode: CacheMode): Promise<number> {
  const baseline = await createFixture(files, { mode, git: false });
  await listBuild(baseline, listed);
  return await reusedModules(baseline, listed);
}

/** An unchanged build reuses as many modules as a fresh project does, so no importer is extracted again. */
async function expectSteadyReuse(
  fixture: Fixture,
  label: string,
  files: readonly string[],
  steady: number,
): Promise<void> {
  expect(await reusedModules(fixture, files), label).toBe(steady);
}

const GREET = (value: number): string => `export function greet() { return ${value}; }\n`;
const MAIN = 'import { greet } from "../pkg";\nexport function use() { return greet(); }\n';

describe("a directory import after its target is deleted and restored", () => {
  const FILES = { "src/main.ts": MAIN, "pkg/index.ts": GREET(1), "decoy/index.ts": GREET(99) };
  const ALL = ["decoy/index.ts", "pkg/index.ts", "src/main.ts"];
  const WITHOUT_TARGET = ["decoy/index.ts", "src/main.ts"];
  const USE = { file: "src/main.ts", line: 2, token: "greet" };
  const TARGET = { file: "pkg/index.ts", line: 1, token: "greet" };
  const DECOY = { file: "decoy/index.ts", line: 1, token: "greet" };
  const PRESENT: ProbeSites = { uses: [USE], declarations: [TARGET, DECOY], rename: true, newName: "repaint" };
  const ABSENT: ProbeSites = { uses: [USE], declarations: [DECOY], rename: true, newName: "repaint" };
  const PACKAGE_FILE = "pkg/package.json";
  const FILES_WITH_PACKAGE = { ...FILES, [PACKAGE_FILE]: '{"name":"pkg","main":"./index.ts"}\n' };

  function expectTargetBound(answers: ProbedAnswers, label: string): void {
    expect(answers.gotos, label).toEqual(["pkg/index.ts:1:17"]);
    expect(answers.references[0], label).toEqual({
      coverage: "complete",
      sites: ["pkg/index.ts:1:17", "src/main.ts:1:10", "src/main.ts:2:32"],
    });
    // The same-named declaration keeps only its own site.
    expect(answers.references[1], label).toEqual({ coverage: "complete", sites: ["decoy/index.ts:1:17"] });
    expect(answers.calls, label).toEqual(["src/main.ts:use -> pkg/index.ts:greet @src/main.ts:2:32"]);
    expect(answers.renames[0], label).toMatchObject({ safe: true });
  }

  function expectTargetMissing(answers: ProbedAnswers, label: string): void {
    expect(answers.gotos, label).toEqual(["not_found"]);
    expect(answers.references[0], label).toEqual({
      coverage: "partial",
      sites: ["decoy/index.ts:1:17"],
      unaccountedOccurrence: "src/main.ts:1:10",
    });
    expect(answers.calls, label).toEqual([]);
  }

  it.each(MATRIX)("answers like a cold build at every step ($mode cache, Git $git)", async ({ mode, git }) => {
    const fixture = await createFixture(FILES, { mode, git });
    const target = path.join(fixture.root, "pkg/index.ts");
    expectTargetBound((await checkList(fixture, "seed", ALL, PRESENT)).answers, "seed");
    const steady = await steadyReuse(FILES, ALL, mode);
    expect(steady).toBe(ALL.length);

    await moveFile(fixture.root, "pkg/index.ts", "decoy/away.ts");
    expectTargetMissing(
      (await checkList(fixture, "moved away", [...WITHOUT_TARGET, "decoy/away.ts"], ABSENT)).answers,
      "moved away",
    );
    await moveFile(fixture.root, "decoy/away.ts", "pkg/index.ts");
    expectTargetBound((await checkList(fixture, "moved back", ALL, PRESENT)).answers, "moved back");
    await expectSteadyReuse(fixture, "moved back, unchanged", ALL, steady);

    await fsp.rm(target);
    expectTargetMissing((await checkList(fixture, "deleted", WITHOUT_TARGET, ABSENT)).answers, "deleted");
    await writeFiles(fixture.root, { "pkg/index.ts": GREET(1) });
    expectTargetBound((await checkList(fixture, "restored", ALL, PRESENT)).answers, "restored");
    await expectSteadyReuse(fixture, "restored, unchanged", ALL, steady);

    await fsp.rm(target);
    expectTargetMissing((await checkList(fixture, "deleted again", WITHOUT_TARGET, ABSENT)).answers, "deleted again");
    await writeFiles(fixture.root, { "pkg/index.ts": GREET(100) });
    expectTargetBound((await checkList(fixture, "restored edited", ALL, PRESENT)).answers, "restored edited");
    await expectSteadyReuse(fixture, "restored edited, unchanged", ALL, steady);
  });

  it.each(MATRIX)(
    "follows a restoration after two lists with the target missing ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES_WITH_PACKAGE, { mode, git });
      const seed = await buildProjectIndex(fixture.root, fixture.options);
      await fsp.rm(path.join(fixture.root, TARGET.file));
      for (const label of ["deleted", "still deleted"]) {
        expectTargetMissing(
          (await checkList(fixture, label, [...WITHOUT_TARGET, PACKAGE_FILE], ABSENT)).answers,
          label,
        );
      }

      await writeFiles(fixture.root, { [TARGET.file]: FILES["pkg/index.ts"] });
      const probe: ProbeSites = { ...PRESENT, detail: true };
      const { answers } = await checkList(fixture, "restored", [...ALL, PACKAGE_FILE], probe);
      expectTargetBound(answers, "restored");
      expect(answers.renames).toEqual([
        { safe: true, sites: ["pkg/index.ts:1:17", "src/main.ts:1:10", "src/main.ts:2:32"], warnings: [] },
        { safe: true, sites: ["decoy/index.ts:1:17"], warnings: [] },
      ]);

      const cold = await buildProjectIndex(fixture.root, { ...SETTINGS, cache: "off" });
      if (mode !== "memory") await checkDelta(fixture, seed, cold);
      reopen(fixture);
      const updated = await buildProjectIndexIncremental(fixture.root, fixture.options);
      await checkAnswers(fixture.root, "reopened project", updated, cold, probe);
    },
  );

  it.each(MATRIX)(
    "keeps file edges current across repeated lists after a rename back ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES_WITH_PACKAGE, { mode, git });
      const { root, options } = fixture;
      const target = path.join(root, TARGET.file);
      const moved = "pkg/moved.ts";
      const all = [...ALL, PACKAGE_FILE];
      const withoutTarget = [...WITHOUT_TARGET, PACKAGE_FILE];
      const withMovedTarget = [...withoutTarget, moved];
      const present = { ...PRESENT, detail: true };
      const absent = { ...ABSENT, detail: true };
      const movedProbe = { ...absent, declarations: [DECOY, { ...TARGET, file: moved }] };
      const editedProbe = { ...present, declarations: [{ ...TARGET, token: "greetOther" }, DECOY] };
      const restore = () => writeFiles(root, { [TARGET.file]: FILES["pkg/index.ts"] });
      const checkProject = async (label: string, probe: ProbeSites, build = buildProjectIndexIncremental) => {
        reopen(fixture);
        const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
        return checkAnswers(root, label, await build(root, options), cold, probe);
      };
      const checkLists = async (label: string, files: readonly string[], probe: ProbeSites) => {
        const first = await listBuild(fixture, files);
        // Both lists see the same files and bytes. Keep the warm transitions, not a second identical cold build.
        const cold = await buildProjectIndexFromFiles(root, absolute(fixture, files), { ...SETTINGS, cache: "off" });
        await checkAnswers(root, `${label}:list-1`, first, cold, probe);
        return checkAnswers(root, `${label}:list-2`, await listBuild(fixture, files), cold, probe);
      };

      await checkProject("seed-whole", present, buildProjectIndex);
      await fsp.rm(target);
      await checkLists("delete", withoutTarget, absent);
      await restore();
      await checkProject("restore:incremental-first", present);

      await fsp.rm(target);
      await checkLists("delete2", withoutTarget, absent);
      await restore();
      await checkList(fixture, "restore2:list", all, present);
      await checkProject("restore2:incremental", present);

      await writeFiles(root, { [TARGET.file]: "export function greetOther() { return 1; }\n" });
      await checkLists("edit", all, editedProbe);
      await checkProject("edit:incremental", editedProbe);
      await restore();
      await checkList(fixture, "edit-restore:list", all, present);
      await checkProject("edit-restore:incremental", present);

      await moveFile(root, TARGET.file, moved);
      expectTargetMissing(await checkLists("rename", withMovedTarget, movedProbe), "rename:list-2");
      await checkProject("rename:incremental", movedProbe);
      await moveFile(root, moved, TARGET.file);
      const renamedBack = await checkLists("rename-back", all, present);
      expectTargetBound(renamedBack, "rename-back:list-2");
      expect(renamedBack.renames).toEqual([
        { safe: true, sites: ["pkg/index.ts:1:17", "src/main.ts:1:10", "src/main.ts:2:32"], warnings: [] },
        { safe: true, sites: ["decoy/index.ts:1:17"], warnings: [] },
      ]);
      await checkProject("rename-back:incremental", present);

      await moveFile(root, TARGET.file, moved);
      await checkLists("rename2", withMovedTarget, movedProbe);
      await moveFile(root, moved, TARGET.file);
      await checkProject("rename2-back:incremental-first", present);
      await checkProject("final:whole", present, buildProjectIndex);
    },
    // Repeated cold and warm builds hit the default deadline with Git on loaded Windows runners.
    120_000,
  );

  it("rechecks manifest rename-back edges in a two-file list with no module rows", async () => {
    const fixture = await createFixture(FILES_WITH_PACKAGE, { mode: "disk reopened", git: true });
    const { root, options } = fixture;
    const moved = "pkg/moved.ts";
    const scoped = [USE.file, TARGET.file];
    await buildProjectIndex(root, options);
    await moveFile(root, TARGET.file, moved);
    reopen(fixture);
    await buildProjectIndexIncremental(root, options);
    await moveFile(root, moved, TARGET.file);
    // Keep the manifest from the update, but leave neither file in the list with a module row.
    expect(buildCache.removeModulesFromCache(root, absolute(fixture, scoped), options)).toBe(true);

    const probe = { ...PRESENT, declarations: [TARGET] };
    const { answers } = await checkList(fixture, "rename-back:scoped", scoped, probe);
    expect(answers.gotos).toEqual(["pkg/index.ts:1:17"]);
    expect(answers.calls).toEqual(["src/main.ts:use -> pkg/index.ts:greet @src/main.ts:2:32"]);
  });

  it("protects a reopened snapshot row whose key predates the current resolver fingerprint", async () => {
    const fixture = await createFixture(FILES_WITH_PACKAGE, { mode: "disk reopened", git: true });
    const { root, options } = fixture;
    await buildProjectIndex(root, options);
    // This new directory changes the project fingerprint but not the row that the snapshot kept for src/main.ts.
    await writeFiles(root, {
      "extra/tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"demo":["./other"]}}}\n',
      "extra/other.ts": "export const other = 1;\n",
    });
    reopen(fixture);
    await buildProjectIndexIncremental(root, options);
    await fsp.rm(path.join(root, TARGET.file));
    for (const label of ["deleted", "still deleted"]) {
      expectTargetMissing((await checkList(fixture, label, [...WITHOUT_TARGET, PACKAGE_FILE], ABSENT)).answers, label);
    }

    await writeFiles(root, { [TARGET.file]: FILES["pkg/index.ts"] });
    reopen(fixture);
    const updated = await buildProjectIndexIncremental(root, options);
    const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
    const answers = await checkAnswers(root, "restored before any new list", updated, cold, PRESENT);
    expectTargetBound(answers, "restored before any new list");
  });

  it("keeps project rows reusable after a scoped and then a whole read-only list", async () => {
    const greeting = "<?php namespace Lib;\nclass Greeting {}\n";
    const files = {
      "composer.json": '{"autoload":{"psr-4":{"Lib\\\\":"pkg/"}}}\n',
      "pkg/Greeting.php": greeting,
      "src/main.php": "<?php\nuse Lib\\Greeting;\nfunction build() { return new Greeting(); }\n",
      "extra/composer.json": '{"autoload":{"psr-4":{"Extra\\\\":"src/"}}}\n',
      "extra/src/Other.php": "<?php namespace Extra;\nclass Other {}\n",
    };
    const probe: ProbeSites = {
      uses: [{ file: "src/main.php", line: 3, token: "Greeting" }],
      declarations: [{ file: "pkg/Greeting.php", line: 2, token: "Greeting" }],
      rename: true,
    };
    const fixture = await createFixture(files, { mode: "disk reopened", git: true });
    const { root, options } = fixture;
    await buildProjectIndex(root, options);
    // Omitting the nested Composer manifest makes the first list use a different resolver key from the project.
    const scoped = await checkList(
      fixture,
      "scoped list",
      ["composer.json", "pkg/Greeting.php", "src/main.php"],
      probe,
    );
    expect(scoped.answers.gotos).toEqual(["pkg/Greeting.php:2:7"]);
    const whole = await checkList(fixture, "whole list", Object.keys(files), probe);
    expect(whole.answers).toEqual(scoped.answers);

    await writeFiles(root, { "extra/src/Other.php": "<?php namespace Extra;\nclass Updated {}\n" });
    reopen(fixture);
    const report: BuildReport = { timings: {} };
    const warm = await buildProjectIndexIncremental(root, { ...options, report });
    const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
    expect(await checkAnswers(root, "one-file update", warm, cold, probe)).toEqual(whole.answers);
    expect(report.files?.parsed).toBe(1);
  });
});

describe("a forwarding barrel with a neighboring path import", () => {
  const FILES = {
    "barrel.ts":
      'import { missing } from "./pkg";\nexport { greet } from "./pkg/index.js";\nexport { nested } from "./pkg/nested";\nexport const unbound = missing;\n',
    "pkg/nested.ts": "export const nested = 1;\n",
    "real-use.ts": 'import { greet } from "./barrel";\nexport function use() { return greet(); }\n',
    "decoy.ts": GREET(99),
    "decoy-use.ts": 'import { greet } from "./decoy";\nexport function other() { return greet(); }\n',
  };
  const TARGET = { file: "pkg/index.ts", line: 1, token: "greet" };
  const DECOY = { file: "decoy.ts", line: 1, token: "greet" };
  const PRESENT: ProbeSites = {
    uses: [
      { file: "real-use.ts", line: 2, token: "greet" },
      { file: "decoy-use.ts", line: 2, token: "greet" },
    ],
    declarations: [TARGET, DECOY],
    rename: true,
    newName: "repaint",
  };
  const ABSENT: ProbeSites = { ...PRESENT, declarations: [DECOY] };

  function expectBound(answers: ProbedAnswers, label: string): void {
    expect(answers.gotos, label).toEqual(["pkg/index.ts:1:17", "decoy.ts:1:17"]);
    expect(answers.references, label).toEqual([
      { coverage: "complete", sites: ["barrel.ts:2:10", "pkg/index.ts:1:17", "real-use.ts:1:10", "real-use.ts:2:32"] },
      { coverage: "complete", sites: ["decoy-use.ts:1:10", "decoy-use.ts:2:34", "decoy.ts:1:17"] },
    ]);
    expect(answers.calls, label).toEqual([
      "decoy-use.ts:other -> decoy.ts:greet @decoy-use.ts:2:34",
      "real-use.ts:use -> pkg/index.ts:greet @real-use.ts:2:32",
    ]);
    expect(answers.renames[0], label).toEqual({
      safe: true,
      sites: ["barrel.ts:2:10", "pkg/index.ts:1:17", "real-use.ts:1:10", "real-use.ts:2:32"],
    });
  }

  it.each(CACHE_MODES)("reuses the barrel until its exact target returns (%s)", async (mode) => {
    const fixture = await createFixture(FILES, { mode, git: false });
    const withoutTarget = Object.keys(FILES);
    const all = [...withoutTarget, TARGET.file];
    expect((await checkList(fixture, "seed", withoutTarget, ABSENT)).answers.gotos).toEqual([
      "not_found",
      "decoy.ts:1:17",
    ]);
    await expectSteadyReuse(fixture, "unchanged", withoutTarget, withoutTarget.length);
    await expectSteadyReuse(fixture, "unchanged again", withoutTarget, withoutTarget.length);

    await writeFiles(fixture.root, { [TARGET.file]: GREET(1) });
    await listBuild(fixture, [TARGET.file]);
    expectBound((await checkList(fixture, "widened", all, PRESENT)).answers, "widened");

    await fsp.rm(path.join(fixture.root, TARGET.file));
    const deleted = await checkList(fixture, "deleted", withoutTarget, ABSENT);
    expect(deleted.answers.gotos).toEqual(["not_found", "decoy.ts:1:17"]);
    expect(deleted.answers.calls).toEqual(["decoy-use.ts:other -> decoy.ts:greet @decoy-use.ts:2:34"]);
    await writeFiles(fixture.root, { [TARGET.file]: GREET(1) });
    expectBound((await checkList(fixture, "restored", all, PRESENT)).answers, "restored");
  });

  const rubyFiles = {
    "barrel.rb": "require_relative 'pkg'\nrequire_relative 'pkg/nested'\n",
    "pkg/nested.rb": "class Nested\nend\n",
    "real-use.rb": "require_relative 'barrel'\nNested.new\n",
    "decoy.rb": "class Nested\nend\n",
    "decoy-use.rb": "require_relative 'decoy'\nNested.new\n",
  };
  const workCases = CACHE_MODES.flatMap((mode) => [
    { mode, step: "unchanged", changed: false },
    { mode, step: "one-file edit", changed: true },
  ]);

  it.each(workCases)("collects edges and probes paths once on a $step list ($mode)", async ({ mode, changed }) => {
    useTypeScriptEngine("file edge collector");
    async function measure(barrel: string) {
      const fixture = await createFixture({ ...rubyFiles, "barrel.rb": barrel }, { mode, git: false });
      const listed = Object.keys(rubyFiles);
      await listBuild(fixture, listed);
      if (changed) await writeFiles(fixture.root, { "decoy.rb": "class Nested\n  def run; end\nend\n" });

      const readEdges = vi.spyOn(edgeCollector, "collectEdgesForFile");
      const realpath = vi.spyOn(fsp, "realpath");
      const stat = vi.spyOn(fsp, "stat");
      const lstat = vi.spyOn(fsp, "lstat");
      const access = vi.spyOn(fsp, "access");
      const projectCalls = (calls: ReadonlyArray<readonly unknown[]>): number =>
        calls.filter(([file]) => typeof file === "string" && isFilePathWithinRoot(fixture.root, file)).length;
      try {
        const report: BuildReport = { timings: {} };
        await listBuild(fixture, listed, report);
        return {
          collected: readEdges.mock.calls.map(([file]) => normalizePath(path.relative(fixture.root, file))).sort(),
          realpath: projectCalls(realpath.mock.calls),
          stat: projectCalls(stat.mock.calls) + projectCalls(lstat.mock.calls),
          access: projectCalls(access.mock.calls),
          reused: report.files?.cached,
        };
      } finally {
        for (const spy of [readEdges, realpath, stat, lstat, access]) spy.mockRestore();
        closeDiskCacheDatabase(fixture.root, fixture.options);
      }
    }

    // These specifiers name the same directory. Only `pkg` prefixes the resolving `pkg/nested` edge.
    const control = await measure(rubyFiles["barrel.rb"].replace("'pkg'", "'pkg/.'"));
    const measured = await measure(rubyFiles["barrel.rb"]);
    expect(measured).toEqual(control);
    expect(measured.collected).toEqual(Object.keys(rubyFiles).sort());
    expect(measured.reused).toBe(Object.keys(rubyFiles).length - Number(changed));
  });
});

it.each(CACHE_MODES)("does not probe omitted C headers on a one-file hit (%s)", async (mode) => {
  useTypeScriptEngine("resolver reads");
  const fixture = await createFixture(
    {
      "main.c": '#include "used.h"\nint main(void) { return value(); }\n',
      "used.h": "int value(void);\n",
      "unused.h": "int other(void);\n",
    },
    { mode, git: false },
  );
  await listBuild(fixture, ["main.c", "used.h", "unused.h"]);
  const access = vi.spyOn(fsp, "access");
  try {
    const report: BuildReport = { timings: {} };
    const index = await listBuild(fixture, ["main.c"], report);
    expect(report.cache?.hits).toBe(1);
    expect(edges(index, fixture.root)).toEqual(["main.c -> used.h"]);
    const headerProbes = access.mock.calls
      .map(([file]) => path.basename(String(file)))
      .filter((file) => file.endsWith(".h"));
    expect(headerProbes).toEqual(["used.h"]);
  } finally {
    access.mockRestore();
    closeDiskCacheDatabase(fixture.root, fixture.options);
  }
});

it.each(CACHE_MODES)("retires a deleted target without listing cache rows again (%s)", async (mode) => {
  useTypeScriptEngine("module rows");
  const fixture = await createFixture(
    {
      "main.rb": "require_relative 'target'\nGreet.new\n",
      "target.rb": "class Greet\nend\n",
      "decoy.rb": "class Greet\nend\n",
    },
    { mode, git: false },
  );
  const target = normalizePath(path.join(fixture.root, "target.rb"));
  const decoy = normalizePath(path.join(fixture.root, "decoy.rb"));
  await listBuild(fixture, ["main.rb", "target.rb", "decoy.rb"]);
  await fsp.rm(target);

  const listMemoryRows = vi.spyOn(buildCache, "listMemoryCachedModuleFiles");
  const listDiskRows = vi.spyOn(buildCache, "listDiskCachedModuleFiles");
  try {
    const index = await listBuild(fixture, ["main.rb"]);
    expect(edges(index, fixture.root)).toEqual(["main.rb -> external:target"]);
    expect(peekCachedModule(fixture.root, target, fixture.options)).toBeNull();
    expect(peekCachedModule(fixture.root, decoy, fixture.options)).not.toBeNull();
    expect(listMemoryRows).toHaveBeenCalledTimes(1);
    expect(listDiskRows).toHaveBeenCalledTimes(mode === "memory" ? 0 : 1);
  } finally {
    listMemoryRows.mockRestore();
    listDiskRows.mockRestore();
    closeDiskCacheDatabase(fixture.root, fixture.options);
  }
});

it.each(["disk", "disk reopened"] as const)("rebinds a non-JSON import beside a JSON binding (%s)", async (mode) => {
  const importer = "src/main.ts";
  const target = "pkg/index.ts";
  const decoy = "decoy/index.ts";
  const fixture = await createFixture(
    {
      [importer]:
        'import data from "./data.json";\nimport { greet } from "../pkg/index.js";\nexport function use() { return greet() + data.value; }\n',
      "src/data.json": '{"value":2}\n',
      [target]: GREET(1),
      [decoy]: GREET(99),
    },
    { mode, git: false },
  );
  const all = [importer, target, decoy];
  const probe: ProbeSites = {
    uses: [{ file: importer, line: 3, token: "greet" }],
    declarations: [
      { file: target, line: 1, token: "greet" },
      { file: decoy, line: 1, token: "greet" },
    ],
    rename: true,
    newName: "repaint",
  };
  await listBuild(fixture, all);
  await fsp.rm(path.join(fixture.root, target));
  const deleted = await checkList(fixture, "deleted", [importer, decoy], {
    ...probe,
    declarations: [probe.declarations[1]!],
  });
  expect(deleted.answers.gotos).toEqual(["not_found"]);

  await writeFiles(fixture.root, { [target]: GREET(1) });
  await listBuild(fixture, [target]);
  const restored = await checkList(fixture, "target-only restore, then widened", all, probe);
  expect(restored.report.cache).toMatchObject({ hits: 3, misses: 0 });
  expect(restored.report.files?.cached).toBe(3);
  expect(restored.answers.gotos).toEqual(["pkg/index.ts:1:17"]);
  expect(restored.answers.references).toEqual([
    { coverage: "complete", sites: ["pkg/index.ts:1:17", "src/main.ts:2:10", "src/main.ts:3:32"] },
    { coverage: "complete", sites: ["decoy/index.ts:1:17"] },
  ]);
  expect(restored.answers.calls).toEqual(["src/main.ts:use -> pkg/index.ts:greet @src/main.ts:3:32"]);
  expect(restored.answers.renames[0]).toEqual({
    safe: true,
    sites: ["pkg/index.ts:1:17", "src/main.ts:2:10", "src/main.ts:3:32"],
  });
});

type Site = ProbeSites["uses"][number];

type LanguageCase = {
  name: string;
  files: Record<string, string>;
  /** The file that is deleted, restored, edited and moved. */
  target: string;
  /** Another path for the target, for the move. */
  away: string;
  original: string;
  /** Source of the target that keeps its declaration. */
  edited: string;
  uses: Site[];
  /** The declaration in `target`, then a same-named declaration in another file. */
  declarations: [Site, Site];
  newName: string;
  /** Where go-to-definition lands while the target exists, and while it is absent. */
  presentGoto: string;
  absentGoto: string;
  /** Where it lands while the target sits at `away`: a declaration language finds the declaration there. */
  movedGoto?: string;
};

const LANGUAGE_CASES: readonly LanguageCase[] = [
  {
    name: "TypeScript",
    files: {
      "src/main.ts": 'import { greet } from "./lib";\nexport function use() { return greet(); }\n',
      "src/lib.ts": GREET(1),
      "src/decoy.ts": GREET(99),
    },
    target: "src/lib.ts",
    away: "src/moved.ts",
    original: GREET(1),
    edited: GREET(100),
    uses: [{ file: "src/main.ts", line: 2, token: "greet" }],
    declarations: [
      { file: "src/lib.ts", line: 1, token: "greet" },
      { file: "src/decoy.ts", line: 1, token: "greet" },
    ],
    newName: "repaint",
    presentGoto: "src/lib.ts:1:17",
    absentGoto: "not_found",
  },
  {
    name: "Python",
    files: {
      "main.py": "from pkg.mod import value\n\ndef use():\n    return value()\n",
      "pkg/__init__.py": "",
      "pkg/mod.py": "def value():\n    return 1\n",
      "decoy/mod.py": "def value():\n    return 99\n",
    },
    target: "pkg/mod.py",
    away: "decoy/moved.py",
    original: "def value():\n    return 1\n",
    edited: "def value():\n    return 100\n",
    uses: [{ file: "main.py", line: 4, token: "value" }],
    declarations: [
      { file: "pkg/mod.py", line: 1, token: "value" },
      { file: "decoy/mod.py", line: 1, token: "value" },
    ],
    newName: "repaint",
    presentGoto: "pkg/mod.py:1:5",
    absentGoto: "not_found",
  },
  {
    name: "Go",
    files: {
      "go.mod": "module example.com/app\n\ngo 1.21\n",
      "main.go": 'package main\n\nimport "example.com/app/lib"\n\nfunc main() { lib.Hello() }\n',
      "lib/lib.go": "package lib\n\nfunc Hello() {}\n",
      "decoy/lib.go": "package lib\n\nfunc Hello() {}\n",
    },
    target: "lib/lib.go",
    away: "decoy/moved.go",
    original: "package lib\n\nfunc Hello() {}\n",
    edited: "package lib\n\nfunc Hello() { _ = 1 }\n",
    uses: [{ file: "main.go", line: 5, token: "Hello" }],
    declarations: [
      { file: "lib/lib.go", line: 3, token: "Hello" },
      { file: "decoy/lib.go", line: 3, token: "Hello" },
    ],
    newName: "Greet",
    presentGoto: "lib/lib.go:3:6",
    absentGoto: "not_found",
  },
  {
    name: "Rust",
    files: {
      "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/main.rs": "mod util;\nuse util::helper;\nfn main() { helper(); }\n",
      "src/util.rs": "pub fn helper() {}\n",
      "src/decoy.rs": "pub fn helper() {}\n",
    },
    target: "src/util.rs",
    away: "src/moved.rs",
    original: "pub fn helper() {}\n",
    edited: "pub fn helper() { let _x = 1; }\n",
    uses: [{ file: "src/main.rs", line: 3, token: "helper" }],
    declarations: [
      { file: "src/util.rs", line: 1, token: "helper" },
      { file: "src/decoy.rs", line: 1, token: "helper" },
    ],
    newName: "assist",
    presentGoto: "src/util.rs:1:8",
    absentGoto: "not_found",
  },
  {
    // `use super::Item` is the import `super`, and its edge is written `super::Item`.
    name: "Rust super path",
    files: {
      "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub struct Item;\nmod child;\n",
      "src/child.rs": "use super::Item;\npub fn make() -> Item { Item }\n",
      "src/decoy.rs": "pub struct Item;\n",
    },
    target: "src/lib.rs",
    away: "src/moved.rs",
    original: "pub struct Item;\nmod child;\n",
    edited: "pub struct Item;\nmod child;\n// edited\n",
    uses: [{ file: "src/child.rs", line: 2, token: "Item" }],
    declarations: [
      { file: "src/lib.rs", line: 1, token: "Item" },
      { file: "src/decoy.rs", line: 1, token: "Item" },
    ],
    newName: "Thing",
    presentGoto: "src/lib.rs:1:12",
    absentGoto: "not_found",
  },
  {
    name: "Java",
    files: {
      "lib/Gadget.java": "package lib;\npublic class Gadget {}\n",
      "app/Use.java": "package app;\nimport lib.Gadget;\nclass Use { Gadget value; }\n",
      "other/Gadget.java": "package other;\npublic class Gadget {}\n",
    },
    target: "lib/Gadget.java",
    away: "other/Moved.java",
    original: "package lib;\npublic class Gadget {}\n",
    edited: "package lib;\npublic class Gadget { int x; }\n",
    uses: [{ file: "app/Use.java", line: 3, token: "Gadget" }],
    declarations: [
      { file: "lib/Gadget.java", line: 2, token: "Gadget" },
      { file: "other/Gadget.java", line: 2, token: "Gadget" },
    ],
    newName: "Widget",
    presentGoto: "lib/Gadget.java:2:14",
    absentGoto: "not_found",
    movedGoto: "other/Moved.java:2:14",
  },
  {
    name: "C#",
    files: {
      "lib/Gadget.cs": "namespace Lib;\npublic class Gadget {}\n",
      "app/Use.cs": "using Gadget = Lib.Gadget;\nclass Use { Gadget value; }\n",
      "other/Gadget.cs": "namespace Other;\npublic class Gadget {}\n",
    },
    target: "lib/Gadget.cs",
    away: "other/Moved.cs",
    original: "namespace Lib;\npublic class Gadget {}\n",
    edited: "namespace Lib;\npublic class Gadget { int x; }\n",
    uses: [{ file: "app/Use.cs", line: 2, token: "Gadget" }],
    declarations: [
      { file: "lib/Gadget.cs", line: 2, token: "Gadget" },
      { file: "other/Gadget.cs", line: 2, token: "Gadget" },
    ],
    newName: "Widget",
    presentGoto: "lib/Gadget.cs:2:14",
    absentGoto: "not_found",
    movedGoto: "other/Moved.cs:2:14",
  },
  {
    name: "PHP",
    files: {
      "lib/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget {}\n",
      "app/use.php":
        "<?php\nnamespace App;\nuse Lib\\Gadget;\nfunction consume(Gadget $value): Gadget { return $value; }\n",
      "other/Gadget.php": "<?php\nnamespace Other;\nclass Gadget {}\n",
    },
    target: "lib/Gadget.php",
    away: "other/Moved.php",
    original: "<?php\nnamespace Lib;\nclass Gadget {}\n",
    edited: "<?php\nnamespace Lib;\nclass Gadget { public $x; }\n",
    uses: [{ file: "app/use.php", line: 4, token: "Gadget" }],
    declarations: [
      { file: "lib/Gadget.php", line: 3, token: "Gadget" },
      { file: "other/Gadget.php", line: 3, token: "Gadget" },
    ],
    newName: "Widget",
    presentGoto: "lib/Gadget.php:3:7",
    absentGoto: "not_found",
    movedGoto: "other/Moved.php:3:7",
  },
];

describe("a restored declaration binds its importers like a cold build, in every language", () => {
  const MODES = [
    { mode: "memory", git: false },
    { mode: "disk reopened", git: true },
  ] as const;

  it.each(LANGUAGE_CASES.flatMap((language) => MODES.map((modes) => ({ language, ...modes }))))(
    "$language.name ($mode cache, Git $git)",
    async ({ language, mode, git }) => {
      const fixture = await createFixture(language.files, { mode, git });
      const all = Object.keys(language.files).sort();
      const without = (...removed: string[]): string[] => all.filter((file) => !removed.includes(file));
      const [targetSite, decoySite] = language.declarations;
      const present: ProbeSites = {
        uses: language.uses,
        declarations: language.declarations,
        rename: true,
        newName: language.newName,
      };
      const absent: ProbeSites = { ...present, declarations: [decoySite] };
      const consumers = language.uses.map((use) => use.file);
      const expectPresent = (answers: ProbedAnswers, label: string): void => {
        expect(answers.gotos, label).toEqual([language.presentGoto]);
        const decoy = answers.references[1];
        const decoySites = typeof decoy === "string" ? [] : decoy?.sites;
        for (const consumer of consumers) {
          expect(
            decoySites?.some((site) => site.startsWith(`${consumer}:`)),
            label,
          ).toBe(false);
        }
        const target = answers.references[0];
        const targetSites = typeof target === "string" ? [] : target?.sites;
        for (const consumer of consumers) {
          expect(
            targetSites?.some((site) => site.startsWith(`${consumer}:`)),
            label,
          ).toBe(true);
        }
        expect(decoySite.file, label).not.toBe(targetSite.file);
      };
      const expectAbsent = (answers: ProbedAnswers, label: string, goto = language.absentGoto): void => {
        expect(answers.gotos, label).toEqual([goto]);
      };

      expectPresent((await checkList(fixture, "seed", all, present)).answers, "seed");
      const steady = await steadyReuse(language.files, all, mode);
      await fsp.rm(path.join(fixture.root, language.target));
      expectAbsent((await checkList(fixture, "deleted", without(language.target), absent)).answers, "deleted");
      await writeFiles(fixture.root, { [language.target]: language.original });
      expectPresent((await checkList(fixture, "restored", all, present)).answers, "restored");
      await expectSteadyReuse(fixture, "restored, unchanged", all, steady);

      await fsp.rm(path.join(fixture.root, language.target));
      expectAbsent(
        (await checkList(fixture, "deleted again", without(language.target), absent)).answers,
        "deleted again",
      );
      await writeFiles(fixture.root, { [language.target]: language.edited });
      expectPresent((await checkList(fixture, "restored edited", all, present)).answers, "restored edited");
      await expectSteadyReuse(fixture, "restored edited, unchanged", all, steady);

      await moveFile(fixture.root, language.target, language.away);
      const moved = [...without(language.target), language.away];
      const movedAnswers = (await checkList(fixture, "moved away", moved, absent)).answers;
      expectAbsent(movedAnswers, "moved away", language.movedGoto ?? language.absentGoto);
      await moveFile(fixture.root, language.away, language.target);
      expectPresent((await checkList(fixture, "moved back", all, present)).answers, "moved back");
    },
  );

  it.each(LANGUAGE_CASES.filter(({ name }) => ["Go", "Python", "Rust"].includes(name)))(
    "$name keeps manifest rename-back edges current across two read-only lists",
    async ({ files, target, away, uses, declarations, newName, presentGoto }) => {
      const fixture = await createFixture(files, { mode: "disk reopened", git: true });
      const { root, options } = fixture;
      const all = Object.keys(files).sort();
      const probe = { uses, declarations, rename: true, newName, detail: true };

      await buildProjectIndex(root, options);
      await moveFile(root, target, away);
      reopen(fixture);
      await buildProjectIndexIncremental(root, options);
      await moveFile(root, away, target);

      for (const attempt of [1, 2]) {
        const label = `rename-back:list-${attempt}`;
        const { answers } = await checkList(fixture, label, all, probe);
        expect(answers.gotos, label).toEqual([presentGoto]);
        expect(answers.references[1], label).toMatchObject({
          sites: [expect.stringContaining(`${declarations[1].file}:`)],
        });
      }
    },
  );
});

describe("a file-list build that reads the manifest of a whole-project build", () => {
  const FILES = {
    "src/main.ts":
      'import { greet as callGreet } from "../pkg/index.js";\nexport function use() { return callGreet(); }\n',
    "pkg/index.ts": GREET(1),
    "decoy/index.ts": GREET(99),
  };
  const ALL = ["decoy/index.ts", "pkg/index.ts", "src/main.ts"];
  const WITHOUT_TARGET = ["decoy/index.ts", "src/main.ts"];
  const PRESENT: ProbeSites = {
    uses: [{ file: "src/main.ts", line: 2, token: "callGreet" }],
    declarations: [
      { file: "pkg/index.ts", line: 1, token: "greet" },
      { file: "decoy/index.ts", line: 1, token: "greet" },
    ],
    rename: true,
    newName: "repaint",
    detail: true,
  };
  const ABSENT: ProbeSites = { ...PRESENT, declarations: [PRESENT.declarations[1]!] };

  function expectBound(answers: ProbedAnswers, label: string): void {
    expect(answers.gotos, label).toEqual(["pkg/index.ts:1:17"]);
    expect(answers.references, label).toEqual([
      {
        coverage: "complete",
        sites: ["pkg/index.ts:1:17", "src/main.ts:1:10", "src/main.ts:1:19", "src/main.ts:2:32"],
      },
      { coverage: "complete", sites: ["decoy/index.ts:1:17"] },
    ]);
    expect(answers.calls, label).toEqual(["src/main.ts:use -> pkg/index.ts:greet @src/main.ts:2:32"]);
    expect(answers.renames, label).toEqual([
      { safe: true, sites: ["pkg/index.ts:1:17", "src/main.ts:1:10"], warnings: [] },
      { safe: true, sites: ["decoy/index.ts:1:17"], warnings: [] },
    ]);
  }

  /** A whole-project build writes the manifest that the file-list builds read, then leave as it was. */
  async function wholeBuild(fixture: Fixture, label: string, build: "whole" | "update"): Promise<ProbedAnswers> {
    reopen(fixture);
    const warm =
      build === "whole"
        ? await buildProjectIndex(fixture.root, fixture.options)
        : await buildProjectIndexIncremental(fixture.root, fixture.options);
    const cold = await buildProjectIndex(fixture.root, { ...SETTINGS, cache: "off" });
    const warmSnapshot = await snapshotOf(fixture.root, warm);
    const coldSnapshot = await snapshotOf(fixture.root, cold);
    const answers = await probeAnswers(fixture.root, warmSnapshot, PRESENT);
    expect(answers, label).toEqual(await probeAnswers(fixture.root, coldSnapshot, PRESENT));
    expect(bindings(warm, fixture.root), `${label}: bindings`).toEqual(bindings(cold, fixture.root));
    expect(detailedGraphEdges(fixture.root, warmSnapshot), `${label}: detailed graph`).toEqual(
      detailedGraphEdges(fixture.root, coldSnapshot),
    );
    return answers;
  }

  it.each(DISK_MATRIX)(
    "follows the target through delete, restore and edit ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      await wholeBuild(fixture, "whole seed", "whole");
      for (const [label, edited] of [
        ["restored", GREET(1)],
        ["restored edited", GREET(100)],
      ] as const) {
        await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
        const deleted = await checkList(fixture, `${label}: deleted`, WITHOUT_TARGET, ABSENT);
        expect(deleted.answers.gotos, `${label}: deleted`).toEqual(["not_found"]);
        await writeFiles(fixture.root, { "pkg/index.ts": edited });
        const restored = await checkList(fixture, label, ALL, PRESENT);
        expectBound(restored.answers, label);
      }
    },
  );

  it.each(DISK_MATRIX)(
    "leaves a later whole-project build and update correct ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      await wholeBuild(fixture, "whole seed", "whole");
      for (const build of ["whole", "update"] as const) {
        await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
        await checkList(fixture, `${build}: deleted`, WITHOUT_TARGET, ABSENT);
        await writeFiles(fixture.root, { "pkg/index.ts": GREET(100) });
        const answers = await wholeBuild(fixture, `${build}: restored`, build);
        expectBound(answers, `${build}: restored`);
      }
    },
  );
});

describe("a deletion that no cached module imported", () => {
  const FILES = { "pkg/index.ts": GREET(1), "decoy/index.ts": GREET(99) };
  const USE = { file: "src/main.ts", line: 2, token: "greet" };
  const TARGET = { file: "pkg/index.ts", line: 1, token: "greet" };
  const DECOY = { file: "decoy/index.ts", line: 1, token: "greet" };
  const PRESENT: ProbeSites = { uses: [USE], declarations: [TARGET, DECOY], rename: true, newName: "repaint" };
  const ABSENT: ProbeSites = { ...PRESENT, declarations: [DECOY] };

  it.each(CACHE_MODES)("rebinds a late importer when the restored file is already a cache hit (%s)", async (mode) => {
    useTypeScriptEngine("module rows");
    const target = "pkg/greeting.rb";
    const importer = "src/main.rb";
    const greeting = "class Greeting\nend\n";
    const use = { file: importer, line: 2, token: "Greeting" };
    const fixture = await createFixture({ [target]: greeting }, { mode, git: false });
    await listBuild(fixture, [target]);
    await fsp.rm(path.join(fixture.root, target));

    // A list with only a new importer has no cached binding that points to the deleted file.
    await writeFiles(fixture.root, { [importer]: "require_relative '../pkg/greeting'\nGreeting.new\n" });
    const deleted = await checkList(fixture, "deleted", [importer], {
      uses: [use],
      declarations: [],
      rename: false,
    });
    expect(deleted.answers.gotos).toEqual(["not_found"]);

    await writeFiles(fixture.root, { [target]: greeting });
    const restored = await checkList(fixture, "restored", [target, importer], {
      uses: [use],
      declarations: [{ file: target, line: 1, token: "Greeting" }],
      rename: true,
    });
    expect(restored.report.cache).toMatchObject({ hits: 2, misses: 0 });
    expect(restored.answers.gotos).toEqual(["pkg/greeting.rb:1:7"]);
  });

  it.each(MATRIX)(
    "binds an importer added while the target was missing once the target returns ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      const target = path.join(fixture.root, "pkg/index.ts");
      await checkList(fixture, "seed", ["decoy/index.ts", "pkg/index.ts"], { ...PRESENT, uses: [] });

      // No module in the build imports the target, so nothing in it tells that the target is gone.
      await fsp.rm(target);
      await checkList(fixture, "deleted", ["decoy/index.ts"], { ...ABSENT, uses: [] });
      await writeFiles(fixture.root, { "src/main.ts": MAIN });
      const added = await checkList(fixture, "importer added", ["decoy/index.ts", "src/main.ts"], ABSENT);
      expect(added.answers.gotos, "importer added").toEqual(["not_found"]);

      await writeFiles(fixture.root, { "pkg/index.ts": GREET(1) });
      const all = ["decoy/index.ts", "pkg/index.ts", "src/main.ts"];
      const restored = await checkList(fixture, "restored", all, PRESENT);
      expect(restored.answers.gotos, "restored").toEqual(["pkg/index.ts:1:17"]);
      expect(restored.answers.references[1], "restored").toEqual({
        coverage: "complete",
        sites: ["decoy/index.ts:1:17"],
      });

      await fsp.rm(target);
      await checkList(fixture, "deleted again", ["decoy/index.ts", "src/main.ts"], ABSENT);
      await writeFiles(fixture.root, { "pkg/index.ts": GREET(100) });
      const edited = await checkList(fixture, "restored edited", all, PRESENT);
      expect(edited.answers.gotos, "restored edited").toEqual(["pkg/index.ts:1:17"]);
    },
  );
});

describe("file lists that omit the importers or the target", () => {
  const FILES = {
    "src/main.ts": MAIN,
    "src/second.ts": 'import { greet } from "../pkg";\nexport function second() { return greet(); }\n',
    "pkg/index.ts": GREET(1),
    "decoy/index.ts": GREET(99),
  };
  const ALL = ["decoy/index.ts", "pkg/index.ts", "src/main.ts", "src/second.ts"];
  const USES = [
    { file: "src/main.ts", line: 2, token: "greet" },
    { file: "src/second.ts", line: 2, token: "greet" },
  ];
  const TARGET = { file: "pkg/index.ts", line: 1, token: "greet" };
  const DECOY = { file: "decoy/index.ts", line: 1, token: "greet" };
  const PRESENT: ProbeSites = { uses: USES, declarations: [TARGET, DECOY], rename: true, newName: "repaint" };
  const ABSENT: ProbeSites = { ...PRESENT, declarations: [DECOY] };
  const BOUND = ["pkg/index.ts:1:17", "pkg/index.ts:1:17"];
  const UNBOUND = ["not_found", "not_found"];

  it.each(MATRIX)(
    "binds an importer that a deletion build omitted once its build and the restore follow ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      expect((await checkList(fixture, "seed", ALL, PRESENT)).answers.gotos).toEqual(BOUND);

      await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
      // The deletion build lists only the declarations: both importers keep the binding they have.
      await checkList(fixture, "deleted, importers omitted", ["decoy/index.ts"], { ...ABSENT, uses: [] });
      expect(
        (
          await checkList(fixture, "importers listed", ["decoy/index.ts", "src/main.ts"], {
            ...ABSENT,
            uses: [USES[0]!],
          })
        ).answers.gotos,
      ).toEqual(["not_found"]);
      await writeFiles(fixture.root, { "pkg/index.ts": GREET(1) });
      expect((await checkList(fixture, "restored", ALL, PRESENT)).answers.gotos).toEqual(BOUND);
    },
  );

  it.each(MATRIX)(
    "binds importers that a restoring build omitted when a later build lists them ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      await checkList(fixture, "seed", ALL, PRESENT);
      await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
      expect(
        (await checkList(fixture, "deleted", ["decoy/index.ts", "src/main.ts", "src/second.ts"], ABSENT)).answers.gotos,
      ).toEqual(UNBOUND);

      // The build that brings the target back lists neither importer, so it cannot bind them.
      await writeFiles(fixture.root, { "pkg/index.ts": GREET(1) });
      await checkList(fixture, "target only", ["decoy/index.ts", "pkg/index.ts"], { ...PRESENT, uses: [] });
      expect((await checkList(fixture, "widened", ALL, PRESENT)).answers.gotos).toEqual(BOUND);
    },
  );

  it.each(MATRIX)(
    "binds an importer to a file the list omits once it exists ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      const listed = ["src/main.ts"];
      const probe: ProbeSites = { uses: [USES[0]!], declarations: [], rename: false };
      expect((await checkList(fixture, "target exists", listed, probe)).answers.gotos).toEqual(["not_found"]);
      await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
      await checkList(fixture, "target missing", listed, probe);
      await writeFiles(fixture.root, { "pkg/index.ts": GREET(1) });
      // A cold build resolves the import through the file system, so the target counts although the list omits it.
      await checkList(fixture, "target returned, unlisted", listed, probe);
    },
  );
});

describe("a whole-project build after file-list builds that deleted the target", () => {
  const FILES = { "src/main.ts": MAIN, "pkg/index.ts": GREET(1), "decoy/index.ts": GREET(99) };
  const ALL = ["decoy/index.ts", "pkg/index.ts", "src/main.ts"];
  const WITHOUT_TARGET = ["decoy/index.ts", "src/main.ts"];
  const USE = { file: "src/main.ts", line: 2, token: "greet" };
  const TARGET = { file: "pkg/index.ts", line: 1, token: "greet" };
  const DECOY = { file: "decoy/index.ts", line: 1, token: "greet" };
  const PRESENT: ProbeSites = { uses: [USE], declarations: [TARGET, DECOY], rename: true, newName: "repaint" };
  const ABSENT: ProbeSites = { ...PRESENT, declarations: [DECOY] };

  it.each(MATRIX)(
    "binds the importer that a file-list build left unresolved ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      await checkList(fixture, "seed", ALL, PRESENT);
      for (const build of ["whole", "update"] as const) {
        await fsp.rm(path.join(fixture.root, "pkg/index.ts"));
        await checkList(fixture, `${build}: deleted`, WITHOUT_TARGET, ABSENT);
        await writeFiles(fixture.root, { "pkg/index.ts": GREET(100) });
        reopen(fixture);
        const warm =
          build === "whole"
            ? await buildProjectIndex(fixture.root, fixture.options)
            : await buildProjectIndexIncremental(fixture.root, fixture.options);
        const cold = await buildProjectIndex(fixture.root, { ...SETTINGS, cache: "off" });
        const warmSnapshot = await snapshotOf(fixture.root, warm);
        const coldSnapshot = await snapshotOf(fixture.root, cold);
        const answers = await probeAnswers(fixture.root, warmSnapshot, PRESENT);
        expect(answers, `${build}: restored`).toEqual(await probeAnswers(fixture.root, coldSnapshot, PRESENT));
        expect(answers.gotos, `${build}: restored`).toEqual(["pkg/index.ts:1:17"]);
        expect(bindings(warm, fixture.root), `${build}: bindings`).toEqual(bindings(cold, fixture.root));
      }
    },
  );

  it.each(MATRIX)(
    "keeps the rows of live files that a file list omits ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const fixture = await createFixture(FILES, { mode, git });
      await listBuild(fixture, ALL);
      const steady = await reusedModules(fixture, ALL);
      // A build over one file omits the others without deleting them, so their rows stay.
      await listBuild(fixture, ["src/main.ts"]);
      expect(await reusedModules(fixture, ALL)).toBe(steady);
    },
  );
});

describe("declaration languages", () => {
  it.each(CACHE_MODES)("keeps a deleted declarer's row for an omitted live C++ header (%s)", async (mode) => {
    useTypeScriptEngine("a C++ module that two files declare");
    const files = {
      "alpha.cpp": "export module shared;\nexport class Gadget {};\n",
      "beta.cpp": "export module shared;\nexport class Gadget {};\n",
      "main.h": "import shared;\nGadget value;\nnamespace App { class Hint {}; }\n",
      "unrelated.ts": "export const value = 1;\n",
    };
    const fixture = await createFixture(files, { mode, git: false });
    await listBuild(fixture, Object.keys(files));
    const deleted = normalizePath(path.join(fixture.root, "beta.cpp"));
    try {
      await fsp.rm(deleted);
      const scoped = ["alpha.cpp", "unrelated.ts"];
      await listBuild(fixture, scoped);
      reopen(fixture);
      expect(peekCachedModule(fixture.root, deleted, fixture.options)).not.toBeNull();

      await fsp.rm(path.join(fixture.root, "main.h"));
      await listBuild(fixture, scoped);
      reopen(fixture);
      expect(peekCachedModule(fixture.root, deleted, fixture.options)).toBeNull();
    } finally {
      closeDiskCacheDatabase(fixture.root, fixture.options);
    }
  });

  it.each(MATRIX)(
    "binds a C++ module import to its declarers as they are deleted and restored ($mode cache, Git $git)",
    async ({ mode, git }) => {
      const files = {
        "alpha.cpp": "export module shared;\nexport class Gadget {};\n",
        "beta.cpp": "export module shared;\nexport class Gadget {};\n",
        "main.cpp": "import shared;\nGadget value;\n",
      };
      const fixture = await createFixture(files, { mode, git });
      const all = ["alpha.cpp", "beta.cpp", "main.cpp"];
      const alpha = { file: "alpha.cpp", line: 2, token: "Gadget" };
      const beta = { file: "beta.cpp", line: 2, token: "Gadget" };
      const present: ProbeSites = {
        uses: [{ file: "main.cpp", line: 2, token: "Gadget" }],
        declarations: [alpha, beta],
        rename: true,
        newName: "Widget",
      };
      const absent: ProbeSites = { ...present, declarations: [alpha] };

      // Two files declare the module, so the import stays ambiguous.
      expect((await checkList(fixture, "seed", all, present)).answers.gotos).toEqual(["not_found"]);
      for (const edited of [files["beta.cpp"], "export module shared;\nexport class Gadget { int x; };\n"]) {
        await fsp.rm(path.join(fixture.root, "beta.cpp"));
        const deleted = await checkList(fixture, "deleted", ["alpha.cpp", "main.cpp"], absent);
        expect(deleted.answers.gotos, "deleted").toEqual(["alpha.cpp:2:14"]);
        await writeFiles(fixture.root, { "beta.cpp": edited });
        const restored = await checkList(fixture, "restored", all, present);
        expect(restored.answers.gotos, "restored").toEqual(["not_found"]);
      }
    },
  );

  it.each(MATRIX)(
    "rechecks the named import of an unmapped C++ header on an incremental restore ($mode cache, Git $git)",
    async ({ mode, git }) => {
      useTypeScriptEngine("a C++ module that two files declare");
      const files = {
        "alpha.cpp": "export module shared;\nexport int area() { return 1; }\n",
        "beta.cpp": "export module shared;\nexport int area() { return 2; }\n",
        "decoy.cpp": "export module other;\nexport int area() { return 99; }\n",
        "main.h": "import shared;\nint use() { return area(); }\n",
        "neighbor.cpp": "import other;\nint control() { return area(); }\n",
      };
      const fixture = await createFixture(files, { mode, git });
      const { root, options } = fixture;
      const use = { file: "main.h", line: 2, token: "area" };
      const control = { file: "neighbor.cpp", line: 2, token: "area" };
      const alpha = { file: "alpha.cpp", line: 2, token: "area" };
      const beta = { file: "beta.cpp", line: 2, token: "area" };
      const decoy = { file: "decoy.cpp", line: 2, token: "area" };
      const present: ProbeSites = {
        uses: [use, control],
        declarations: [alpha, beta, decoy],
        rename: true,
        newName: "surfaceArea",
        detail: true,
      };
      const absent = { ...present, declarations: [alpha, decoy] };
      const all = Object.keys(files);
      const decoyCall = "neighbor.cpp:control -> decoy.cpp:area @neighbor.cpp:2:24";
      expect((await checkList(fixture, "seed", all, present)).answers.gotos).toEqual(["not_found", "decoy.cpp:2:12"]);

      await fsp.rm(path.join(root, beta.file));
      await listBuild(
        fixture,
        all.filter((file) => file !== beta.file && file !== use.file),
      );
      reopen(fixture);
      const before = await buildProjectIndexIncremental(root, options);
      const coldBefore = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      const bound = await checkAnswers(root, "one declarer", before, coldBefore, absent);
      expect(bound.gotos).toEqual(["alpha.cpp:2:12", "decoy.cpp:2:12"]);
      expect(bound.references).toEqual([
        { coverage: "complete", sites: ["alpha.cpp:2:12", "main.h:2:20"] },
        { coverage: "complete", sites: ["decoy.cpp:2:12", "neighbor.cpp:2:24"] },
      ]);
      expect(bound.calls).toEqual(["main.h:use -> alpha.cpp:area @main.h:2:20", decoyCall]);

      await writeFiles(root, { [beta.file]: files["beta.cpp"] });
      const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      if (mode !== "memory") await checkDelta(fixture, before, cold);
      reopen(fixture);
      const restored = await buildProjectIndexIncremental(root, options);
      const ambiguous = await checkAnswers(root, "two declarers again", restored, cold, present);
      expect(ambiguous.gotos).toEqual(["not_found", "decoy.cpp:2:12"]);
      // The header's `area()` is unbound, including as a same-name doubt for the decoy. Only `neighbor.cpp` uses it.
      expect(ambiguous.references).toEqual([
        { coverage: "partial", sites: ["alpha.cpp:2:12"] },
        { coverage: "partial", sites: ["beta.cpp:2:12"] },
        {
          coverage: "partial",
          sites: ["decoy.cpp:2:12", "neighbor.cpp:2:24"],
          unaccountedOccurrence: "main.h:2:20",
        },
      ]);
      expect(ambiguous.calls).toEqual([decoyCall]);
      expect(ambiguous.renames.slice(0, 2)).toEqual([
        { safe: false, sites: ["alpha.cpp:2:12"], warnings: ["unresolved_reference:alpha.cpp:2:12"] },
        { safe: false, sites: ["beta.cpp:2:12"], warnings: ["unresolved_reference:beta.cpp:2:12"] },
      ]);
    },
  );

  it.each([false, true].flatMap((git) => ["restored", "added"].map((appearance) => ({ git, appearance }))))(
    "binds an unmapped C++ header when the first module declarer is $appearance (disk reopened, Git $git)",
    async ({ git, appearance }) => {
      useTypeScriptEngine("a C or C++ list that needs no doubt");
      const alpha = { file: "alpha.cpp", line: 2, token: "area" };
      const alphaSource = "export module shared;\nexport int area() { return 1; }\n";
      const files = {
        "decoy.cpp": "export module other;\nexport int area() { return 99; }\n",
        "main.h": "import shared;\nint use() { return area(); }\n",
        "neighbor.cpp": "import other;\nint control() { return area(); }\n",
      };
      const restoring = appearance === "restored";
      const fixture = await createFixture(restoring ? { ...files, [alpha.file]: alphaSource } : files, {
        mode: "disk reopened",
        git,
      });
      const { root, options } = fixture;
      const absent: ProbeSites = {
        uses: [
          { file: "main.h", line: 2, token: "area" },
          { file: "neighbor.cpp", line: 2, token: "area" },
        ],
        declarations: [{ file: "decoy.cpp", line: 2, token: "area" }],
        rename: true,
      };
      let before = await buildProjectIndex(root, options);
      if (restoring) {
        await fsp.rm(path.join(root, alpha.file));
        // The list sees neither the deleted declarer nor the unchanged header.
        await listBuild(fixture, ["decoy.cpp", "neighbor.cpp"]);
        reopen(fixture);
        before = await buildProjectIndexIncremental(root, options);
      }
      const coldBefore = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      const decoySites = ["decoy.cpp:2:12", "neighbor.cpp:2:24"];
      const decoyCall = "neighbor.cpp:control -> decoy.cpp:area @neighbor.cpp:2:24";
      expect(await checkAnswers(root, "no declarer", before, coldBefore, absent)).toEqual({
        gotos: ["not_found", "decoy.cpp:2:12"],
        references: [{ coverage: "partial", sites: decoySites, unaccountedOccurrence: "main.h:2:20" }],
        calls: [decoyCall],
        renames: [{ safe: false, sites: decoySites }],
      });

      await writeFiles(root, { [alpha.file]: alphaSource });
      reopen(fixture);
      const warm = await buildProjectIndexIncremental(root, options);
      const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      const present = { ...absent, declarations: [alpha, ...absent.declarations] };
      const alphaSites = ["alpha.cpp:2:12", "main.h:2:20"];
      expect(await checkAnswers(root, "one declarer", warm, cold, present)).toEqual({
        gotos: ["alpha.cpp:2:12", "decoy.cpp:2:12"],
        references: [
          { coverage: "complete", sites: alphaSites },
          { coverage: "complete", sites: decoySites },
        ],
        calls: ["main.h:use -> alpha.cpp:area @main.h:2:20", decoyCall],
        renames: [
          { safe: false, sites: alphaSites },
          { safe: false, sites: decoySites },
        ],
      });
    },
  );

  it.each(MATRIX.flatMap((matrix) => [true, false].map((omitsLiveFile) => ({ ...matrix, omitsLiveFile }))))(
    "binds a Java import after its declarer returns ($mode cache, Git $git, a live Java file outside the lists: $omitsLiveFile)",
    async ({ mode, git, omitsLiveFile }) => {
      useTypeScriptEngine("module rows");
      const files: Record<string, string> = {
        "lib/Gadget.java": "package lib;\npublic class Gadget {}\n",
        "app/Use.java": "package app;\nimport lib.Gadget;\nclass Use { Gadget value; }\n",
        ...(omitsLiveFile ? { "extra/Extra.java": "package extra;\npublic class Extra {}\n" } : {}),
      };
      const fixture = await createFixture(files, { mode, git });
      const probe: ProbeSites = {
        uses: [{ file: "app/Use.java", line: 3, token: "Gadget" }],
        declarations: [{ file: "lib/Gadget.java", line: 2, token: "Gadget" }],
        rename: true,
        newName: "Widget",
      };
      await checkList(fixture, "seed", Object.keys(files).sort(), probe);

      await fsp.rm(path.join(fixture.root, "lib/Gadget.java"));
      const deleted = await checkList(fixture, "deleted", ["app/Use.java"], { ...probe, declarations: [] });
      expect(deleted.answers.gotos, "deleted").toEqual(["not_found"]);
      await writeFiles(fixture.root, { "lib/Gadget.java": files["lib/Gadget.java"]! });
      const restored = await checkList(fixture, "restored", ["app/Use.java", "lib/Gadget.java"], probe);
      expect(restored.answers.gotos, "restored").toEqual(["lib/Gadget.java:2:14"]);
      // A live Java file outside the lists can still hold importers that need the deletion, so the declarer keeps its
      // row and the returning file is reused. Without one, the build deletes the row and the file counts as added.
      expect(restored.report.files?.cached, "restored").toBe(omitsLiveFile ? 1 : 0);
    },
  );

  const JVM_MEMBER_CASES: Array<{
    language: string;
    importer: string;
    target: string;
    decoy: string;
    sources: Record<string, string>;
    useLine: number;
    useToken: string;
    declarationLine: number;
    targetSite: string;
    decoySite: string;
    references: string[];
    renameSites: string[];
    call: string;
  }> = [
    {
      language: "Java static member",
      importer: "app/Use.java",
      target: "lib/Util.java",
      decoy: "other/Util.java",
      sources: {
        "app/Use.java":
          "package app;\nimport static lib.Util.helper;\nclass Use {\n  int value() { return helper(); }\n}\n",
        "lib/Util.java": "package lib;\npublic class Util {\n  public static int helper() { return 1; }\n}\n",
        "other/Util.java": "package other;\npublic class Util {\n  public static int helper() { return 99; }\n}\n",
      },
      useLine: 4,
      useToken: "helper",
      declarationLine: 3,
      targetSite: "lib/Util.java:3:21",
      decoySite: "other/Util.java:3:21",
      references: ["app/Use.java:2:24", "app/Use.java:4:24", "lib/Util.java:3:21"],
      renameSites: ["app/Use.java:2:24", "app/Use.java:4:24", "lib/Util.java:3:21"],
      call: "app/Use.java:value -> lib/Util.java:helper @app/Use.java:4:24",
    },
    {
      language: "Kotlin aliased function",
      importer: "app/Use.kt",
      target: "lib/Util.kt",
      decoy: "other/Util.kt",
      sources: {
        "app/Use.kt": "package app\nimport lib.helper as selected\nfun use() = selected()\n",
        "lib/Util.kt": "package lib\n\nfun helper() = 1\n",
        "other/Util.kt": "package other\n\nfun helper() = 99\n",
      },
      useLine: 3,
      useToken: "selected",
      declarationLine: 3,
      targetSite: "lib/Util.kt:3:5",
      decoySite: "other/Util.kt:3:5",
      references: ["app/Use.kt:2:12", "app/Use.kt:2:22", "app/Use.kt:3:13", "lib/Util.kt:3:5"],
      renameSites: ["app/Use.kt:2:12", "lib/Util.kt:3:5"],
      call: "app/Use.kt:use -> lib/Util.kt:helper @app/Use.kt:3:13",
    },
  ];

  it.each(JVM_MEMBER_CASES.flatMap((member) => CACHE_MODES.map((mode) => ({ ...member, mode }))))(
    "rebinds a $language import to an already cached declarer ($mode)",
    async ({
      mode,
      importer,
      target,
      decoy,
      sources,
      useLine,
      useToken,
      declarationLine,
      targetSite,
      decoySite,
      references,
      renameSites,
      call,
    }) => {
      useTypeScriptEngine("module rows");
      const fixture = await createFixture(sources, { mode, git: false });
      const all = [importer, target, decoy];
      const probe: ProbeSites = {
        uses: [{ file: importer, line: useLine, token: useToken }],
        declarations: [
          { file: target, line: declarationLine, token: "helper" },
          { file: decoy, line: declarationLine, token: "helper" },
        ],
        rename: true,
        newName: "assist",
      };
      await listBuild(fixture, all);
      await fsp.rm(path.join(fixture.root, target));
      // The live decoy stays outside the deletion list. Its language group keeps the declarer's row.
      const deleted = await checkList(fixture, "deleted", [importer], { ...probe, declarations: [] });
      expect(deleted.answers.gotos).toEqual(["not_found"]);
      await writeFiles(fixture.root, { [target]: sources[target]! });
      const restored = await checkList(fixture, "restored", all, probe);
      expect(restored.report.cache).toMatchObject({ hits: 3, misses: 0 });
      expect(restored.report.files?.cached).toBe(2);
      expect(restored.answers.gotos).toEqual([targetSite]);
      expect(restored.answers.references).toEqual([
        { coverage: "complete", sites: references },
        { coverage: "complete", sites: [decoySite] },
      ]);
      expect(restored.answers.calls).toEqual([call]);
      expect(restored.answers.renames[0]).toEqual({ safe: true, sites: renameSites });
    },
  );
});
