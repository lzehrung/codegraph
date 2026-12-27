import { writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createAgentSession, orientCodegraphWithSession } from "../src/agent.js";
import { buildProjectIndex, buildProjectIndexIncremental } from "../src/index.js";
import { createCodegraphMcpHandlers, createCodegraphMcpResources } from "../src/mcp/handlers.js";
import {
  createGitDiscoveryCache,
  getGitRepositoryRoot,
  isGitRepo,
  listChangedFiles,
  listGitExcludeFiles,
  listUntrackedFiles,
  setGitExecutableForTests,
} from "../src/util/git.js";
import {
  collectConfigHashInputFiles,
  createProjectDiscoveryContext,
  listProjectFiles,
} from "../src/util/project-files.js";
import { runGit } from "./helpers/git.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { captureCli } from "./helpers/cli.js";

const temps = createTempRootRegistry();
afterAll(async () => {
  await temps.cleanup();
});

describe("Git process reuse", () => {
  it("memoizes concurrent repository checks per resolved root when callers share one GitDiscoveryCache", async () => {
    const root = await temps.create("codegraph-git-processes-");
    runGit(root, ["init"]);
    const traceFile = path.join(root, "git-trace.log");
    const cache = createGitDiscoveryCache();
    const originalGitTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = traceFile;
    let results: boolean[];
    try {
      results = await Promise.all([
        isGitRepo(root, cache),
        isGitRepo(root, cache),
        isGitRepo(path.resolve(root), cache),
      ]);
    } finally {
      if (originalGitTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = originalGitTrace;
    }

    expect(results).toEqual([true, true, true]);
    const trace = await fsp.readFile(traceFile, "utf8");
    expect(trace.match(/git rev-parse --is-inside-work-tree/g)).toHaveLength(1);
  });

  it("does not share repository checks across callers with no explicit GitDiscoveryCache", async () => {
    // Without an explicit cache, isGitRepo must stay fresh: no hidden module-global memo
    // may serve a stale answer to an unrelated caller in the same process.
    const root = await temps.create("codegraph-git-processes-uncached-");
    runGit(root, ["init"]);
    const traceFile = path.join(root, "git-trace.log");
    const originalGitTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = traceFile;
    let results: boolean[];
    try {
      results = await Promise.all([isGitRepo(root), isGitRepo(root), isGitRepo(path.resolve(root))]);
    } finally {
      if (originalGitTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = originalGitTrace;
    }

    expect(results).toEqual([true, true, true]);
    const trace = await fsp.readFile(traceFile, "utf8");
    expect(trace.match(/git rev-parse --is-inside-work-tree/g)).toHaveLength(3);
  });

  it("detects a non-Git directory becoming a Git repository without a stale cached answer", async () => {
    const root = await temps.create("codegraph-git-transition-");

    expect(await isGitRepo(root)).toBe(false);

    runGit(root, ["init"]);

    expect(await isGitRepo(root)).toBe(true);
  });

  it("respects a Git discovery ceiling and explicit repository environment", async () => {
    const root = await temps.create("codegraph-git-ceiling-");
    const ceiling = await fsp.realpath(root);
    const repository = path.join(ceiling, "repo");
    const child = await writeChild(repository);
    const plain = await writeChild(path.join(ceiling, "plain"));
    runGit(repository, ["init"]);
    const overrides = ["GIT_CEILING_DIRECTORIES", "GIT_DIR", "GIT_WORK_TREE"] as const;
    const before = overrides.map((key) => process.env[key]);
    try {
      process.env.GIT_CEILING_DIRECTORIES = repository;
      expect(await isGitRepo(child)).toBe(false);
      delete process.env.GIT_CEILING_DIRECTORIES;
      expect(await isGitRepo(child)).toBe(true);
      expect(await isGitRepo(plain)).toBe(false);
      process.env.GIT_DIR = path.join(repository, ".git");
      process.env.GIT_WORK_TREE = plain;
      expect(await isGitRepo(plain)).toBe(true);
    } finally {
      overrides.forEach((key, i) => {
        const value = before[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
  });

  it("reflects a configured core.excludesFile change in a fresh GitDiscoveryCache but not a reused one", async () => {
    const root = await temps.create("codegraph-git-excludes-fresh-");
    runGit(root, ["init"]);
    const firstExcludes = path.join(root, "first-excludes.txt");
    const secondExcludes = path.join(root, "second-excludes.txt");
    await fsp.writeFile(firstExcludes, "first.ignored\n", "utf8");
    await fsp.writeFile(secondExcludes, "second.ignored\n", "utf8");
    runGit(root, ["config", "core.excludesFile", firstExcludes]);

    const reusedCache = createGitDiscoveryCache();
    const beforeChange = await listGitExcludeFiles(root, { discoveryCache: reusedCache });
    expect(beforeChange.map((source) => path.resolve(source.file))).toContain(path.resolve(firstExcludes));

    runGit(root, ["config", "core.excludesFile", secondExcludes]);

    // The same cache instance still answers for this operation: it must not re-probe Git
    // mid-operation and silently change the config-hash input set out from under a caller.
    const stillReused = await listGitExcludeFiles(root, { discoveryCache: reusedCache });
    expect(stillReused.map((source) => path.resolve(source.file))).toContain(path.resolve(firstExcludes));
    expect(stillReused.map((source) => path.resolve(source.file))).not.toContain(path.resolve(secondExcludes));

    // A fresh context for the next operation must see the current configured excludes file,
    // proving no hidden global memo pins the stale answer beyond its own operation.
    const freshCache = createGitDiscoveryCache();
    const afterChange = await listGitExcludeFiles(root, { discoveryCache: freshCache });
    expect(afterChange.map((source) => path.resolve(source.file))).toContain(path.resolve(secondExcludes));
    expect(afterChange.map((source) => path.resolve(source.file))).not.toContain(path.resolve(firstExcludes));
  });

  it("keeps respectGitignore:true and respectGitignore:false results distinct within one shared GitDiscoveryCache", async () => {
    const root = await temps.create("codegraph-git-untracked-respect-");
    runGit(root, ["init"]);
    await fsp.writeFile(path.join(root, ".gitignore"), "ignored.txt\n", "utf8");
    runGit(root, ["add", ".gitignore"]);
    runGit(root, ["commit", "-m", "ignore rule"]);
    await fsp.writeFile(path.join(root, "plain.txt"), "plain\n", "utf8");
    await fsp.writeFile(path.join(root, "ignored.txt"), "ignored\n", "utf8");

    const cache = createGitDiscoveryCache();
    const respecting = await listUntrackedFiles(root, { discoveryCache: cache, respectGitignore: true });
    const ignoringRules = await listUntrackedFiles(root, { discoveryCache: cache, respectGitignore: false });

    const respectingNames = respecting.map((file) => path.basename(file)).sort();
    const ignoringNames = ignoringRules.map((file) => path.basename(file)).sort();

    expect(respectingNames).toEqual(["plain.txt"]);
    expect(ignoringNames).toEqual(["ignored.txt", "plain.txt"]);
  });

  it("shows newly added untracked files to a fresh GitDiscoveryCache while a reused cache stays stable", async () => {
    const root = await temps.create("codegraph-git-untracked-fresh-");
    runGit(root, ["init"]);
    await fsp.writeFile(path.join(root, "first.txt"), "first\n", "utf8");

    const reusedCache = createGitDiscoveryCache();
    const beforeAdd = await listUntrackedFiles(root, { discoveryCache: reusedCache });
    expect(beforeAdd.map((file) => path.basename(file)).sort()).toEqual(["first.txt"]);

    await fsp.writeFile(path.join(root, "second.txt"), "second\n", "utf8");

    const stillReused = await listUntrackedFiles(root, { discoveryCache: reusedCache });
    expect(stillReused.map((file) => path.basename(file)).sort()).toEqual(["first.txt"]);

    const freshCache = createGitDiscoveryCache();
    const afterAdd = await listUntrackedFiles(root, { discoveryCache: freshCache });
    expect(afterAdd.map((file) => path.basename(file)).sort()).toEqual(["first.txt", "second.txt"]);
  });
  it("shares working-tree diffs within an operation without retaining them across updates", async () => {
    const root = await temps.create("codegraph-git-working-diff-");
    await fsp.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "tracked.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    const traceFile = path.join(root, "git-trace.log");
    const originalGitTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = traceFile;
    const cache = createGitDiscoveryCache();
    const options = { base: "HEAD", head: "WORKTREE", discoveryCache: cache };
    try {
      expect(await Promise.all([listChangedFiles(root, options), listChangedFiles(root, options)])).toEqual([[], []]);
      await fsp.writeFile(path.join(root, "tracked.ts"), "export const tracked = 2;\n");
      expect(await listChangedFiles(root, options)).toEqual([]);
      const fresh = await listChangedFiles(root, { ...options, discoveryCache: createGitDiscoveryCache() });
      expect(fresh.map((file) => path.basename(file))).toEqual(["tracked.ts"]);
    } finally {
      if (originalGitTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = originalGitTrace;
    }
    const trace = await fsp.readFile(traceFile, "utf8");
    expect(trace.match(/git diff [^\r\n]*--name-only/g)).toHaveLength(2);
  });
  it("keeps complete rename history separate from destination-only working-tree diffs", async () => {
    const root = await temps.create("codegraph-git-rename-history-");
    await fsp.writeFile(path.join(root, "before.ts"), "export const value = 1;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "before.ts"]);
    runGit(root, ["commit", "-m", "base"]);
    runGit(root, ["mv", "before.ts", "after.ts"]);
    const options = { base: "HEAD", head: "WORKTREE", discoveryCache: createGitDiscoveryCache() };
    const destinations = await listChangedFiles(root, options);
    expect(destinations.map((file) => path.basename(file))).toEqual(["after.ts"]);
    const history = await listChangedFiles(root, { ...options, includeRenameSources: true });
    expect(history.map((file) => path.basename(file)).sort()).toEqual(["after.ts", "before.ts"]);
  });
  it("resolves the work tree once when repository, root, and exclude lookups share a cache", async () => {
    const root = await temps.create("codegraph-git-root-once-");
    runGit(root, ["init"]);
    const traceFile = path.join(root, "git-trace.log");
    const cache = createGitDiscoveryCache();
    const originalGitTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = traceFile;
    try {
      expect(await isGitRepo(root, cache)).toBe(true);
      expect(await getGitRepositoryRoot(root, cache)).toBe(path.resolve(root).replace(/\\/g, "/"));
      const excludes = await listGitExcludeFiles(root, { discoveryCache: cache });
      expect(Array.isArray(excludes)).toBe(true);
    } finally {
      if (originalGitTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = originalGitTrace;
    }
    const trace = await fsp.readFile(traceFile, "utf8");
    expect(trace.match(/git rev-parse --is-inside-work-tree/g)).toHaveLength(1);
    expect(trace.match(/git rev-parse --show-toplevel/g)?.length ?? trace.match(/--show-toplevel/g)?.length).toBe(1);
    expect(trace.match(/git rev-parse .*--git-path info\/exclude/g)).toEqual([
      "git rev-parse --is-inside-work-tree --show-toplevel --git-path info/exclude",
    ]);
  });

  const buildOptions = { cache: "disk" as const, threads: 1, useNativeWorkers: false };

  async function countGitChildren<T>(run: () => Promise<T>): Promise<{ result: T; launches: number }> {
    const traces = await temps.create("codegraph-git-launch-traces-");
    const previous = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = traces;
    try {
      const result = await run();
      return { result, launches: (await fsp.readdir(traces)).length };
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previous;
    }
  }

  it("serves an MCP edit with the same Git listing that found it", async () => {
    const root = await temps.create("codegraph-mcp-git-refresh-");
    const cacheDir = await temps.create("codegraph-mcp-git-cache-");
    const a = path.join(root, "a.ts");
    await fsp.writeFile(a, "export const a = 1;\n");
    await fsp.writeFile(path.join(root, "main.ts"), 'import { a } from "./a";\nexport const use = a;\n');
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    const session = createAgentSession({
      root,
      buildOptions: { ...buildOptions, cacheDir },
      freshness: { policy: "auto" },
    });
    const handlers = createCodegraphMcpHandlers({ root, session });
    const query = () => handlers.goto({ file: "main.ts", line: 2, column: 20 });
    const first = await countGitChildren(query);
    expect(first.launches).toBe(6);
    expect(first.result).toMatchObject({ status: "ok", definition: { range: { start: { line: 1 } } } });
    await fsp.writeFile(a, "// edited\nexport const a = 2;\n");
    session.markChanged?.();
    const edited = await countGitChildren(query);
    expect(edited.launches).toBe(8);
    expect(edited.result).toMatchObject({
      status: "ok",
      definition: { range: { start: { line: 2 } } },
      freshness: { state: "refreshed", changedFiles: ["a.ts"] },
    });

    await fsp.writeFile(a, "export const a = 3;\n");
    session.markChanged?.();
    const load = session.loadProject;
    session.loadProject = async (options) => {
      session.loadProject = load;
      await fsp.writeFile(path.join(root, "late.ts"), "export const a = 4;\n");
      await fsp.writeFile(path.join(root, "main.ts"), 'import { a } from "./late";\nexport const use = a;\n');
      session.markChanged?.();
      return load(options);
    };
    expect(await query()).toMatchObject({
      status: "ok",
      definition: { file: path.join(root, "late.ts").replace(/\\/g, "/") },
    });
  });

  it("reconciles an unannounced add, edit and delete on the next freshness scan", async () => {
    const root = await temps.create("codegraph-git-unannounced-edit-");
    const cacheDir = await temps.create("codegraph-git-unannounced-cache-");
    const main = path.join(root, "main.ts");
    const removed = path.join(root, "removed.ts");
    const source = 'import { late } from "./late";\nexport const use = late;\n';
    await fsp.writeFile(main, source);
    await fsp.writeFile(removed, "export const removed = 1;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    const session = createAgentSession({
      root,
      buildOptions: { ...buildOptions, cacheDir },
      freshness: { policy: "auto" },
    });
    const handlers = createCodegraphMcpHandlers({ root, session });
    const query = () => handlers.goto({ file: "main.ts", line: 2, column: 20 });
    expect(await query()).toMatchObject({ status: "not_found" });
    await fsp.appendFile(main, "// detected\n");
    session.markChanged?.();
    const load = session.loadProject;
    session.loadProject = async (options) => {
      session.loadProject = load;
      await fsp.writeFile(path.join(root, "late.ts"), "export const late = 1;\n");
      await fsp.appendFile(main, "export const edited = 1;\n");
      await fsp.unlink(removed);
      return load(options);
    };
    const first = await query();
    expect(first.freshness.state).toBe("refreshed");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
    try {
      expect(await query()).toMatchObject({
        status: "ok",
        definition: { file: path.join(root, "late.ts").replace(/\\/g, "/") },
      });
      const { index } = await session.loadProject({ symbolGraph: "skip" });
      expect([...index.byFile.values()].map(({ file }) => path.basename(file)).sort()).toEqual(["late.ts", "main.ts"]);
      expect([...index.byFile.values()].find(({ file }) => path.basename(file) === "main.ts")?.exports).toContainEqual(
        expect.objectContaining({ exportedAs: "edited" }),
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("shares one Git listing between duplicate candidates and their index", async () => {
    const root = await temps.create("codegraph-duplicates-git-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
    await fsp.writeFile(path.join(root, "b.ts"), "export const b = 2;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    await buildProjectIndex(root, buildOptions);
    const run = await countGitChildren(() =>
      captureCli(["duplicates", "--root", root, "--threads", "1", "--json", "--no-progress"]),
    );
    expect(run.result.exitCode ?? 0, run.result.stderr).toBe(0);
    expect(JSON.parse(run.result.stdout)).toMatchObject({ groups: [] });
    expect(run.launches).toBe(5);
  });

  it.each([
    { source: "repository exclude", suffix: "" },
    { source: "repository exclude", suffix: "!*/\n" },
    { source: "configured exclude", suffix: "" },
    { source: "configured exclude", suffix: "!*/\n" },
    { source: "default global exclude", suffix: "" },
    { source: ".gitignore", suffix: "" },
  ])("keeps the filesystem answer when $source ignores the root ($suffix)", async ({ source, suffix }) => {
    const root = await temps.create("codegraph-exclude-worktree-root-");
    const cacheDir = await temps.create("codegraph-exclude-worktree-cache-");
    runGit(root, ["init"]);
    await fsp.writeFile(
      path.join(root, "a.ts"),
      "export function foo(value: number) {\n" +
        "  const normalized = Math.abs(value);\n" +
        "  const bounded = Math.min(Math.max(0, normalized), 100);\n" +
        "  const rounded = Math.floor(bounded * 2 + 1);\n" +
        "  return rounded >= 10 ? rounded : bounded + normalized;\n" +
        "}\n",
    );
    await fsp.writeFile(path.join(root, "b.ts"), 'import { foo } from "./a";\nexport const use = foo(2);\n');
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    let ignore = path.join(root, ".gitignore");
    if (source === "configured exclude") {
      ignore = path.join(cacheDir, "ignore");
      runGit(root, ["config", "core.excludesFile", ignore]);
    } else if (source === "repository exclude") {
      ignore = path.join(root, ".git", "info", "exclude");
    } else if (source === "default global exclude") {
      ignore = path.join(cacheDir, "git", "ignore");
      await fsp.mkdir(path.dirname(ignore));
      vi.stubEnv("XDG_CONFIG_HOME", cacheDir);
      vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(cacheDir, "empty-config"));
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    }
    try {
      await fsp.writeFile(ignore, `*\n${suffix}`);
      await fsp.writeFile(path.join(root, "untracked.ts"), "export const untracked = 1;\n");

      const names = source === ".gitignore" ? [] : ["a.ts", "b.ts", "untracked.ts"];
      expect((await listProjectFiles(root)).map((file) => path.basename(file))).toEqual(names);
      const index = await buildProjectIndex(root, { ...buildOptions, cacheDir });
      expect([...index.byFile.values()].map(({ file }) => path.basename(file)).sort()).toEqual(names);
      const inputs = await collectConfigHashInputFiles(root, createProjectDiscoveryContext(root));
      expect(inputs.error).toBeUndefined();
      if (source !== "default global exclude") expect(inputs.files).toContain(ignore.replace(/\\/g, "/"));
      const duplicates = await captureCli([
        "duplicates",
        "--root",
        root,
        "--threads",
        "1",
        "--json",
        "--no-progress",
        "--include-small",
        "--min-tokens",
        "40",
      ]);
      expect(duplicates.exitCode ?? 0, duplicates.stderr).toBe(0);
      const { units } = JSON.parse(duplicates.stdout) as { units: number };
      if (names.length) expect(units).toBeGreaterThan(0);
      else expect(units).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks the Git state once when orienting an already indexed session", async () => {
    const root = await temps.create("codegraph-orient-git-");
    const cacheDir = await temps.create("codegraph-orient-cache-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    const session = createAgentSession({ root, buildOptions: { ...buildOptions, cacheDir } });
    await session.loadProject({ symbolGraph: "skip" });
    const { result, launches } = await countGitChildren(() => orientCodegraphWithSession(session, { root }));
    expect(launches).toBe(1);
    expect(result.recommendedNext.map((item) => item.command)).toContain(
      "codegraph review --base HEAD --head WORKTREE",
    );
  });

  it.each([false, true])("orients one session as Git appears and disappears (watch: %s)", async (watch) => {
    const root = await temps.create("codegraph-orient-git-state-");
    const cacheDir = await temps.create("codegraph-orient-git-state-cache-");
    await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
    const resources = createCodegraphMcpResources({ root, watch, buildOptions: { ...buildOptions, cacheDir } });
    const recommendsReview = async () =>
      (await resources.handlers.orient({})).recommendedNext.some(
        ({ command }) => command === "codegraph review --base HEAD --head WORKTREE",
      );
    try {
      expect(await recommendsReview()).toBe(false);
      runGit(root, ["init"]);
      expect(await recommendsReview()).toBe(true);
      await fsp.rename(path.join(root, ".git"), path.join(cacheDir, "saved-git"));
      expect(await recommendsReview()).toBe(false);
    } finally {
      await resources.closeWatcher();
      await resources.buildsSettled();
      resources.session.invalidate();
    }
  });

  it.each([
    { kind: "Git", useGit: true, launches: [4, 6, 5, 8, 7] },
    { kind: "plain", useGit: false, launches: [0, 0, 0, 0, 0] },
  ] as const)(
    "pins Git launches for cold, disk, unchanged, edited, and session builds ($kind)",
    async ({ useGit, launches }) => {
      const root = await temps.create("codegraph-git-launch-count-");
      const traces = await temps.create("codegraph-git-launch-traces-");
      const cacheDir = await temps.create("codegraph-git-launch-cache-");
      const file = path.join(root, "b.ts");
      await fsp.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
      await fsp.writeFile(file, "export const b = 2;\n");
      if (useGit) {
        runGit(root, ["init"]);
        runGit(root, ["add", "."]);
        runGit(root, ["commit", "-m", "initial"]);
      }
      const options = { ...buildOptions, cacheDir, logLevel: "silent" as const };
      const previous = process.env.GIT_TRACE2_EVENT;
      const measure = async (name: string, run: () => Promise<unknown>, count: number): Promise<void> => {
        const dir = path.join(traces, name);
        await fsp.mkdir(dir);
        process.env.GIT_TRACE2_EVENT = dir;
        await run();
        expect(await fsp.readdir(dir), name).toHaveLength(count);
      };
      try {
        await measure("cold", () => buildProjectIndex(root, { ...options, cache: "off" }), launches[0]);
        await measure("disk", () => buildProjectIndex(root, options), launches[1]);
        await measure("unchanged", () => buildProjectIndexIncremental(root, options), launches[2]);
        await fsp.appendFile(file, "export const edited = true;\n");
        await measure("edited", () => buildProjectIndexIncremental(root, options), launches[3]);
        const session = createAgentSession({ root, buildOptions: options });
        await measure("session", () => session.loadProject({ symbolGraph: "skip" }), launches[4]);
      } finally {
        if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
        else process.env.GIT_TRACE2_EVENT = previous;
      }
    },
  );

  it("retains Git's exclude file when opening a linked worktree", async () => {
    const root = await temps.create("codegraph-worktree-source-");
    const parent = await temps.create("codegraph-worktree-parent-");
    const worktree = path.join(parent, "linked");
    runGit(root, ["init"]);
    await fsp.writeFile(path.join(root, ".git", "info", "exclude"), "hidden.ts\n");
    await fsp.writeFile(path.join(root, "kept.ts"), "export const kept = 1;\n");
    await fsp.writeFile(path.join(root, "hidden.ts"), "export const hidden = 1;\n");
    runGit(root, ["add", "-f", "kept.ts", "hidden.ts"]);
    runGit(root, ["commit", "-m", "initial"]);
    runGit(root, ["worktree", "add", "--detach", worktree, "HEAD"]);
    expect((await listProjectFiles(worktree)).map((file) => path.basename(file))).toEqual(["kept.ts"]);
  });

  it("asks Git about a broken gitfile and falls back to filesystem discovery", async () => {
    const root = await temps.create("codegraph-broken-gitfile-");
    const traces = await temps.create("codegraph-broken-gitfile-traces-");
    await fsp.writeFile(path.join(root, ".git"), "gitdir: missing-directory\n");
    await fsp.writeFile(path.join(root, ".gitignore"), "hidden.ts\n");
    await fsp.writeFile(path.join(root, "kept.ts"), "export const kept = 1;\n");
    await fsp.writeFile(path.join(root, "hidden.ts"), "export const hidden = 1;\n");
    const oldTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = traces;
    try {
      expect((await listProjectFiles(root)).map((file) => path.basename(file))).toEqual(["kept.ts"]);
    } finally {
      if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = oldTrace;
    }
    const traceFiles = await fsp.readdir(traces);
    const trace = await Promise.all(traceFiles.map((file) => fsp.readFile(path.join(traces, file), "utf8")));
    expect(trace.some((log) => log.includes('"rev-parse","--is-inside-work-tree"'))).toBe(true);
  });

  it("lists tracked and untracked names without unquoting or splitting on whitespace", async () => {
    const root = await temps.create("codegraph-git-path-spellings-");
    const tracked = "caf\u00e9 file.ts";
    // Windows forbids tabs and line breaks in paths; exercise both record shapes where the filesystem allows them.
    const untracked = process.platform === "win32" ? "fresh caf\u00e9.ts" : "160000 \tnew\ncaf\u00e9.ts";
    runGit(root, ["init"]);
    await fsp.writeFile(path.join(root, ".gitignore"), "hidden*.ts\n");
    await fsp.writeFile(path.join(root, tracked), "export const tracked = 1;\n");
    await fsp.writeFile(path.join(root, untracked), "export const untracked = 1;\n");
    await fsp.writeFile(path.join(root, "hidden file.ts"), "export const hidden = 1;\n");
    runGit(root, ["add", "--", tracked]);
    expect((await listProjectFiles(root)).map((file) => path.basename(file))).toEqual([tracked, untracked].sort());
  });

  it("records the checkout and edit that happen after incremental discovery", async () => {
    const root = await temps.create("codegraph-git-late-change-");
    const first = path.join(root, "first.ts");
    const second = path.join(root, "second.ts");
    const initial = "export const initial = 1;\n";
    const alternate = "export const alternate = 1;\n";
    runGit(root, ["init"]);
    await fsp.writeFile(first, "export const first = 1;\n");
    await fsp.writeFile(path.join(root, "gone.ts"), "export const gone = 1;\n");
    await fsp.writeFile(path.join(root, "before.ts"), "export const renamed = 1;\n");
    await fsp.writeFile(second, initial);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    runGit(root, ["switch", "-c", "alternate"]);
    await fsp.writeFile(second, alternate);
    runGit(root, ["commit", "-am", "alternate"]);
    const added = path.join(root, "added.ts");
    await fsp.writeFile(added, "export const added = 1;\n");
    runGit(root, ["add", "added.ts"]);
    runGit(root, ["commit", "-m", "add a source"]);
    runGit(root, ["rm", "gone.ts"]);
    runGit(root, ["mv", "before.ts", "after.ts"]);
    runGit(root, ["commit", "-m", "remove and rename sources"]);
    runGit(root, ["switch", "-"]);
    const initialHead = runGit(root, ["rev-parse", "HEAD"]);
    const options = { ...buildOptions, cacheDir: await temps.create("codegraph-git-late-cache-") };
    await buildProjectIndex(root, options);
    await fsp.appendFile(first, "export const edited = 1;\n");
    let changedDuringBuild = false;
    const update = await buildProjectIndexIncremental(root, {
      ...options,
      onProgress: (event) => {
        if (changedDuringBuild || event.activity !== "Writing index manifest") return;
        runGit(root, ["switch", "alternate"]);
        writeFileSync(second, initial);
        changedDuringBuild = true;
      },
    });
    if (!update.cacheRootDir) throw new Error("expected a disk manifest");
    const stored = JSON.parse(await fsp.readFile(path.join(update.cacheRootDir, "manifest.json"), "utf8")) as {
      lastCommit: string;
      gitDirtyFiles: string[];
    };
    expect(stored.lastCommit).toBe(initialHead);
    expect(stored.gitDirtyFiles).toEqual(["added.ts", "after.ts", "before.ts", "first.ts", "gone.ts"]);
    const reopened = await buildProjectIndexIncremental(root, options);
    const cold = await buildProjectIndex(root, { cache: "off" });
    const files = (index: typeof cold) => [...index.byFile.values()].map(({ file }) => path.basename(file)).sort();
    expect(files(cold)).toEqual(["added.ts", "after.ts", "first.ts", "second.ts"]);
    expect(files(reopened)).toEqual(files(cold));
  });

  it.each(["amend and prune", "first commit", "linked worktree"])(
    "recovers a late %s after a cold build",
    async (change) => {
      const repo = await temps.create("codegraph-git-history-");
      runGit(repo, ["init"]);
      await fsp.writeFile(path.join(repo, "main.ts"), "export const main = 1;\n");
      runGit(repo, ["add", "."]);
      if (change !== "first commit") runGit(repo, ["commit", "-m", "initial"]);
      let root = repo;
      if (change === "linked worktree") {
        root = path.join(await temps.create("codegraph-git-history-linked-"), "linked");
        runGit(repo, ["worktree", "add", "--detach", root, "HEAD"]);
      }
      const initialHead = change === "first commit" ? undefined : runGit(root, ["rev-parse", "HEAD"]);
      const options = {
        ...buildOptions,
        logLevel: "silent" as const,
        cacheDir: await temps.create("codegraph-history-cache-"),
      };
      let lateHead: string | undefined;
      const build = await buildProjectIndex(root, {
        ...options,
        onProgress: (event) => {
          if (lateHead || event.activity !== "Writing index manifest") return;
          writeFileSync(path.join(root, "added.ts"), "export const added = 1;\n");
          runGit(root, ["add", "added.ts"]);
          if (change === "amend and prune") {
            runGit(root, ["commit", "--amend", "--no-edit"]);
            runGit(root, ["reflog", "expire", "--expire=now", "--all"]);
            runGit(root, ["prune", "--expire=now"]);
          } else {
            runGit(root, ["commit", "-m", "late source"]);
          }
          lateHead = runGit(root, ["rev-parse", "HEAD"]);
        },
      });
      expect(lateHead).toBeTruthy();
      if (change === "amend and prune") expect(() => runGit(root, ["cat-file", "-e", initialHead!])).toThrow();
      const files = (index: typeof build) => [...index.byFile.values()].map(({ file }) => path.basename(file)).sort();
      expect(files(build)).toEqual(["main.ts"]);
      const cold = await buildProjectIndex(root, { cache: "off" });
      expect(files(cold)).toEqual(["added.ts", "main.ts"]);
      expect(files(await buildProjectIndexIncremental(root, options))).toEqual(files(cold));
    },
  );

  it.each([
    { cache: "disk", change: ["switch", "--detach", "alternate"] },
    { cache: "disk", change: ["merge", "--ff-only", "alternate"] },
    { cache: "memory", change: ["switch", "--detach", "alternate"] },
    { cache: "memory", change: ["merge", "--ff-only", "alternate"] },
  ] as const)("recovers $change between freshness and load with $cache cache", async ({ cache, change }) => {
    const root = await temps.create("codegraph-git-late-branch-");
    const main = path.join(root, "main.ts");
    runGit(root, ["init"]);
    await fsp.writeFile(main, 'import { added } from "./added";\nexport const use = added;\n');
    await fsp.writeFile(path.join(root, "gone.ts"), "export const gone = 1;\n");
    await fsp.writeFile(path.join(root, "before.ts"), "export const renamed = 1;\n");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    runGit(root, ["switch", "-c", "alternate"]);
    runGit(root, ["rm", "gone.ts"]);
    runGit(root, ["mv", "before.ts", "after.ts"]);
    await fsp.writeFile(path.join(root, "added.ts"), "export const added = 1;\n");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "change source membership"]);
    runGit(root, ["switch", "-"]);
    const cacheDir = await temps.create("codegraph-git-late-branch-cache-");
    const options = { ...buildOptions, cache, cacheDir };
    const session = createAgentSession({ root, buildOptions: options, freshness: { policy: "auto" } });
    const handlers = createCodegraphMcpHandlers({ root, session });
    const query = () => handlers.goto({ file: "main.ts", line: 2, column: 20 });
    expect(await query()).toMatchObject({ status: "not_found" });
    await fsp.appendFile(main, "export const edited = 1;\n");
    session.markChanged?.();
    const load = session.loadProject;
    session.loadProject = async (loadOptions) => {
      session.loadProject = load;
      runGit(root, [...change]);
      return load(loadOptions);
    };
    expect(await query()).toMatchObject({ status: "not_found", freshness: { state: "refreshed" } });
    const cold = await buildProjectIndex(root, { cache: "off" });
    const files = (index: typeof cold) => [...index.byFile.values()].map(({ file }) => path.basename(file)).sort();
    expect(files(cold)).toEqual(["added.ts", "after.ts", "main.ts"]);
    if (cache === "disk") {
      expect(files(await buildProjectIndexIncremental(root, options))).toEqual(files(cold));
    }
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
    try {
      expect(await query()).toMatchObject({ status: "ok", freshness: { state: "refreshed" } });
      expect(files((await session.loadProject({ symbolGraph: "skip" })).index)).toEqual(files(cold));
    } finally {
      clock.mockRestore();
    }
  });

  function cacheAnchor(cacheRootDir: string | undefined): string {
    const normalized = (cacheRootDir ?? "").replace(/\\/g, "/");
    const marker = "/.codegraph/";
    const at = normalized.toLowerCase().indexOf(marker);
    return at >= 0 ? normalized.slice(0, at) : normalized;
  }

  function anchorsAt(cacheRootDir: string | undefined, directory: string): boolean {
    const actual = cacheAnchor(cacheRootDir);
    const expected = path.resolve(directory).replace(/\\/g, "/");
    if (process.platform === "win32") return actual.toLowerCase() === expected.toLowerCase();
    return actual === expected;
  }

  async function withoutCacheDirEnv<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.CODEGRAPH_CACHE_DIR;
    delete process.env.CODEGRAPH_CACHE_DIR;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.CODEGRAPH_CACHE_DIR;
      else process.env.CODEGRAPH_CACHE_DIR = previous;
    }
  }

  async function writeChild(parent: string): Promise<string> {
    const child = path.join(parent, "sub");
    await fsp.mkdir(child, { recursive: true });
    await fsp.writeFile(path.join(child, "a.ts"), "export const a = 1;\n");
    return child;
  }

  /**
   * Replaces Git by one whose processes each wait until `together` of them have started, and note it when they gave up:
   * processes that wait for one another's answers never reach that count.
   */
  async function useGitThatStartsTogether(together: number): Promise<() => Promise<string[]>> {
    const directory = await temps.create("codegraph-git-together-");
    const log = path.join(directory, "git.log");
    const script = path.join(directory, "waiting-git.mjs");
    const lines = [
      'import { spawnSync } from "node:child_process";',
      'import fs from "node:fs";',
      `const log = ${JSON.stringify(log)};`,
      'fs.appendFileSync(log, "started\\n");',
      'const started = () => fs.readFileSync(log, "utf8").split("\\n").filter((line) => line === "started").length;',
      "const deadline = Date.now() + 10_000;",
      "const pause = new Int32Array(new SharedArrayBuffer(4));",
      `while (started() < ${together} && Date.now() < deadline) Atomics.wait(pause, 0, 0, 20);`,
      `if (started() < ${together}) fs.appendFileSync(log, "gave up: " + process.argv.slice(2).join(" ") + "\\n");`,
      'const result = spawnSync("git", process.argv.slice(2), { stdio: "inherit", windowsHide: true });',
      "process.exit(result.status ?? 1);",
    ];
    await fsp.writeFile(script, lines.join("\n"));
    setGitExecutableForTests(process.execPath, [script]);
    return async () => (await fsp.readFile(log, "utf8")).split("\n").filter(Boolean);
  }

  it("starts repository, exclude and root ignore probes together", async () => {
    const root = await temps.create("codegraph-git-overlap-");
    await fsp.writeFile(path.join(root, "main.ts"), "export const main = 1;\n");
    runGit(root, ["init"]);
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-m", "base"]);
    await buildProjectIndexIncremental(root, buildOptions);

    const readLog = await useGitThatStartsTogether(3);
    try {
      await buildProjectIndexIncremental(root, buildOptions);
    } finally {
      setGitExecutableForTests(null);
    }

    expect(await readLog()).toEqual(Array.from({ length: 5 }, () => "started"));
  });

  it("sees a .git directory added or removed between builds", async () => {
    const parent = await temps.create("codegraph-anchor-git-");
    const child = await writeChild(parent);
    await withoutCacheDirEnv(async () => {
      const before = await buildProjectIndex(child, buildOptions);
      expect(anchorsAt(before.cacheRootDir, child)).toBe(true);
      runGit(parent, ["init"]);
      const withGit = await buildProjectIndex(child, buildOptions);
      expect(anchorsAt(withGit.cacheRootDir, parent)).toBe(true);
      await fsp.rm(path.join(parent, ".git"), { recursive: true, force: true });
      const removed = await buildProjectIndex(child, buildOptions);
      expect(anchorsAt(removed.cacheRootDir, child)).toBe(true);
    });
  });

  it("sees a .git directory created before a rebuild scheduled during the build", async () => {
    const parent = await temps.create("codegraph-anchor-callback-");
    const child = await writeChild(parent);
    await withoutCacheDirEnv(async () => {
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inner: Promise<string | undefined> | undefined;
      const first = await buildProjectIndex(child, {
        ...buildOptions,
        onProgress: () => {
          if (inner) return;
          inner = new Promise((resolve, reject) => {
            setImmediate(() => {
              void gate
                .then(async () => {
                  runGit(parent, ["init"]);
                  const again = await buildProjectIndex(child, buildOptions);
                  resolve(again.cacheRootDir);
                })
                .catch(reject);
            });
          });
        },
      });
      expect(anchorsAt(first.cacheRootDir, child)).toBe(true);
      if (!inner) throw new Error("expected a progress callback");
      release();
      expect(anchorsAt(await inner, parent)).toBe(true);
    });
  });

  it("keeps two concurrent builds on their own anchors", async () => {
    const parentA = await temps.create("codegraph-anchor-a-");
    const parentB = await temps.create("codegraph-anchor-b-");
    const childA = await writeChild(parentA);
    const childB = await writeChild(parentB);
    runGit(parentA, ["init"]);
    await withoutCacheDirEnv(async () => {
      const [indexA, indexB] = await Promise.all([
        buildProjectIndex(childA, buildOptions),
        buildProjectIndex(childB, buildOptions),
      ]);
      expect(anchorsAt(indexA.cacheRootDir, parentA)).toBe(true);
      expect(anchorsAt(indexB.cacheRootDir, childB)).toBe(true);
    });
  });
});
