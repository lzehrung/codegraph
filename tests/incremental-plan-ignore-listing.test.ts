import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findCallersWithSession } from "../src/agent/call-hierarchy.js";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { createAgentSession } from "../src/agent/session.js";
import { clearMemoryCache, computeConfigHash, loadManifest } from "../src/indexer/build-cache.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
} from "../src/indexer/build-index.js";
import {
  findIndexedFilesNoLongerListed,
  gitWorktreeListing,
  listGitWorktreeSignals,
  resolveIncrementalFilePlan,
} from "../src/indexer/incremental-plan.js";
import { loadCurrentProjectIndex } from "../src/indexer/load-current-index.js";
import type { BuildOptions, BuildReport, ProjectIndex } from "../src/indexer/types.js";
import { setGitExecutableForTests } from "../src/util/git.js";
import * as pathsModule from "../src/util/paths.js";
import { normalizePath } from "../src/util/paths.js";
import * as projectFilesModule from "../src/util/project-files.js";
import type { ProjectFileDiscoveryOptions } from "../src/util/project-files.js";
import { createRootAliasRegistry } from "./helpers/aliased-roots.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { gitCommandsOf } from "./helpers/git-trace.js";
import {
  bindings,
  coldSnapshot,
  definitionLocation,
  edges,
  probeAnswers,
  referenceSummary,
  snapshotOf,
  writeFiles,
  type CheckedBuild,
  type ProbedAnswers,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const aliases = createRootAliasRegistry();

afterEach(async () => {
  vi.restoreAllMocks();
  setGitExecutableForTests(null);
  pathsModule.resetFileIdentityCaseSensitivityForTests();
  clearMemoryCache();
  // Remove an alias before the directory it names goes, so nothing removes that directory through the alias.
  await aliases.release();
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;
const OPTIONS: BuildOptions = { ...SETTINGS, cache: "disk" };
const TRACKED_RECONCILIATION_COMMANDS = [
  "check-ignore",
  "config",
  "diff",
  "ls-files",
  "ls-files",
  "ls-files",
  "rev-parse",
  "rev-parse",
];

/** A committed Git project: files written after it are the ones Git lists as untracked. */
async function committedProject(files: Record<string, string>): Promise<string> {
  const root = await roots.create("cg-ignore-listing-");
  await writeFiles(root, files);
  runGit(root, ["init", "-q"]);
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-qm", "seed"]);
  return root;
}

/** The project-relative paths of the files an index holds. */
function listed(index: ProjectIndex, root: string): string[] {
  return [...index.byFile.values()].map((module) => path.relative(root, module.file).replace(/\\/g, "/")).sort();
}

function relative(root: string, files: readonly string[] | undefined): string[] {
  return (files ?? []).map((file) => path.relative(root, file).replace(/\\/g, "/")).sort();
}

/**
 * The project files that discovery was asked about, but for the untracked files Git lists, which it is asked about
 * every time: the disk cache's files and the ignore file.
 */
function askedAbout(root: string, calls: ReadonlyArray<readonly [string, readonly string[], ...unknown[]]>): string[] {
  return calls
    .flatMap(([, candidates]) => relative(root, candidates))
    .filter((file) => file !== ".gitignore" && !file.startsWith(".codegraph/"));
}

describe("an update that finds an indexed file hidden keeps the files the caller named", () => {
  const MAIN = 'import { value } from "./manual/ref";\nexport const result = value();\n';
  const REF = "export function value() { return 1; }\n";

  /**
   * `manual/ref.ts` lies outside discovery, because an ignore file of its own hides it. `dynamic/extra.ts` is an indexed
   * file that Git lists as untracked, and an ignore file inside `dynamic/` later hides it, itself included, so the
   * configuration hash stays the same and only the listing shows the change.
   */
  async function hiddenProject(): Promise<{ root: string; main: string; ref: string }> {
    const root = await committedProject({ "main.ts": MAIN, "manual/ref.ts": REF, "manual/.gitignore": "*\n" });
    await writeFiles(root, { "dynamic/extra.ts": "export const extra = 7;\n" });
    const first = await buildProjectIndexIncremental(root, OPTIONS);
    expect(listed(first, root)).toEqual(["dynamic/extra.ts", "main.ts"]);
    await writeFiles(root, { "dynamic/.gitignore": "*\n" });
    return { root, main: path.join(root, "main.ts"), ref: path.join(root, "manual/ref.ts") };
  }

  it("resolves the file the caller named and drops the hidden one, as a build of that scope does", async () => {
    const { root, main, ref } = await hiddenProject();
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, files: [ref], report });

    // The listing changed, so the update listed the project again; the named file stayed beside that listing.
    expect(report.manifest?.reason).toBe("gitListingChanged");
    const cold = await buildProjectIndexFromFiles(root, [main, ref], { ...SETTINGS, cache: "off" });
    const checked: CheckedBuild = { index, cold, extracted: 0 };
    expect(listed(index, root)).toEqual(["main.ts", "manual/ref.ts"]);
    expect(bindings(index, root)).toEqual(bindings(cold, root));
    expect(edges(index, root)).toEqual(edges(cold, root));
    expect(await definitionLocation(checked, root, { file: "main.ts", line: 2, token: "value" })).toBe(
      "manual/ref.ts:1",
    );
    expect(await referenceSummary(checked, root, { file: "manual/ref.ts", line: 1, token: "value" })).toEqual({
      coverage: "complete",
      files: ["main.ts", "manual/ref.ts"],
    });
  });

  it("lists exactly what discovery lists when the caller names no file", async () => {
    const { root } = await hiddenProject();
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, report });

    expect(report.manifest?.reason).toBe("gitListingChanged");
    expect(listed(index, root)).toEqual(["main.ts"]);
    expect(listed(index, root)).toEqual(listed(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root));
  });

  it("keeps the named file for the next update that names it, and lists the project once for the change", async () => {
    const { root, ref } = await hiddenProject();
    await buildProjectIndexIncremental(root, { ...OPTIONS, files: [ref] });
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, files: [ref], report });

    expect(report.manifest?.reason).toBeUndefined();
    expect(report.manifest?.reused).toBe(true);
    expect(listed(index, root)).toEqual(["main.ts", "manual/ref.ts"]);
  });

  it("finds the hidden file in an update that lists the project itself (cache-strict)", async () => {
    const { root } = await hiddenProject();
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, cacheStrict: true, report });

    expect(report.manifest?.reason).toBe("gitListingChanged");
    expect(listed(index, root)).toEqual(["main.ts"]);
  });

  it("keeps a hidden source only in the exact scope that names it", async () => {
    const root = await committedProject({ "main.ts": "export const main = 1;\n" });
    await writeFiles(root, { "a/x.ts": "export const x = 1;\n", "b/y.ts": "export const y = 1;\n" });
    await buildProjectIndexIncremental(root, OPTIONS);
    // Both directories hide themselves. The caller's exact scope includes one hidden source but not the other.
    await writeFiles(root, { "a/.gitignore": "*\n", "b/.gitignore": "*\n" });

    const index = await buildProjectIndexIncremental(root, {
      ...OPTIONS,
      files: [path.join(root, "main.ts"), path.join(root, "a/x.ts")],
      filesAreProjectScope: true,
    });

    expect(listed(index, root)).toEqual(["a/x.ts", "main.ts"]);
    const project = await buildProjectIndexIncremental(root, OPTIONS);
    expect(listed(project, root)).toEqual(["main.ts"]);
  });

  it("answers as a cold build of a declared project scope does when the scope names a file outside discovery", async () => {
    const { root, main, ref } = await hiddenProject();
    const scope = { kind: "resolved-files", files: [main, ref] } as const;
    const report: BuildReport = { timings: {} };

    const index = await loadCurrentProjectIndex({ root, scope, options: { ...OPTIONS, report } });
    const cold = await loadCurrentProjectIndex({ root, scope, options: { ...SETTINGS, cache: "off" } });

    expect(report.manifest?.used).toBe(false);
    expect(listed(index, root)).toEqual(["main.ts", "manual/ref.ts"]);
    expect(listed(cold, root)).toEqual(["main.ts", "manual/ref.ts"]);
    const checked: CheckedBuild = { index, cold, extracted: 0 };
    expect(await definitionLocation(checked, root, { file: "main.ts", line: 2, token: "value" })).toBe(
      "manual/ref.ts:1",
    );
    expect(await referenceSummary(checked, root, { file: "manual/ref.ts", line: 1, token: "value" })).toEqual({
      coverage: "complete",
      files: ["main.ts", "manual/ref.ts"],
    });

    // Reopening the project does not inherit the exact scope's override.
    clearMemoryCache();
    const reopened = await createAgentSession({ root, buildOptions: OPTIONS }).loadProject();
    const sites = {
      uses: [{ file: "main.ts", line: 2, token: "value" }],
      declarations: [{ file: "manual/ref.ts", line: 1, token: "value" }],
      rename: true,
    } satisfies ProbeSites;
    expect(relative(root, reopened.files)).toEqual(["main.ts"]);
    expect(await probeAnswers(root, reopened, sites)).toEqual({
      gotos: ["not_found"],
      references: ["not_found"],
      calls: [],
      renames: ["not_found"],
    });
    expect(await probeAnswers(root, await coldSnapshot(root), sites)).toEqual(
      await probeAnswers(root, reopened, sites),
    );
  });
});

describe("an update that retires a hidden module that a live file imports", () => {
  const FILES = {
    "main.ts": 'import { area } from "./manual/ref";\nexport function probe() { return area() + area(); }\n',
    "lost.ts": 'import { area } from "./dynamic/old";\nexport function lost() { return area(); }\n',
    "neighbor.ts": 'import { area } from "./other";\nexport function neighbor() { return area(); }\n',
    "other.ts": "export function area() { return 2; }\n",
    "manual/ref.ts": "export function area() { return 1; }\n",
    "manual/.gitignore": "*\n",
  };
  const SITES = {
    uses: [
      { file: "main.ts", line: 2, token: "area" },
      { file: "main.ts", line: 2, token: "area", occurrence: 2 },
      { file: "lost.ts", line: 2, token: "area" },
      { file: "neighbor.ts", line: 2, token: "area" },
    ],
    declarations: [
      { file: "manual/ref.ts", line: 1, token: "area" },
      { file: "dynamic/old.ts", line: 1, token: "area" },
      { file: "other.ts", line: 1, token: "area" },
    ],
    rename: true,
  } satisfies ProbeSites;
  const TARGET_SITES = ["main.ts:1:10", "main.ts:2:34", "main.ts:2:43", "manual/ref.ts:1:17"];
  const DECOY_SITES = ["neighbor.ts:1:10", "neighbor.ts:2:37", "other.ts:1:17"];
  const lostImportDoubt = { coverage: "partial", unaccountedOccurrence: "lost.ts:1:10" };
  /** Bound uses stay exact, but the import of the retired module leaves a doubt for each remaining declaration. */
  const ANSWERS: ProbedAnswers = {
    gotos: ["manual/ref.ts:1:17", "manual/ref.ts:1:17", "not_found", "other.ts:1:17"],
    references: [{ ...lostImportDoubt, sites: TARGET_SITES }, "not_found", { ...lostImportDoubt, sites: DECOY_SITES }],
    calls: [
      "main.ts:probe -> manual/ref.ts:area @main.ts:2:34",
      "main.ts:probe -> manual/ref.ts:area @main.ts:2:43",
      "neighbor.ts:neighbor -> other.ts:area @neighbor.ts:2:37",
    ],
    renames: [{ safe: false, sites: TARGET_SITES }, "not_found", { safe: false, sites: DECOY_SITES }],
  };

  it.each([
    { named: "files", request: (ref: string) => ({ files: [ref] }) },
    { named: "additionalFiles", request: (ref: string) => ({ additionalFiles: [ref] }) },
  ])("answers as a cold build of the same files does, with the caller's target in $named", async ({ request }) => {
    const root = await committedProject(FILES);
    await writeFiles(root, { "dynamic/old.ts": "export function area() { return -1; }\n" });
    const first = await buildProjectIndexIncremental(root, OPTIONS);
    expect(listed(first, root)).toEqual(["dynamic/old.ts", "lost.ts", "main.ts", "neighbor.ts", "other.ts"]);
    const configHash = (await computeConfigHash(root)).hash;
    // The ignore file sits in an untracked directory that no remaining candidate lies in, so the hash stays the same
    // and only the listing shows that `dynamic/old.ts` is gone.
    await writeFiles(root, { "dynamic/.gitignore": "*\n" });
    expect((await computeConfigHash(root)).hash).toBe(configHash);
    const ref = path.join(root, "manual/ref.ts");
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, ...request(ref), report });

    expect(report.manifest?.reason).toBe("gitListingChanged");
    const intended = ["lost.ts", "main.ts", "manual/ref.ts", "neighbor.ts", "other.ts"];
    const cold = await buildProjectIndexFromFiles(
      root,
      intended.map((file) => path.join(root, file)),
      { ...SETTINGS, cache: "off" },
    );
    expect(listed(index, root)).toEqual(intended);
    expect(await probeAnswers(root, await snapshotOf(root, index), SITES)).toEqual(ANSWERS);
    expect(await probeAnswers(root, await snapshotOf(root, cold), SITES)).toEqual(ANSWERS);
  });
});

describe("a scan root that Git ignores", () => {
  /**
   * The repository's exclude file ignores the scan root itself, so Git lists none of its files and discovery scans the
   * file system instead, listing both. The visible root is the same project with an empty exclude file.
   */
  async function rootProject(ignored: boolean): Promise<string> {
    const outer = await roots.create("cg-ignored-root-");
    runGit(outer, ["init", "-q"]);
    await writeFiles(outer, { "seed.txt": "seed\n" });
    runGit(outer, ["add", "-A"]);
    runGit(outer, ["commit", "-qm", "seed"]);
    await writeFiles(outer, {
      "scope/main.ts": 'import { live } from "./other";\nexport function run() { return live(); }\n',
      "scope/other.ts": "export function live() { return 2; }\n",
      ".git/info/exclude": ignored ? "/scope/\n" : "",
    });
    return path.join(outer, "scope");
  }

  it.each([true, false])("lists both files, as a cold build does (ignored: %s)", async (ignored) => {
    const root = await rootProject(ignored);

    expect(listed(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root)).toEqual(["main.ts", "other.ts"]);
  });

  it.each([true, false])(
    "reconciles from the manifest only when Git covers the scan root (ignored: %s)",
    async (ignored) => {
      const root = await rootProject(ignored);
      await buildProjectIndexIncremental(root, OPTIONS);
      const context = projectFilesModule.createProjectDiscoveryContext(root);
      await computeConfigHash(root, undefined, context);

      const plan = await resolveIncrementalFilePlan(root, OPTIONS, context);

      if (ignored) expect(plan).toBeNull();
      else expect(relative(root, plan?.files)).toEqual(["main.ts", "other.ts"]);
    },
  );

  it.each([
    // What an unchanged update of the ignored root starts is what base starts: the discovery decision is read, not asked.
    {
      ignored: true,
      commands: ["check-ignore", "config", "diff", "ls-files", "ls-files", "rev-parse", "rev-parse", "rev-parse"],
    },
    {
      ignored: false,
      commands: [
        "check-ignore",
        "config",
        "diff",
        "ls-files",
        "ls-files",
        "ls-files",
        "rev-parse",
        "rev-parse",
        "rev-parse",
      ],
    },
  ])(
    "keeps an unchanged update on the manifest, with the Git children of one update (ignored: $ignored)",
    async ({ ignored, commands: expected }) => {
      if (!ignored) useTypeScriptEngine("parsed files");
      const root = await rootProject(ignored);
      await buildProjectIndexIncremental(root, OPTIONS);
      const report: BuildReport = { timings: {} };
      let files: string[] = [];

      const commands = await gitCommandsOf(async () => {
        files = listed(await buildProjectIndexIncremental(root, { ...OPTIONS, report }), root);
      });

      expect(report.manifest?.reason).toBeUndefined();
      expect(report.manifest?.reused).toBe(true);
      expect(report.files?.parsed).toBe(0);
      expect(files).toEqual(["main.ts", "other.ts"]);
      expect(commands).toEqual(expected);
    },
  );

  it.each([
    // The visible root's bare listing reads a full listing of the project, as it does on base.
    {
      ignored: false,
      commands: [
        "check-ignore",
        "config",
        "diff",
        "ls-files",
        "ls-files",
        "ls-files",
        "rev-parse",
        "rev-parse",
        "rev-parse",
      ],
    },
    // Git cannot list this scan root. The one config check and one filesystem listing replace the untrusted diff.
    { ignored: true, commands: ["check-ignore", "config", "ls-files", "rev-parse", "rev-parse", "rev-parse"] },
  ])(
    "lists the files with the Git children of a bare listing (ignored: $ignored)",
    async ({ ignored, commands: expected }) => {
      const root = await rootProject(ignored);
      await buildProjectIndexIncremental(root, OPTIONS);
      const scan = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");
      for (const method of ["listFiles", "discoverFiles"] as const) {
        const session = createAgentSession({ root, buildOptions: OPTIONS });
        let files: string[] = [];

        const commands = await gitCommandsOf(async () => {
          files = (await session[method]?.()) ?? [];
        });

        expect(relative(root, files), method).toEqual(["main.ts", "other.ts"]);
        expect(commands, method).toEqual(expected);
      }
      expect(scan).toHaveBeenCalledTimes(ignored ? 2 : 0);
    },
  );

  it("bounds the realpath work of a bare listing below a Git-ignored scan root", async () => {
    const root = await rootProject(true);
    await buildProjectIndexIncremental(root, OPTIONS);
    const realpath = vi.spyOn(fsp, "realpath");
    const rootKey = pathsModule.fileIdentityKey(root);
    for (const method of ["listFiles", "discoverFiles"] as const) {
      realpath.mockClear();
      const session = createAgentSession({ root, buildOptions: OPTIONS });

      await session[method]?.();

      const ofRoot = realpath.mock.calls.filter(
        ([target]) => typeof target === "string" && pathsModule.fileIdentityKey(target) === rootKey,
      );
      expect(ofRoot.length, method).toBeLessThanOrEqual(4);
    }
  });

  it("drops the files an ignore file hides below an ignored root, as a cold build does", async () => {
    const root = await rootProject(true);
    await writeFiles(root, { "extra/extra.ts": "export const extra = 1;\n" });
    expect(listed(await buildProjectIndexIncremental(root, OPTIONS), root)).toEqual([
      "extra/extra.ts",
      "main.ts",
      "other.ts",
    ]);
    await writeFiles(root, { "extra/.gitignore": "*\n" });

    const index = await buildProjectIndexIncremental(root, OPTIONS);

    expect(listed(index, root)).toEqual(["main.ts", "other.ts"]);
    expect(listed(index, root)).toEqual(listed(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root));
  });
});

describe("a discovery that scans the file system instead of taking Git's listing", () => {
  /**
   * The project root is a directory of a repository that excludes `excluded.ts` through its own exclude file. A
   * gitignore root other than the project root makes discovery scan with `.gitignore` files alone, so it indexes the
   * file that Git's listing omits, on purpose.
   */
  async function overrideProject(): Promise<{ outer: string; root: string; options: BuildOptions }> {
    const outer = await roots.create("cg-ignore-override-");
    runGit(outer, ["init", "-q"]);
    await writeFiles(outer, { "scope/main.ts": "export function main() { return 3; }\n" });
    runGit(outer, ["add", "-A"]);
    runGit(outer, ["commit", "-qm", "seed"]);
    await writeFiles(outer, {
      "scope/excluded.ts": "export function excluded() { return 1; }\n",
      ".git/info/exclude": "excluded.ts\n",
    });
    const root = path.join(outer, "scope");
    return { outer, root, options: { ...OPTIONS, discovery: { gitignoreRoot: outer } } };
  }

  it("does not trust a Git plan for a discovery that uses a different ignore root", async () => {
    const { root, options } = await overrideProject();
    const first = await buildProjectIndexIncremental(root, options);
    expect(listed(first, root)).toEqual(["excluded.ts", "main.ts"]);

    const plan = await resolveIncrementalFilePlan(root, options);

    expect(plan).toBeNull();
    const session = createAgentSession({ root, buildOptions: options });
    expect(relative(root, await session.listFiles?.())).toEqual(["excluded.ts", "main.ts"]);
  });

  it("keeps unchanged signatures when a different ignore root requires discovery", async () => {
    const { root, options } = await overrideProject();
    await buildProjectIndexIncremental(root, options);
    await writeFiles(root, { "main.ts": "export function main() { return 12345; }\n" });
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...options, report });

    expect(report.manifest?.reason).toBeUndefined();
    expect(report.manifest?.reused).toBe(true);
    expect(report.files?.parsed).toBe(1);
    expect(listed(index, root)).toEqual(["excluded.ts", "main.ts"]);
  });

  it("keeps the same update on the manifest when discovery takes Git's listing and omits the excluded file", async () => {
    const { root } = await overrideProject();
    await buildProjectIndexIncremental(root, OPTIONS);
    await writeFiles(root, { "main.ts": "export function main() { return 12345; }\n" });
    const report: BuildReport = { timings: {} };

    const index = await buildProjectIndexIncremental(root, { ...OPTIONS, report });

    expect(report.manifest?.reason).toBeUndefined();
    expect(report.files?.parsed).toBe(1);
    expect(listed(index, root)).toEqual(["main.ts"]);
  });

  it("keeps a transient file that no rule hides any more, and drops it while one does", async () => {
    const { outer, root, options } = await overrideProject();
    await writeFiles(root, { "hidden.ts": "export function hidden() { return 4; }\n" });
    runGit(outer, ["add", "scope/hidden.ts"]);
    runGit(outer, ["commit", "-qm", "track hidden"]);
    // The scan reads `.gitignore` files alone, so Git's listing says nothing of which file the rule hides.
    await writeFiles(root, { ".gitignore": "hidden.ts\n" });
    await buildProjectIndexIncremental(root, { ...options, additionalFiles: [path.join(root, "hidden.ts")] });
    expect(relative(root, (await loadManifest(root, options))?.transientFiles)).toEqual(["hidden.ts"]);
    const planned = async (): Promise<string[]> =>
      relative(root, await createAgentSession({ root, buildOptions: options }).listFiles?.());

    expect(await planned()).toEqual(["excluded.ts", "main.ts"]);

    await writeFiles(root, { ".gitignore": "" });
    expect(await planned()).toEqual(["excluded.ts", "hidden.ts", "main.ts"]);
    const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off", discovery: { gitignoreRoot: outer } });
    expect(listed(cold, root)).toEqual(["excluded.ts", "hidden.ts", "main.ts"]);
  });

  it("takes Git's listing only for a discovery that wants this repository's ignore rules", async (context) => {
    const { outer, root } = await overrideProject();
    const takesGit = (discovery: ProjectFileDiscoveryOptions | undefined, scanRoot = root) =>
      projectFilesModule.discoveryListsThroughGit(
        projectFilesModule.createProjectDiscoveryContext(scanRoot),
        scanRoot,
        discovery,
      );

    expect(await takesGit(undefined)).toBe(true);
    expect(await takesGit({ gitignoreRoot: root })).toBe(true);
    expect(await takesGit({ useGitignore: false })).toBe(false);
    expect(await takesGit({ gitignoreRoot: outer })).toBe(false);

    const alias = await aliases.create("junction", outer, context);
    const aliasedScope = path.join(alias, "scope");
    expect(await takesGit(undefined, aliasedScope)).toBe(true);
    // An aliased root falls back to a scan for each reason that the real root does.
    expect(await takesGit({ useGitignore: false }, aliasedScope)).toBe(false);
    expect(await takesGit({ gitignoreRoot: outer }, aliasedScope)).toBe(false);
    setGitExecutableForTests(path.join(outer, "not-a-git-executable"));
    expect(await takesGit(undefined, aliasedScope)).toBe(false);
    setGitExecutableForTests(null);
    await writeFiles(outer, { ".git/info/exclude": "/scope/\n" });
    expect(await takesGit(undefined, aliasedScope)).toBe(false);
  });
});

describe("planning the files of a warm project", () => {
  const FILES = {
    "main.ts": "export function main() { return 1; }\n",
    "src/util.ts": "export function util() { return 2; }\n",
    ".gitignore": "ignored/\n",
  };

  async function warmProject(): Promise<string> {
    const root = await committedProject(FILES);
    await createAgentSession({ root, buildOptions: OPTIONS }).loadProject({ symbolGraph: "skip" });
    await writeFiles(root, { "main.ts": "export function main() { return 11; }\n" });
    return root;
  }

  it.each(["listFiles", "discoverFiles"] as const)("shares one verified Git listing for bare %s", async (method) => {
    const root = await warmProject();
    const session = createAgentSession({ root, buildOptions: OPTIONS });
    const read = vi.spyOn(fsp, "readFile");
    let files: string[] = [];

    const commands = await gitCommandsOf(async () => {
      files = (await session[method]?.()) ?? [];
    });

    expect(commands).toEqual(TRACKED_RECONCILIATION_COMMANDS);
    expect(read.mock.calls.filter(([file]) => String(file).endsWith(".gitignore"))).toHaveLength(1);
    expect(relative(root, files)).toEqual(["main.ts", "src/util.ts"]);
  });

  it("validates the configuration once for a bare plan", async () => {
    const root = await warmProject();
    const hashSpy = vi.spyOn(projectFilesModule, "collectConfigHashInputFiles");

    const plan = await resolveIncrementalFilePlan(root, OPTIONS);

    expect(relative(root, plan?.files)).toEqual(["main.ts", "src/util.ts"]);
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { layout: "repository", subdirectory: "", files: ["main.ts", "src/util.ts"] },
    { layout: "package", subdirectory: "src", files: ["util.ts"] },
  ])("polls a quiet path-only session at a $layout root without an ignore scan", async ({ subdirectory, files }) => {
    const repository = await fsp.realpath(await committedProject(FILES));
    const root = path.join(repository, subdirectory);
    await buildProjectIndexIncremental(root, OPTIONS);
    const session = createAgentSession({ root, buildOptions: OPTIONS });
    expect(relative(root, await session.listFiles!())).toEqual(files);

    const stat = vi.spyOn(fsp, "stat");
    const lstat = vi.spyOn(fsp, "lstat");
    const commands = await gitCommandsOf(async () => {
      session.markChanged!();
      expect(await session.checkFreshness!()).toEqual({ state: "fresh" });
    });

    expect.soft(commands).toEqual(["diff", "ls-files"]);
    const ignoreProbes = [...stat.mock.calls, ...lstat.mock.calls]
      .map(([file]) => normalizePath(String(file)))
      .filter((file) => file.endsWith("/.gitignore"));
    expect(ignoreProbes).toEqual([]);
  });

  it.each([
    { ignore: ".git/info/exclude", pattern: "/src/util.ts\n" },
    { ignore: ".gitignore", pattern: "/src/util.ts\n" },
    { ignore: "src/.gitignore", pattern: "*\n" },
  ])("keeps a path-only list after an edit to $ignore until the index loads", async ({ ignore, pattern }) => {
    const root = await fsp.realpath(await committedProject(FILES));
    await buildProjectIndexIncremental(root, OPTIONS);
    const session = createAgentSession({ root, buildOptions: OPTIONS, freshness: { policy: "auto" } });
    expect(relative(root, await session.listFiles!())).toEqual(["main.ts", "src/util.ts"]);

    await writeFiles(root, { [ignore]: pattern });
    session.markChanged!();
    expect(await session.checkFreshness!()).toEqual({ state: "fresh" });
    expect(relative(root, await session.listFiles!())).toEqual(["main.ts", "src/util.ts"]);
    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    expect(relative(root, snapshot.files)).toEqual(["main.ts"]);
    expect(relative(root, [...snapshot.fileLookup!.values()])).toEqual(["main.ts"]);
  });

  it("loads after a listing without repeating the manifest file existence pass", async () => {
    const root = normalizePath(await fsp.realpath(await committedProject(FILES)));
    await buildProjectIndexIncremental(root, OPTIONS);
    const report: BuildReport = { timings: {} };
    const session = createAgentSession({ root, buildOptions: { ...OPTIONS, report } });
    expect(relative(root, await session.listFiles!())).toEqual(["main.ts", "src/util.ts"]);

    const access = vi.spyOn(fsp, "access");
    const commands = await gitCommandsOf(async () => {
      expect(relative(root, (await session.loadProject({ symbolGraph: "skip" })).files)).toEqual([
        "main.ts",
        "src/util.ts",
      ]);
    });
    expect(commands).toEqual(TRACKED_RECONCILIATION_COMMANDS);
    const sourceProbes = relative(
      root,
      access.mock.calls.map(([file]) => String(file)),
    );
    for (const file of ["main.ts", "src/util.ts"]) {
      expect(sourceProbes.filter((probe) => probe === file).length).toBeLessThanOrEqual(2);
    }
    expect(report.files?.parsed).toBe(0);
  });

  it("finds an unnamed source that appeared after the session listed files", async () => {
    const root = await committedProject(FILES);
    await buildProjectIndexIncremental(root, OPTIONS);
    const session = createAgentSession({ root, buildOptions: OPTIONS });
    expect(relative(root, await session.listFiles!())).toEqual(["main.ts", "src/util.ts"]);
    await writeFiles(root, { "src/added.ts": "export const added = 1;\n" });

    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    expect(relative(root, snapshot.files)).toEqual(["main.ts", "src/added.ts", "src/util.ts"]);
    expect(relative(root, [...snapshot.fileLookup!.values()])).toContain("src/added.ts");
  });

  it.each(["check", "manual"] as const)(
    "reuses one configuration check and Git listing on a %s session load",
    async (policy) => {
      const root = await committedProject(FILES);
      await buildProjectIndexIncremental(root, OPTIONS);
      const hashSpy = vi.spyOn(projectFilesModule, "collectConfigHashInputFiles");
      const sourceSpy = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");
      const read = vi.spyOn(fsp, "readFile");
      const report: BuildReport = { timings: {} };

      const session = createAgentSession({ root, buildOptions: { ...OPTIONS, report }, freshness: { policy } });
      const commands = await gitCommandsOf(async () => {
        const snapshot = await session.loadProject({ symbolGraph: "skip" });
        expect(relative(root, snapshot.files)).toEqual(["main.ts", "src/util.ts"]);
      });

      expect(commands).toEqual(TRACKED_RECONCILIATION_COMMANDS);
      expect(hashSpy).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.filter(([file]) => String(file).endsWith(".gitignore"))).toHaveLength(1);
      expect(sourceSpy).not.toHaveBeenCalled();
      expect(report.files?.parsed).toBe(0);
    },
  );

  it("hashes once more only for a scope that the first hash does not cover", async () => {
    const root = await warmProject();
    const hashSpy = vi.spyOn(projectFilesModule, "collectConfigHashInputFiles");

    // `useConfig: false` leaves the Codegraph config file out of the session's hash, but not out of the manifest's.
    await createAgentSession({ root, buildOptions: OPTIONS, useConfig: false }).loadProject({ symbolGraph: "skip" });

    expect(hashSpy).toHaveBeenCalledTimes(2);
  });
});

describe("a file whose extension the configuration maps", () => {
  const EXTENSIONS = { ".custom": "ts" };
  const MAPPED: BuildOptions = { ...OPTIONS, languageExtensions: EXTENSIONS };
  const COLD: BuildOptions = { ...SETTINGS, cache: "off", languageExtensions: EXTENSIONS };
  const SOURCE = "export function area() { return 1; }\n";

  /** A committed project whose untracked `known<extension>` an earlier update indexed. */
  async function indexedProject(extension: ".custom" | ".ts"): Promise<string> {
    const root = await committedProject({ "main.ts": "export const main = 1;\n" });
    await writeFiles(root, { [`known${extension}`]: SOURCE });
    await buildProjectIndexIncremental(root, MAPPED);
    clearMemoryCache();
    return root;
  }

  it.each(["listFiles", "discoverFiles"] as const)(
    "shares one verified Git listing for bare %s with a mapped file already indexed",
    async (method) => {
      const root = await indexedProject(".custom");
      const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");
      let files: string[] = [];

      const commands = await gitCommandsOf(async () => {
        files = (await createAgentSession({ root, buildOptions: MAPPED })[method]?.()) ?? [];
      });

      expect(commands).toEqual(TRACKED_RECONCILIATION_COMMANDS);
      expect(askedAbout(root, filter.mock.calls)).toEqual([]);
      expect(relative(root, files)).toEqual(["known.custom", "main.ts"]);
    },
  );

  it("asks discovery about no file in an update that changes nothing", async () => {
    const root = await indexedProject(".custom");
    const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");

    const index = await buildProjectIndexIncremental(root, MAPPED);

    expect(askedAbout(root, filter.mock.calls)).toEqual([]);
    expect(listed(index, root)).toEqual(["known.custom", "main.ts"]);
  });

  it("lists an indexed file among the untracked files of a plan, so that an update compares its stat", async () => {
    const root = await indexedProject(".custom");

    const stat = vi.spyOn(fsp, "stat");
    const lstat = vi.spyOn(fsp, "lstat");
    const known = normalizePath(path.join(root, "known.custom"));
    const plan = await resolveIncrementalFilePlan(root, MAPPED);

    expect(relative(root, plan?.untrackedFiles)).toEqual(["known.custom"]);
    expect(relative(root, plan?.files)).toEqual(["known.custom", "main.ts"]);
    // The lstat replaces the candidate's stat. The earlier stat checks every manifest file.
    expect(stat.mock.calls.filter(([file]) => normalizePath(String(file)) === known)).toHaveLength(1);
    expect(lstat.mock.calls.filter(([file]) => normalizePath(String(file)) === known)).toHaveLength(1);
  });

  it("parses an indexed file that an edit changed, and no other file", async () => {
    const root = await indexedProject(".custom");
    await writeFiles(root, { "known.custom": "export function area() { return 11; }\n" });
    const report: BuildReport = { timings: {} };

    await buildProjectIndexIncremental(root, { ...MAPPED, report });

    expect(report.files?.parsed).toBe(1);
  });

  it("uses the regular-file probe as the mapped file's stat during an update", async () => {
    const root = await indexedProject(".custom");
    const stat = vi.spyOn(fsp, "stat");
    const lstat = vi.spyOn(fsp, "lstat");
    const access = vi.spyOn(fsp, "access");
    const askedAbout = (calls: ReadonlyArray<readonly unknown[]>): number =>
      calls.filter(([file]) => String(file).endsWith("known.custom")).length;

    await buildProjectIndexIncremental(root, MAPPED);

    // Every manifest file gets the existence check; the lstat replaces the stat that follows links.
    expect(askedAbout(access.mock.calls)).toBe(1);
    expect(askedAbout(lstat.mock.calls)).toBe(1);
    expect(askedAbout(stat.mock.calls)).toBe(0);
  });

  it("asks discovery about a new file and no indexed one, and lists both as a cold build does", async () => {
    const root = await indexedProject(".custom");
    await writeFiles(root, { "fresh.custom": SOURCE });
    const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");

    const index = await buildProjectIndexIncremental(root, MAPPED);

    expect(askedAbout(root, filter.mock.calls)).toEqual(["fresh.custom"]);
    expect(listed(index, root)).toEqual(["fresh.custom", "known.custom", "main.ts"]);
    expect(listed(await buildProjectIndex(root, COLD), root)).toEqual(listed(index, root));
  });

  it("keeps asking discovery about an indexed file with a built-in extension", async () => {
    const root = await indexedProject(".ts");
    const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");

    const index = await buildProjectIndexIncremental(root, MAPPED);

    expect(askedAbout(root, filter.mock.calls)).toEqual(["known.ts"]);
    expect(listed(index, root)).toEqual(["known.ts", "main.ts"]);
  });

  describe("when a caller named it while a rule hid it", () => {
    const TARGET = "lib/target.custom";

    /**
     * `lib/target.custom` is hidden by an ignore file that hides itself too, so the configuration hash stays as it was
     * when the file goes, and a caller names the file: the manifest records it as transient, not as a file discovery lists.
     */
    async function namedProject(): Promise<string> {
      const root = await committedProject({ "main.ts": "export const main = 1;\n" });
      await writeFiles(root, { "lib/.gitignore": "*\n", [TARGET]: SOURCE });
      await buildProjectIndexIncremental(root, { ...MAPPED, additionalFiles: [path.join(root, TARGET)] });
      expect(relative(root, (await loadManifest(root, MAPPED))?.transientFiles)).toEqual([TARGET]);
      await fsp.rm(path.join(root, "lib/.gitignore"));
      clearMemoryCache();
      return root;
    }

    it("stays in an update that names no file, once no rule hides it, as a cold build lists it", async () => {
      const root = await namedProject();

      const index = await buildProjectIndexIncremental(root, MAPPED);

      expect(listed(index, root)).toEqual([TARGET, "main.ts"]);
      expect(listed(await buildProjectIndex(root, COLD), root)).toEqual([TARGET, "main.ts"]);
    });

    it("stays in a reopened manual session", async () => {
      const root = await namedProject();
      const session = createAgentSession({ root, buildOptions: MAPPED, freshness: { policy: "manual" } });

      const snapshot = await session.loadProject({ symbolGraph: "skip" });

      expect(relative(root, snapshot.files)).toEqual([TARGET, "main.ts"]);
    });

    it("lists it among the untracked files of a plan", async () => {
      const root = await namedProject();

      const plan = await resolveIncrementalFilePlan(root, MAPPED);

      expect(relative(root, plan?.untrackedFiles)).toEqual([TARGET]);
      expect(relative(root, plan?.files)).toEqual([TARGET, "main.ts"]);
    });
  });
});

describe("a file that a caller named and discovery did not list", () => {
  const TARGET = "lib/target.ts";
  const TARGET_SOURCE = "export function area() { return 1; }\n";
  const RULE = `${TARGET}\n`;
  /** The files that no rule hides. */
  const FILES: Record<string, string> = {
    "main.ts": 'import { area } from "./lib/target";\nexport function probe() { return area() + area(); }\n',
    "other.ts": "export function area() { return 2; }\n",
    "neighbor.ts": 'import { area } from "./other";\nexport function neighbor() { return area(); }\n',
  };
  const SITES = {
    uses: [
      { file: "main.ts", line: 2, token: "area" },
      { file: "main.ts", line: 2, token: "area", occurrence: 2 },
      { file: "neighbor.ts", line: 2, token: "area" },
    ],
    declarations: [
      { file: TARGET, line: 1, token: "area" },
      { file: "other.ts", line: 1, token: "area" },
    ],
    rename: true,
  } satisfies ProbeSites;
  /** The portable handle of the declaration, as a cold build of the revealed project names it. */
  const HANDLE = formatAgentSymbolHandle({ file: TARGET, name: "area", line: 1, column: 17 });

  type Kind = "clean tracked" | "dirty tracked" | "flagged tracked" | "untracked";
  type Phase = "hidden" | "revealed";
  const KINDS: readonly Kind[] = ["clean tracked", "dirty tracked", "flagged tracked", "untracked"];
  const PHASES: readonly Phase[] = ["hidden", "revealed"];
  const CASES = KINDS.flatMap((kind) => PHASES.map((phase) => ({ kind, phase })));

  /**
   * The project with `lib/target.ts` hidden by a rule and indexed because a caller named it, so the manifest records
   * it as transient: tracked and unchanged, tracked and edited since, tracked and flagged assume-unchanged (an edit
   * after the build is one that Git's diff never names), or untracked. Git ignores nothing it tracks, so the tracked
   * file is committed before the rule exists and the untracked one after.
   */
  async function namedProject(kind: Kind): Promise<string> {
    const tracked = kind !== "untracked";
    const committed = tracked ? { ...FILES, [TARGET]: TARGET_SOURCE } : { ...FILES, ".gitignore": RULE };
    const root = await committedProject(committed);
    await writeFiles(root, tracked ? { ".gitignore": RULE } : { [TARGET]: TARGET_SOURCE });
    if (kind === "dirty tracked") await writeFiles(root, { [TARGET]: "export function area() { return 11; }\n" });
    if (kind === "flagged tracked") runGit(root, ["update-index", "--assume-unchanged", TARGET]);
    await buildProjectIndexIncremental(root, { ...OPTIONS, additionalFiles: [path.join(root, TARGET)] });
    expect(relative(root, (await loadManifest(root, OPTIONS))?.transientFiles)).toEqual([TARGET]);
    if (kind === "flagged tracked") await writeFiles(root, { [TARGET]: "export function area() { return 12; }\n" });
    clearMemoryCache();
    return root;
  }

  /** The rule that hid the file, negated: a change of the configuration that Git reports for no tracked file. */
  async function stage(root: string, phase: Phase): Promise<void> {
    if (phase === "revealed") await writeFiles(root, { ".gitignore": `${TARGET}\n!${TARGET}\n` });
  }

  function listedIn(phase: Phase): string[] {
    const others = ["main.ts", "neighbor.ts", "other.ts"];
    return phase === "revealed" ? [TARGET, ...others] : others;
  }

  it.each(CASES)("lists what a cold build lists, for listFiles and discoverFiles ($kind, $phase)", async (scenario) => {
    const root = await namedProject(scenario.kind);
    await stage(root, scenario.phase);

    for (const method of ["listFiles", "discoverFiles"] as const) {
      const session = createAgentSession({ root, buildOptions: OPTIONS });
      expect(relative(root, await session[method]?.()), method).toEqual(listedIn(scenario.phase));
    }
    expect(listed(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root)).toEqual(
      listedIn(scenario.phase),
    );
  });

  it.each(CASES)("answers as a cold build does in a reopened manual session ($kind, $phase)", async (scenario) => {
    const root = await namedProject(scenario.kind);
    await stage(root, scenario.phase);
    const session = createAgentSession({ root, buildOptions: OPTIONS, freshness: { policy: "manual" } });

    const snapshot = await session.loadProject();

    expect(relative(root, snapshot.files)).toEqual(listedIn(scenario.phase));
    const answers = await probeAnswers(root, snapshot, SITES);
    expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), SITES));
    expect(answers.gotos[0]).toBe(scenario.phase === "revealed" ? `${TARGET}:1:17` : "not_found");
    // The handle that a cold build gives the declaration names a file of this session's snapshot, or no file of it.
    const callers = await findCallersWithSession(session, { root, handle: HANDLE, depth: 1 }).then(
      (response) => response.entries.map((entry) => entry.symbol.name),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(callers).toEqual(scenario.phase === "revealed" ? ["probe"] : expect.stringContaining("stale or missing"));
  });

  it.each(CASES)("updates to what a cold build lists ($kind, $phase)", async (scenario) => {
    const root = await namedProject(scenario.kind);
    await stage(root, scenario.phase);

    const index = await buildProjectIndexIncremental(root, OPTIONS);

    expect(listed(index, root)).toEqual(listedIn(scenario.phase));
    expect(await probeAnswers(root, await snapshotOf(root, index), SITES)).toEqual(
      await probeAnswers(root, await coldSnapshot(root), SITES),
    );
  });

  describe("when discovery already lists the named file", () => {
    const LISTED = [TARGET, "main.ts", "neighbor.ts", "other.ts"];

    /**
     * The caller names a new file, but discovery lists it in its own right. It remains a project member without
     * the override, including after a later edit.
     */
    async function listedProject(): Promise<string> {
      const root = await committedProject(FILES);
      await buildProjectIndexIncremental(root, OPTIONS);
      await writeFiles(root, { [TARGET]: TARGET_SOURCE });
      runGit(root, ["add", "-A"]);
      runGit(root, ["commit", "-qm", "add target"]);
      await buildProjectIndexIncremental(root, { ...OPTIONS, additionalFiles: [path.join(root, TARGET)] });
      expect(relative(root, (await loadManifest(root, OPTIONS))?.transientFiles)).toEqual([]);
      await writeFiles(root, { [TARGET]: "export function area() { return 11; }\n" });
      clearMemoryCache();
      return root;
    }

    it("stays in an update that names no file", async () => {
      const root = await listedProject();

      const index = await buildProjectIndexIncremental(root, OPTIONS);

      expect(listed(index, root)).toEqual(LISTED);
      expect(await probeAnswers(root, await snapshotOf(root, index), SITES)).toEqual(
        await probeAnswers(root, await coldSnapshot(root), SITES),
      );
    });

    it("stays in the listings and in a manual session", async () => {
      const root = await listedProject();

      for (const method of ["listFiles", "discoverFiles"] as const) {
        const session = createAgentSession({ root, buildOptions: OPTIONS });
        expect(relative(root, await session[method]?.()), method).toEqual(LISTED);
      }
      const session = createAgentSession({ root, buildOptions: OPTIONS, freshness: { policy: "manual" } });
      const snapshot = await session.loadProject();
      expect(relative(root, snapshot.files)).toEqual(LISTED);
      expect(await probeAnswers(root, snapshot, SITES)).toEqual(
        await probeAnswers(root, await coldSnapshot(root), SITES),
      );
    });
  });

  it("asks discovery about the transient files and no other file, with the Git children of one full listing", async () => {
    const root = await namedProject("clean tracked");
    const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");

    const commands = await gitCommandsOf(async () => {
      await createAgentSession({ root, buildOptions: OPTIONS }).listFiles?.();
    });

    expect(askedAbout(root, filter.mock.calls)).toEqual([TARGET]);
    expect(commands).toEqual([
      "check-ignore",
      "config",
      "diff",
      "ls-files",
      "ls-files",
      "ls-files",
      "rev-parse",
      "rev-parse",
    ]);
  });

  it("does not check individual overrides when the manifest records none", async () => {
    const root = await committedProject({
      "main.ts": "export const main = 1;\n",
      "other.ts": "export const other = 2;\n",
    });
    await buildProjectIndexIncremental(root, OPTIONS);
    const filter = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");
    let files: string[] = [];

    const commands = await gitCommandsOf(async () => {
      files = (await createAgentSession({ root, buildOptions: OPTIONS }).listFiles?.()) ?? [];
    });

    expect(relative(root, files)).toEqual(["main.ts", "other.ts"]);
    expect(askedAbout(root, filter.mock.calls)).toEqual([]);
    expect(commands).toEqual(TRACKED_RECONCILIATION_COMMANDS);
  });
});

describe("the check for indexed files that left the listing", () => {
  // A full scan still exceeds the 20-lookup budget without hundreds of fixture writes.
  const TRACKED_FILES = 32;
  const FILES: Record<string, string> = {};
  for (let index = 0; index < TRACKED_FILES; index += 1)
    FILES[`src/file${index}.ts`] = `export const value${index} = ${index};\n`;

  /** The calls to `fileIdentityKey` that functions named `caller...` make while `run` runs, and what `run` returns. */
  async function identityKeysFrom<T>(caller: string, run: () => Promise<T>): Promise<{ calls: number; result: T }> {
    const identityKey = pathsModule.fileIdentityKey;
    let calls = 0;
    vi.spyOn(pathsModule, "fileIdentityKey").mockImplementation((file) => {
      if ((new Error().stack ?? "").includes(caller)) calls += 1;
      return identityKey(file);
    });
    try {
      const result = await run();
      return { calls, result };
    } finally {
      vi.mocked(pathsModule.fileIdentityKey).mockRestore();
    }
  }

  async function projectWithUntrackedFile(): Promise<string> {
    const root = await committedProject(FILES);
    await writeFiles(root, { "scratch.ts": "export const scratch = 1;\n" });
    await buildProjectIndexIncremental(root, OPTIONS);
    return root;
  }

  it("looks one untracked file up without a path-identity pass over the project, in a plan", async () => {
    const root = await projectWithUntrackedFile();
    const context = projectFilesModule.createProjectDiscoveryContext(root);
    await computeConfigHash(root, undefined, context);

    const { calls, result: plan } = await identityKeysFrom("findIndexedFiles", () =>
      resolveIncrementalFilePlan(root, OPTIONS, context),
    );

    expect(relative(root, plan?.files)).toContain("scratch.ts");
    // One lookup of the file, never one per Git candidate.
    expect(calls).toBeLessThan(20);
  });

  it("looks one untracked file up without a path-identity pass over the project, in an update", async () => {
    useTypeScriptEngine("parsed files");
    const root = await projectWithUntrackedFile();
    const report: BuildReport = { timings: {} };

    const { calls } = await identityKeysFrom("findIndexedFiles", () =>
      buildProjectIndexIncremental(root, { ...OPTIONS, report }),
    );

    expect(report.manifest?.reused).toBe(true);
    expect(report.files?.parsed).toBe(0);
    expect(calls).toBeLessThan(20);
  });

  describe("by file", () => {
    async function untrackedProject(): Promise<{ root: string; file: string }> {
      const root = await committedProject({ "tracked.ts": "export const tracked = 1;\n" });
      await writeFiles(root, { "dir/untracked.ts": "export const untracked = 1;\n" });
      return { root, file: normalizePath(path.join(root, "dir", "untracked.ts")) };
    }

    /** What the check names, given the manifest's file for `dir/untracked.ts` (spelled as a manifest spells it). */
    async function unlisted(
      root: string,
      extra: { manifest?: { symlinks?: string[]; transientFiles?: string[] }; requestedFiles?: string[] } = {},
      discovery?: ProjectFileDiscoveryOptions,
      file = normalizePath(path.join(root, "dir", "untracked.ts")),
    ): Promise<string[]> {
      const context = projectFilesModule.createProjectDiscoveryContext(root);
      const signals = await listGitWorktreeSignals(root, undefined, context);
      const found = await findIndexedFilesNoLongerListed({
        projectRoot: root,
        unsignedFiles: [file],
        listing: gitWorktreeListing(signals, root, discovery, context),
        manifest: {},
        ...extra,
      });
      return relative(root, found);
    }

    it("names a file that a rule hides, but not one that Git still lists", async () => {
      const { root } = await untrackedProject();
      expect(await unlisted(root)).toEqual([]);

      await writeFiles(root, { "dir/.gitignore": "*\n" });
      expect(await unlisted(root)).toEqual(["dir/untracked.ts"]);
    });

    it("leaves the files that Git does not list by design: a symlink's, transient ones, and the ones the caller named", async () => {
      const { root, file } = await untrackedProject();
      await writeFiles(root, { "dir/.gitignore": "*\n" });

      expect(await unlisted(root, { manifest: { symlinks: [normalizePath(path.join(root, "dir"))] } })).toEqual([]);
      expect(await unlisted(root, { manifest: { transientFiles: [file] } })).toEqual([]);
      expect(await unlisted(root, { requestedFiles: [file] })).toEqual([]);
    });

    it("does not call a file missing when the discovery does not take Git's listing", async () => {
      const { root } = await untrackedProject();
      await writeFiles(root, { "dir/.gitignore": "*\n" });

      expect(await unlisted(root, {}, { useGitignore: false })).toEqual([]);
      expect(await unlisted(root, {}, { gitignoreRoot: path.dirname(root) })).toEqual([]);
    });

    it("does not call a file missing that the listing spells with another case, where the file system folds case", async () => {
      const { root } = await untrackedProject();
      pathsModule.resetFileIdentityCaseSensitivityForTests(true);
      const respelled = normalizePath(path.join(root, "DIR", "untracked.ts"));
      expect(await unlisted(root, {}, undefined, respelled)).toEqual([]);

      await writeFiles(root, { "dir/.gitignore": "*\n" });
      expect(await unlisted(root, {}, undefined, respelled)).toEqual(["DIR/untracked.ts"]);
    });

    it("asks nothing of the listing when every indexed file carries a Git signature", async () => {
      const { root } = await untrackedProject();
      const refusing = {
        holds: () => {
          throw new Error("the listing was read");
        },
        paths: () => {
          throw new Error("the listing was read");
        },
        isAuthoritative: () => Promise.reject(new Error("the listing was read")),
      };

      expect(
        await findIndexedFilesNoLongerListed({ projectRoot: root, unsignedFiles: [], listing: refusing, manifest: {} }),
      ).toEqual([]);
    });

    it("leaves the files inside a submodule, which only the submodule's own repository lists", async () => {
      const source = await committedProject({ "lib.ts": "export const lib = 1;\n" });
      const root = await committedProject({ "main.ts": "export const main = 1;\n" });
      runGit(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "vendor/lib"]);
      runGit(root, ["commit", "-qm", "add submodule"]);
      const inside = normalizePath(path.join(root, "vendor", "lib", "lib.ts"));
      const context = projectFilesModule.createProjectDiscoveryContext(root);
      const signals = await listGitWorktreeSignals(root, undefined, context);

      const found = await findIndexedFilesNoLongerListed({
        projectRoot: root,
        unsignedFiles: [inside],
        listing: gitWorktreeListing(signals, root, undefined, context),
        manifest: {},
      });

      expect(found).toEqual([]);
    });
  });

  describe("a file whose name only changed its case", () => {
    /** Whether the file system treats `a.txt` and `A.TXT` as one name; the rename below is no respelling otherwise. */
    async function foldsCase(root: string): Promise<boolean> {
      const probe = path.join(root, "case-probe.txt");
      await fsp.writeFile(probe, "probe");
      const folded = await fsp.access(path.join(root, "CASE-PROBE.TXT")).then(
        () => true,
        () => false,
      );
      await fsp.rm(probe);
      return folded;
    }

    async function renamedProject(): Promise<string | undefined> {
      const root = await committedProject({ "tracked.ts": "export const tracked = 1;\n" });
      if (!(await foldsCase(root))) return undefined;
      await writeFiles(root, { "dir/Local.ts": "export const local = 1;\n" });
      await buildProjectIndexIncremental(root, OPTIONS);
      const swap = path.join(root, "dir", "swap.tmp");
      await fsp.rename(path.join(root, "dir", "Local.ts"), swap);
      await fsp.rename(swap, path.join(root, "dir", "LOCAL.ts"));
      return root;
    }

    it("retires the old spelling in an update without a full source listing", async () => {
      const root = await renamedProject();
      if (!root) return;
      const asked = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");
      const report: BuildReport = { timings: {} };

      const index = await buildProjectIndexIncremental(root, { ...OPTIONS, report });

      expect(asked).not.toHaveBeenCalled();
      expect(report.manifest?.reason).toBeUndefined();
      expect(listed(index, root)).toEqual(["dir/LOCAL.ts", "tracked.ts"]);
    });

    it("retires the old spelling in a plan without a full source listing", async () => {
      const root = await renamedProject();
      if (!root) return;
      const asked = vi.spyOn(projectFilesModule, "listProjectFilesWithGitCandidates");

      const plan = await resolveIncrementalFilePlan(root, OPTIONS);

      expect(asked).not.toHaveBeenCalled();
      expect(relative(root, plan?.files)).toEqual(["dir/LOCAL.ts", "tracked.ts"]);
    });

    it("keeps the new spelling and drops a hidden directory when both change in one update", async () => {
      const root = await committedProject({
        "main.ts":
          'import { local } from "./dir/Local";\nimport { hidden } from "./dynamic/hidden";\nexport function run() { return local() + hidden(); }\n',
      });
      if (!(await foldsCase(root))) return;
      await writeFiles(root, {
        "dir/Local.ts": "export function local() { return 1; }\n",
        "dynamic/hidden.ts": "export function hidden() { return 2; }\n",
      });
      await buildProjectIndexIncremental(root, OPTIONS);
      clearMemoryCache();
      const swap = path.join(root, "dir", "swap.tmp");
      await fsp.rename(path.join(root, "dir", "Local.ts"), swap);
      await fsp.rename(swap, path.join(root, "dir", "LOCAL.ts"));
      await writeFiles(root, { "dynamic/.gitignore": "*\n" });
      const report: BuildReport = { timings: {} };

      const index = await buildProjectIndexIncremental(root, { ...OPTIONS, report });

      expect(report.manifest?.reason).toBe("gitListingChanged");
      expect(listed(index, root)).toEqual(["dir/LOCAL.ts", "main.ts"]);
      const sites = {
        uses: [
          { file: "main.ts", line: 3, token: "local" },
          { file: "main.ts", line: 3, token: "hidden" },
        ],
        declarations: [
          { file: "dir/LOCAL.ts", line: 1, token: "local" },
          { file: "dynamic/hidden.ts", line: 1, token: "hidden" },
        ],
        rename: true,
      } satisfies ProbeSites;
      const answers = await probeAnswers(root, await snapshotOf(root, index), sites);
      expect(answers).toEqual({
        gotos: ["dir/LOCAL.ts:1:17", "not_found"],
        references: [
          { coverage: "complete", sites: ["dir/LOCAL.ts:1:17", "main.ts:1:10", "main.ts:3:32"] },
          "not_found",
        ],
        calls: ["main.ts:run -> dir/LOCAL.ts:local @main.ts:3:32"],
        renames: [{ safe: true, sites: ["dir/LOCAL.ts:1:17", "main.ts:1:10", "main.ts:3:32"] }, "not_found"],
      });
      expect(await probeAnswers(root, await coldSnapshot(root), sites)).toEqual(answers);
    });
  });

  it("turns the rediscovered listing into one exact-path set, not two", async () => {
    const root = await projectWithUntrackedFile();
    const RealSet = Set;
    const sources: unknown[][] = [];
    class RecordingSet<T> extends RealSet<T> {
      constructor(values?: Iterable<T> | null) {
        super(values);
        if (Array.isArray(values) && values.length >= TRACKED_FILES) sources.push(values);
      }
    }
    vi.stubGlobal("Set", RecordingSet);
    try {
      await buildProjectIndexIncremental(root, { ...OPTIONS, cacheStrict: true });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((source, index) => sources.indexOf(source) !== index)).toEqual([]);
  });
});

describe("when discovery cannot take Git's listing, through an alias of the project root", () => {
  /**
   * `scope` holds `main.ts` and `other.ts`, an `excluded.ts` that only Git's exclude file hides, and an `ignored.ts`
   * that its own `.gitignore` hides. A scan reads `.gitignore` files alone.
   */
  async function scopeProject(): Promise<{ outer: string; root: string }> {
    const outer = await fsp.realpath(
      await committedProject({
        "scope/main.ts": 'import { other } from "./other";\nexport const main = other;\n',
        "scope/other.ts": "export const other = 1;\n",
        "scope/.gitignore": "ignored.ts\n",
      }),
    );
    await writeFiles(outer, {
      "scope/excluded.ts": "export const excluded = 1;\n",
      "scope/ignored.ts": "export const ignored = 1;\n",
      ".git/info/exclude": "excluded.ts\n",
    });
    return { outer, root: path.join(outer, "scope") };
  }

  const SCAN = ["excluded.ts", "main.ts", "other.ts"];
  type Cause = {
    cause: string;
    listed: string[];
    /** Whether the update adds a file. An update does not find one below a root that Git ignores, at any root. */
    addsFile: boolean;
    prepare: (outer: string) => Promise<BuildOptions>;
  };
  const CAUSES: Cause[] = [
    { cause: "Git lists the root", listed: ["main.ts", "other.ts"], addsFile: true, prepare: async () => ({}) },
    {
      cause: "Git ignores the root",
      listed: SCAN,
      addsFile: false,
      prepare: async (outer) => {
        await writeFiles(outer, { ".git/info/exclude": "/scope/\n" });
        return {};
      },
    },
    {
      cause: "Git is unavailable",
      listed: SCAN,
      addsFile: true,
      prepare: async (outer) => {
        setGitExecutableForTests(path.join(outer, "not-a-git-executable"));
        return {};
      },
    },
    {
      cause: "the discovery uses no ignore rule",
      listed: ["excluded.ts", "ignored.ts", "main.ts", "other.ts"],
      addsFile: true,
      prepare: async () => ({ discovery: { useGitignore: false } }),
    },
    {
      cause: "the discovery takes its rules from the repository root",
      listed: SCAN,
      addsFile: true,
      prepare: async (outer) => ({ discovery: { gitignoreRoot: outer } }),
    },
  ];

  it.for(CAUSES)("lists and updates through an alias as a cold build does when $cause", async (scenario, context) => {
    if (scenario.cause === "the discovery uses no ignore rule") useTypeScriptEngine("parsed files");
    const { outer, root } = await scopeProject();
    const options: BuildOptions = {
      ...OPTIONS,
      cacheDir: await roots.create("cg-alias-cache-"),
      ...(await scenario.prepare(outer)),
    };
    const alias = await aliases.create("junction", root, context);
    const cold = async (target: string): Promise<ProjectIndex> =>
      await buildProjectIndex(target, { ...options, cache: "off" });

    // The real root answers as the cause says, and the alias answers the same, cold and from the manifest.
    expect(listed(await cold(root), root)).toEqual(scenario.listed);
    expect(listed(await cold(alias), alias)).toEqual(scenario.listed);
    expect(listed(await buildProjectIndexIncremental(alias, options), alias)).toEqual(scenario.listed);
    const report: BuildReport = { timings: {} };
    expect(listed(await buildProjectIndexIncremental(alias, { ...options, report }), alias)).toEqual(scenario.listed);
    expect(report.files?.parsed).toBe(0);

    // An edit and a deleted file, and an added file where an update can find one.
    const added = scenario.addsFile ? { "fresh.ts": "export const fresh = 1;\n" } : {};
    await writeFiles(root, { "main.ts": "export const main = 2;\n", ...added });
    await fsp.rm(path.join(root, "other.ts"));
    const warm = await buildProjectIndexIncremental(alias, options);
    const updated = [...scenario.listed.filter((file) => file !== "other.ts"), ...Object.keys(added)].sort();
    expect(listed(warm, alias)).toEqual(updated);
    expect(new Set(warm.graph.edges)).toEqual(new Set((await cold(alias)).graph.edges));
  });
});
