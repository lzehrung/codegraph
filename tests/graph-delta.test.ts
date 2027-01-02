import { afterEach, describe, it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";
import fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { createAgentSession } from "../src/agent/session.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildGraphDelta,
} from "../src/index.js";
import * as edgeCollector from "../src/graph-edge-collector.js";
import { clearMemoryCache, closeDiskCacheDatabase, type IndexManifest } from "../src/indexer/build-cache.js";
import { loadCurrentProjectIndex } from "../src/indexer/load-current-index.js";
import * as buildWorkers from "../src/indexer/build-workers.js";
import { edgeKey, toRelativeEdge } from "../src/indexer/shared.js";
import { normalizePath } from "../src/util/paths.js";
import type {
  BuildOptions,
  BuildReport,
  GraphDeltaReport,
  IncrementalBuildOptions,
  ProjectIndex,
} from "../src/indexer/types.js";
import type { Edge } from "../src/types.js";
import { createRootAliasRegistry } from "./helpers/aliased-roots.js";
import { captureCli } from "./helpers/cli.js";
import { runGit } from "./helpers/git.js";
import { byEngine, cacheFolder, useTypeScriptEngine } from "./helpers/engine.js";
import {
  createTempProjectRoot,
  createTempRootRegistry,
  mkTmpDir,
  tryCreateDirectorySymlink,
} from "./helpers/filesystem.js";
import { MAPPED_EDITS, MAPPED_EXTENSIONS, writeMappedFile } from "./helpers/mapped-file-edits.js";
import {
  coldSnapshot,
  definitionLocation,
  moveFile,
  probeAnswers,
  referenceSummary,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbedAnswers,
  type ProbeSites,
  type WarmBuild,
} from "./helpers/warm-builds.js";

function hasFileEdge(
  edges: Array<{ from: string; to: { type: string; path?: string }; raw: string }>,
  from: string,
  toPath: string,
  raw: string,
): boolean {
  return edges.some(
    (edge) => edge.from === from && edge.to.type === "file" && edge.to.path === toPath && edge.raw === raw,
  );
}

function manifestPathFor(root: string): string {
  return path.join(cacheFolder(root), "manifest.json");
}

/** A Windows sharing mode that denies all reads, or allows reads but denies replacement. */
async function withWindowsFileLock<T>(file: string, sharing: "None" | "Read", run: () => Promise<T>): Promise<T> {
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; " +
        `$lock = [IO.File]::Open($env:CODEGRAPH_TEST_LOCK_PATH, 'Open', 'Read', '${sharing}'); ` +
        "[Console]::WriteLine('locked'); Start-Sleep -Seconds 30",
    ],
    {
      env: { ...process.env, CODEGRAPH_TEST_LOCK_PATH: file },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30_000,
    },
  );
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let stderr = "";
  child.stdout.once("data", () => ready.resolve());
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  child.once("error", ready.reject);
  child.once("close", (code) => {
    ready.reject(new Error(`File lock process exited ${code}: ${stderr}`));
    closed.resolve();
  });
  try {
    await ready.promise;
    return await run();
  } finally {
    child.kill();
    await closed.promise;
  }
}

async function withFileAccessDenied<T>(file: string, access: "read" | "replace", run: () => Promise<T>): Promise<T> {
  if (process.platform === "win32") {
    return await withWindowsFileLock(file, access === "read" ? "None" : "Read", run);
  }
  // Replacing a file atomically needs a writable parent directory, even if the file itself is read-only.
  const target = access === "read" ? file : path.dirname(file);
  const { mode } = await fsp.stat(target);
  await fsp.chmod(target, access === "read" ? 0o000 : 0o555);
  try {
    return await run();
  } finally {
    await fsp.chmod(target, mode & 0o7777);
  }
}

describe("Graph delta export", () => {
  it("reports added and removed edges for changed files", async () => {
    const root = await mkTmpDir("dg-graph-delta-");
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.ts");
    const cPath = path.join(root, "c.ts");

    await fsp.writeFile(aPath, `import './b';\n`, "utf8");
    await fsp.writeFile(bPath, `export const b = 1;\n`, "utf8");

    await buildProjectIndex(root, { cache: "disk", threads: 2 });

    await fsp.writeFile(aPath, `import './c';\n`, "utf8");
    await fsp.writeFile(cPath, `export const c = 2;\n`, "utf8");

    const delta = await buildGraphDelta(root, {
      cache: "disk",
      threads: 2,
      files: [aPath],
    });

    expect(delta.changedFiles).toContain("a.ts");
    expect(hasFileEdge(delta.added, "a.ts", "c.ts", "./c")).toBe(true);
    expect(hasFileEdge(delta.removed, "a.ts", "b.ts", "./b")).toBe(true);
  });

  it.each(["restored", "untracked"] as const)(
    "reports edges from a %s source file discovered during reconciliation",
    async (kind) => {
      const root = await mkTmpDir("dg-graph-delta-reconciled-");
      const options = { cache: "disk" as const, threads: 1, logLevel: "silent" as const };
      const source = path.join(root, "a.ts");
      try {
        runGit(root, ["init"]);
        runGit(root, ["config", "user.email", "tests@example.com"]);
        runGit(root, ["config", "user.name", "Tests"]);
        await fsp.writeFile(path.join(root, "dep.ts"), "export const dep = 1;\n");
        await fsp.mkdir(path.join(root, "other"));
        await fsp.writeFile(path.join(root, "other", "dep.ts"), "export const dep = 99;\n");
        if (kind === "restored") await fsp.writeFile(source, 'import "./dep";\n');
        runGit(root, ["add", "."]);
        runGit(root, ["commit", "-qm", "base"]);
        await buildProjectIndex(root, options);
        if (kind === "restored") {
          await fsp.unlink(source);
          await buildGraphDelta(root, options);
          runGit(root, ["checkout", "--", "a.ts"]);
        } else {
          await fsp.writeFile(source, 'import "./dep";\n');
        }
        const delta = await buildGraphDelta(root, options);
        expect(delta.changedFiles).toEqual(["a.ts"]);
        expect(delta.added).toEqual([{ from: "a.ts", to: { type: "file", path: "dep.ts" }, raw: "./dep" }]);
        expect(delta.removed).toEqual([]);
        expect((await buildGraphDelta(root, options)).changedFiles).toEqual([]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("reports removed edges for deleted manifest files when the manifest commit is stale", async () => {
    const root = await mkTmpDir("dg-graph-delta-stale-commit-deleted-");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "test@example.com"]);
    runGit(root, ["config", "user.name", "Test User"]);

    const removedPath = path.join(root, "removed.ts");
    const dependencyPath = path.join(root, "dep.ts");
    await fsp.writeFile(removedPath, "import './dep';\nexport const removed = true;\n", "utf8");
    await fsp.writeFile(dependencyPath, "export const dep = true;\n", "utf8");
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);

    await buildProjectIndex(root, { cache: "disk", logLevel: "silent", threads: 2 });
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
    await fsp.rm(removedPath);

    const delta = await buildGraphDelta(root, { cache: "disk", logLevel: "silent", threads: 2 });

    expect(delta.changedFiles).toContain("removed.ts");
    expect(hasFileEdge(delta.removed, "removed.ts", "dep.ts", "./dep")).toBe(true);
  });

  describe.each([false, true])("rename discovery parity (committed: %s)", (committed) => {
    it.each([
      { name: "default-ignored destination", destination: "dist/renamed.ts", discovery: undefined, included: false },
      {
        name: "configured-ignored destination",
        destination: "ignored/renamed.ts",
        discovery: { ignoreGlobs: ["ignored/**"] },
        included: false,
      },
      { name: "discovered destination", destination: "src/renamed.ts", discovery: undefined, included: true },
    ])("reports the source removal for a $name", async ({ destination, discovery, included }) => {
      const root = await mkTmpDir("dg-graph-delta-rename-discovery-");
      try {
        runGit(root, ["init"]);
        runGit(root, ["config", "user.email", "test@example.com"]);
        runGit(root, ["config", "user.name", "Test User"]);
        await fsp.writeFile(path.join(root, "a.ts"), 'import "external-package";\n');
        runGit(root, ["add", "."]);
        runGit(root, ["commit", "-m", "base"]);
        const options: BuildOptions = {
          cache: "disk",
          threads: 1,
          logLevel: "silent",
          ...(discovery ? { discovery } : {}),
        };
        const before = await buildProjectIndex(root, options);
        expect(before.byFile.size).toBe(1);
        expect(before.graph.edges).toHaveLength(1);
        await fsp.mkdir(path.dirname(path.join(root, destination)), { recursive: true });
        runGit(root, ["mv", "a.ts", destination]);
        if (committed) runGit(root, ["commit", "-m", "rename"]);
        const delta = await buildGraphDelta(root, {
          ...options,
          ...(!committed ? { gitBase: "HEAD", gitHead: "WORKTREE" } : {}),
        });
        const removed = { from: "a.ts", to: { type: "external", name: "external-package" }, raw: "external-package" };
        expect(delta.changedFiles).toEqual(["a.ts", ...(included ? [destination] : [])].sort());
        expect(delta.removed).toEqual([removed]);
        expect(delta.added).toEqual(included ? [{ ...removed, from: destination }] : []);
        const manifest = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as IndexManifest;
        expect(Object.keys(manifest.files)).toEqual(included ? [destination] : []);
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        expect(Array.from(cold.byFile.keys(), (file) => path.relative(root, file).replace(/\\/g, "/"))).toEqual(
          included ? [destination] : [],
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  it("reports exact edge changes when unchanged custom files gain or change mappings", async () => {
    const root = await mkTmpDir("dg-graph-delta-language-extensions-");
    const removedSourcePath = path.join(root, "removed.tpl");
    const addedSourcePath = path.join(root, "added.view");
    await fsp.writeFile(removedSourcePath, `import './removed-dependency';\n`, "utf8");
    await fsp.writeFile(addedSourcePath, `import './added-dependency';\n`, "utf8");
    await fsp.writeFile(path.join(root, "removed-dependency.ts"), "export const removed = 1;\n", "utf8");
    await fsp.writeFile(path.join(root, "added-dependency.ts"), "export const added = 1;\n", "utf8");

    await buildProjectIndex(root, {
      cache: "disk",
      languageExtensions: { ".tpl": "ts" },
      logLevel: "silent",
      threads: 1,
    });

    const delta = await buildGraphDelta(root, {
      cache: "disk",
      languageExtensions: { ".tpl": "html", ".view": "ts" },
      logLevel: "silent",
      threads: 1,
    });

    expect(delta.changedFiles).toEqual(["added.view", "removed.tpl"]);
    expect(delta.added).toEqual([
      {
        from: "added.view",
        to: { type: "file", path: "added-dependency.ts" },
        raw: "./added-dependency",
      },
    ]);
    expect(delta.removed).toEqual([
      {
        from: "removed.tpl",
        to: { type: "file", path: "removed-dependency.ts" },
        raw: "./removed-dependency",
      },
    ]);
  });

  it("rejects changed files outside the project root", async () => {
    const root = await createTempProjectRoot("dg-graph-delta-root-", [
      { path: "a.ts", contents: "export const a = 1;\n" },
    ]);
    await buildProjectIndex(root, { cache: "disk", threads: 2 });

    await expect(
      buildGraphDelta(root, {
        cache: "disk",
        threads: 2,
        files: [path.resolve("README.md")],
      }),
    ).rejects.toThrow(/outside project root/);
  });
});

describe("Graph delta consumer oracle", () => {
  const roots = createTempRootRegistry();
  const aliases = createRootAliasRegistry();
  const diskCaches: Array<{ root: string; options: BuildOptions }> = [];
  afterEach(async () => {
    for (const { root, options } of diskCaches.splice(0)) closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    // Remove an alias before the directory it names goes, so nothing removes that directory through the alias.
    await aliases.release();
    await roots.cleanup();
  });

  const SETTINGS = { cache: "disk", threads: 1, logLevel: "silent" } as const satisfies BuildOptions;
  /** What a delta that cannot be applied reports besides the files it names. */
  const RELOAD = { added: [], removed: [], requiresFullGraph: true } as const;
  const MODULES = {
    "dynamic/shapes.cppm": "export module shapes;\nexport int area() { return 1; }\n",
    "main.cpp": "import shapes;\nint probe() { return area() + area(); }\n",
    "other.cppm": "export module other;\nexport int area() { return 2; }\n",
    "neighbor.cpp": "import other;\nint neighbor() { return area(); }\n",
  };
  const NEIGHBOR_EDGE: Edge = { from: "neighbor.cpp", to: { type: "file", path: "other.cppm" }, raw: "other" };
  const FILE_EDGE: Edge = { from: "main.cpp", to: { type: "file", path: "dynamic/shapes.cppm" }, raw: "shapes" };
  const EXTERNAL_EDGE: Edge = { from: "main.cpp", to: { type: "external", name: "shapes" }, raw: "shapes" };

  /** A project whose files Git tracks or lists as untracked, or that has no repository. */
  async function createProject(
    files: Readonly<Record<string, string>>,
    discovery: "tracked" | "untracked" | "no git",
  ): Promise<string> {
    const root = await roots.create("dg-graph-delta-files-");
    if (discovery === "no git") {
      await writeFiles(root, files);
      return root;
    }
    runGit(root, ["init", "-q"]);
    if (discovery === "tracked") await writeFiles(root, files);
    else await writeFiles(root, { "README.md": "seed\n" });
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "seed"]);
    if (discovery === "untracked") await writeFiles(root, files);
    return root;
  }

  const sorted = (edges: readonly Edge[]): Edge[] =>
    [...edges].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  function edgesOf(root: string, index: ProjectIndex): Edge[] {
    return sorted(index.graph.edges.map((edge) => toRelativeEdge(root, edge)));
  }

  async function coldEdges(root: string, settings: BuildOptions = SETTINGS): Promise<Edge[]> {
    return edgesOf(root, await buildProjectIndex(root, { ...settings, cache: "off" }));
  }

  /**
   * What every consumer answers about `sites` once a later process loads the project from the disk cache: an agent
   * session over the cache and no memory cache. The answers equal a cold build's.
   */
  async function reopenedAnswers(root: string, settings: BuildOptions, sites: ProbeSites): Promise<ProbedAnswers> {
    clearMemoryCache();
    const session = createAgentSession({ root, buildOptions: settings, freshness: { policy: "manual" } });
    const answers = await probeAnswers(root, await session.loadProject(), sites);
    expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root, settings), sites));
    return answers;
  }

  /** The graph that a caller holds once it applies `delta` to the graph it held. */
  function applyDelta(held: readonly Edge[], delta: GraphDeltaReport): Edge[] {
    const edges = new Map(held.map((edge) => [edgeKey(edge), edge]));
    expect(edges.size).toBe(held.length);
    const removed = new Set<string>();
    for (const edge of delta.removed) {
      const key = edgeKey(edge);
      expect(edges.delete(key), `removed absent edge ${JSON.stringify(edge)}`).toBe(true);
      removed.add(key);
    }
    for (const edge of delta.added) {
      const key = edgeKey(edge);
      expect(edges.has(key) || removed.has(key), `added existing edge ${JSON.stringify(edge)}`).toBe(false);
      edges.set(key, edge);
    }
    return sorted([...edges.values()]);
  }

  /** The project-relative paths of the files an index holds. */
  function filesOf(root: string, index: ProjectIndex): string[] {
    return [...index.byFile.values()].map((module) => normalizePath(path.relative(root, module.file))).sort();
  }

  function sourceExports(root: string, index: ProjectIndex) {
    return [...index.byFile.values()]
      .map((module) => [normalizePath(path.relative(root, module.file)), module.exports] as const)
      .sort(([left], [right]) => left.localeCompare(right));
  }

  /**
   * A caller that holds the graph of a project and takes the delta of each change to it. Every build uses `settings`;
   * the first one also indexes the files `named` beyond what discovery lists.
   */
  async function follow(
    root: string,
    settings: BuildOptions = SETTINGS,
    named: Pick<IncrementalBuildOptions, "additionalFiles"> = {},
  ) {
    clearMemoryCache();
    const seed = await buildProjectIndexIncremental(root, { ...settings, ...named });
    const initial = await buildProjectIndexIncremental(root, { ...settings, ...named, cache: "off" });
    let held = edgesOf(root, initial);
    expect(edgesOf(root, seed)).toEqual(held);
    expect(sourceExports(root, seed)).toEqual(sourceExports(root, initial));
    return {
      held: (): Edge[] => held,
      /**
       * Changes the project and takes a delta, the way an update after a restart does. The caller applies a delta, or loads
       * the graph again when the delta says it cannot be applied, and must then hold what a cold build holds.
       */
      async step(change: () => Promise<void>, options: IncrementalBuildOptions = {}): Promise<GraphDeltaReport> {
        await change();
        clearMemoryCache();
        const request = { ...settings, ...options };
        const delta = await buildGraphDelta(root, request);
        const cold = await buildProjectIndexIncremental(root, { ...request, cache: "off" });
        const expected = edgesOf(root, cold);
        if (request.cache === "disk" || delta.requiresFullGraph) {
          clearMemoryCache();
          const reloaded = await buildProjectIndexIncremental(root, { ...request, cache: "disk" });
          expect(sourceExports(root, reloaded)).toEqual(sourceExports(root, cold));
          expect(edgesOf(root, reloaded)).toEqual(expected);
          if (delta.requiresFullGraph) expect(delta).toMatchObject(RELOAD);
        }
        if (!delta.requiresFullGraph) expect(applyDelta(held, delta)).toEqual(expected);
        if (request.cache === "disk") held = expected;
        return delta;
      },
    };
  }

  async function expectSessionMembership(
    root: string,
    settings: BuildOptions,
    sites: ProbeSites,
    policy: "manual" | "check" = "manual",
    session = createAgentSession({ root, buildOptions: settings, freshness: { policy } }),
  ): Promise<ProbedAnswers> {
    clearMemoryCache();
    const actual = await session.loadProject();
    const cold = await createAgentSession({
      root,
      buildOptions: { ...settings, cache: "off" },
      freshness: { policy: "manual" },
    }).loadProject();
    const relative = (files: readonly string[]) => files.map((file) => normalizePath(path.relative(root, file))).sort();
    expect(relative(actual.files)).toEqual(relative(cold.files));
    expect(relative([...actual.fileLookup!.values()])).toEqual(relative(cold.files));
    expect(edgesOf(root, actual.index)).toEqual(edgesOf(root, cold.index));
    expect(sourceExports(root, actual.index)).toEqual(sourceExports(root, cold.index));
    const answers = await probeAnswers(root, actual, sites);
    expect(answers).toEqual(await probeAnswers(root, cold, sites));
    return answers;
  }

  const moduleSites: ProbeSites = {
    uses: [
      { file: "main.cpp", line: 2, token: "area" },
      { file: "neighbor.cpp", line: 2, token: "area" },
    ],
    declarations: ["dynamic/shapes.cppm", "other.cppm"].map((file) => ({ file, line: 2, token: "area" })),
    rename: false,
  };

  it("follows resolver visibility with a retained transient module", async () => {
    useTypeScriptEngine("what a C or C++ function uses");
    const target = "dynamic/shapes.cppm";
    const ignore = "dynamic/.gitignore";
    const root = await createProject({ ...MODULES, [ignore]: "*\n" }, "untracked");
    const named = { additionalFiles: [path.join(root, target)] };
    const caller = await follow(root, SETTINGS, named);
    const sessionSettings = { ...SETTINGS, cacheDir: await roots.create("dg-membership-session-cache-") };
    expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));

    for (const [change, visible] of [
      [() => fsp.unlink(path.join(root, ignore)), true],
      [() => writeFiles(root, { [ignore]: "*\n" }), false],
      [() => writeFiles(root, { [ignore]: "*\n!shapes.cppm\n" }), true],
    ] as const) {
      await caller.step(change, named);
      expect(caller.held()).toEqual(sorted([visible ? FILE_EDGE : EXTERNAL_EDGE, NEIGHBOR_EDGE]));
      const answers = await expectSessionMembership(root, sessionSettings, moduleSites);
      expect(answers.gotos).toEqual([visible ? "dynamic/shapes.cppm:2:12" : "not_found", "other.cppm:2:12"]);
    }
  });

  it.each(["disk", "memory"] as const)("resolves a revealed caller-only module in a full %s build", async (cache) => {
    useTypeScriptEngine("what a C or C++ function uses");
    const ignore = "dynamic/.gitignore";
    const root = await createProject({ ...MODULES, [ignore]: "*\n" }, "untracked");
    const settings = { ...SETTINGS, cache };
    const named = { additionalFiles: [path.join(root, "dynamic/shapes.cppm")] };
    const seed = await buildProjectIndexIncremental(root, { ...settings, ...named });
    expect(edgesOf(root, seed)).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
    await fsp.unlink(path.join(root, ignore));
    if (cache === "disk") clearMemoryCache();
    const warm =
      cache === "disk"
        ? await buildProjectIndex(root, settings)
        : await buildProjectIndexIncremental(root, { ...settings, ...named });
    const cold = await buildProjectIndex(root, { ...settings, cache: "off" });
    expect(edgesOf(root, warm)).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
    expect(edgesOf(root, warm)).toEqual(edgesOf(root, cold));
    expect(sourceExports(root, warm)).toEqual(sourceExports(root, cold));
    expect(await probeAnswers(root, await snapshotOf(root, warm), moduleSites)).toEqual(
      await probeAnswers(root, await snapshotOf(root, cold), moduleSites),
    );
  });

  it.each(
    [".gitignore", ".git/info/exclude"].flatMap((ignore) =>
      ["reveal-retained", "reveal-dropped", "hide-retained"].map((change) => ({ ignore, change })),
    ),
  )("rebuilds transient bindings after $ignore changes ($change)", async ({ ignore, change }) => {
    useTypeScriptEngine("what a C or C++ function uses", / changes \((?:'reveal-dropped'|'reveal-retained')\)/u);
    useTypeScriptEngine("a name of an outside module", / changes \('hide-retained'\)/u);
    const target = "dynamic/shapes.cppm";
    const root = await createProject(MODULES, "tracked");
    const named = { additionalFiles: [path.join(root, target)] };
    const hide = change === "hide-retained";
    const rule = `/${target}\n`;
    if (!hide) await writeFiles(root, { [ignore]: rule });
    const seed = await buildProjectIndexIncremental(root, { ...SETTINGS, ...named });
    expect(edgesOf(root, seed)).toEqual(sorted([hide ? FILE_EDGE : EXTERNAL_EDGE, NEIGHBOR_EDGE]));

    await writeFiles(root, { [ignore]: hide ? rule : "" });
    const options = change === "reveal-dropped" ? SETTINGS : { ...SETTINGS, ...named };
    const cold = await buildProjectIndexIncremental(root, { ...options, cache: "off" });
    const expected = await probeAnswers(root, await snapshotOf(root, cold), moduleSites);
    expect(expected.gotos).toEqual([hide ? "not_found" : "dynamic/shapes.cppm:2:12", "other.cppm:2:12"]);
    const coverage = hide ? { coverage: "partial", unaccountedOccurrence: "main.cpp:2:22" } : { coverage: "complete" };
    expect(expected.references).toEqual([
      {
        ...coverage,
        sites: hide ? ["dynamic/shapes.cppm:2:12"] : ["dynamic/shapes.cppm:2:12", "main.cpp:2:22", "main.cpp:2:31"],
      },
      { ...coverage, sites: ["neighbor.cpp:2:25", "other.cppm:2:12"] },
    ]);

    for (const reopen of [false, true]) {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const warm = await buildProjectIndexIncremental(root, { ...options, report });
      if (!reopen) expect(report.manifest?.reason).toBe("configChanged");
      expect(edgesOf(root, warm)).toEqual(sorted([hide ? EXTERNAL_EDGE : FILE_EDGE, NEIGHBOR_EDGE]));
      expect(await probeAnswers(root, await snapshotOf(root, warm), moduleSites)).toEqual(expected);
    }
    if (change === "reveal-dropped") {
      expect(await expectSessionMembership(root, SETTINGS, moduleSites)).toEqual(expected);
    }
  });

  it.each([
    { discovery: "tracked", policy: "manual", cacheStrict: false, listBeforeEdit: false },
    { discovery: "tracked", policy: "check", cacheStrict: false, listBeforeEdit: true },
    { discovery: "untracked", policy: "check", cacheStrict: true, listBeforeEdit: false },
    { discovery: "untracked", policy: "check", cacheStrict: false, listBeforeEdit: true },
    { discovery: "untracked", policy: "check", cacheStrict: true, listBeforeEdit: true },
  ] as const)(
    "publishes accepted session membership ($discovery, $policy, strict: $cacheStrict, listed: $listBeforeEdit)",
    async ({ discovery, policy, cacheStrict, listBeforeEdit }) => {
      useTypeScriptEngine("a name of an outside module");
      const root = await createProject(MODULES, discovery);
      const settings = { ...SETTINGS, cacheStrict };
      await expectSessionMembership(root, settings, moduleSites, policy);
      const session = createAgentSession({ root, buildOptions: settings, freshness: { policy } });
      if (listBeforeEdit) {
        expect((await session.listFiles?.())?.map((file) => path.basename(file))).toContain("shapes.cppm");
      }

      const ignore = discovery === "tracked" ? ".git/info/exclude" : "dynamic/.gitignore";
      await writeFiles(root, { [ignore]: discovery === "tracked" ? "/dynamic/shapes.cppm\n" : "*\n" });
      const hidden = await expectSessionMembership(root, settings, moduleSites, policy, session);
      expect(hidden.gotos).toEqual(["not_found", "other.cppm:2:12"]);
      expect(hidden.references).toEqual([
        "not_found",
        {
          coverage: "partial",
          sites: ["neighbor.cpp:2:25", "other.cppm:2:12"],
          unaccountedOccurrence: "main.cpp:2:22",
        },
      ]);
      await writeFiles(root, { [ignore]: "!shapes.cppm\n" });
      const revealed = await expectSessionMembership(root, settings, moduleSites, policy);
      expect(revealed.gotos).toEqual(["dynamic/shapes.cppm:2:12", "other.cppm:2:12"]);
    },
  );

  it.each([".git/info/exclude", ".gitignore"] as const)(
    "lists tracked files after a bare %s change",
    async (ignore) => {
      const root = await createProject(MODULES, "tracked");
      await buildProjectIndexIncremental(root, SETTINGS);
      const relative = (files: readonly string[]) =>
        files.map((file) => normalizePath(path.relative(root, file))).sort();
      for (const [pattern, expected] of [
        ["/dynamic/shapes.cppm\n", ["main.cpp", "neighbor.cpp", "other.cppm"]],
        ["", ["dynamic/shapes.cppm", "main.cpp", "neighbor.cpp", "other.cppm"]],
      ] as const) {
        await writeFiles(root, { [ignore]: pattern });
        const session = createAgentSession({ root, buildOptions: SETTINGS });
        const cold = await createAgentSession({ root, buildOptions: { ...SETTINGS, cache: "off" } }).listFiles!();
        expect(relative(await session.listFiles!())).toEqual(expected);
        expect(relative(await session.discoverFiles!())).toEqual(relative(cold));
      }
    },
  );

  it("discovers an unnamed file and both of its edits below a Git-ignored scan root", async () => {
    const outer = await createProject({ "README.md": "seed\n" }, "tracked");
    const root = path.join(outer, "scope");
    await writeFiles(outer, {
      ".git/info/exclude": "/scope/\n",
      "scope/main.ts": 'import { latest } from "./added";\nexport const value = latest();\n',
      "scope/decoy.ts": "export function latest() { return 0; }\n",
    });
    const caller = await follow(root);
    const sites: ProbeSites = {
      uses: [{ file: "main.ts", line: 2, token: "latest" }],
      declarations: ["added.ts", "decoy.ts"].map((file) => ({ file, line: 1, token: "latest" })),
      rename: false,
    };
    expect(caller.held()).toEqual([{ from: "main.ts", to: { type: "external", name: "./added" }, raw: "./added" }]);
    for (const [generation, marker] of ["first", "secondExport", "thirdLongerExport"].entries()) {
      await caller.step(() =>
        writeFiles(root, {
          "added.ts": `export function latest() { return ${generation + 1}; }\nexport const ${marker} = true;\n`,
        }),
      );
      expect(caller.held()).toEqual([{ from: "main.ts", to: { type: "file", path: "added.ts" }, raw: "./added" }]);
      const answers = await expectSessionMembership(root, SETTINGS, sites);
      expect(answers.gotos).toEqual(["added.ts:1:17"]);
      expect(answers.references).toEqual([
        { coverage: "complete", sites: ["added.ts:1:17", "main.ts:1:10", "main.ts:2:22"] },
        { coverage: "complete", sites: ["decoy.ts:1:17"] },
      ]);
    }
  });

  it("reloads an AngularJS directive when a controller is revealed below a Git-ignored root", async () => {
    const outer = await createProject({ "README.md": "seed\n" }, "tracked");
    const root = path.join(outer, "scope");
    await writeFiles(outer, {
      ".git/info/exclude": "/scope/\n",
      "scope/directive.ts":
        "angular.module('admin').directive('card', function() { return { controller: 'UserCtrl' }; });\n",
      "scope/controller.disabled": "angular.module('admin').controller('UserCtrl', function UserCtrl() {});\n",
      "scope/decoy.ts": "import 'decoy';\n",
    });
    const caller = await follow(root);
    const decoy: Edge = { from: "decoy.ts", to: { type: "external", name: "decoy" }, raw: "decoy" };
    expect(caller.held()).toEqual(
      sorted([{ from: "directive.ts", to: { type: "external", name: "UserCtrl" }, raw: "UserCtrl" }, decoy]),
    );
    const delta = await caller.step(() => moveFile(root, "controller.disabled", "controller.ts"));
    expect(delta).toMatchObject(RELOAD);
    expect(caller.held()).toEqual(
      sorted([{ from: "directive.ts", to: { type: "file", path: "controller.ts" }, raw: "UserCtrl" }, decoy]),
    );
    await expectSessionMembership(root, SETTINGS, { uses: [], declarations: [], rename: false });
  });

  it.each(["missing", "warm"] as const)(
    "keeps exact disk scopes separate from the %s project cache",
    async (baseline) => {
      const root = await createProject(
        {
          "probe/main.ts": 'import { extra } from "./extra";\nexport const use = extra();\n',
          "probe/extra.ts": "export function extra() { return 1; }\n",
          "near.ts": "export function extra() { return 2; }\n",
        },
        "tracked",
      );
      const sites: ProbeSites = {
        uses: [{ file: "probe/main.ts", line: 2, token: "extra" }],
        declarations: ["probe/extra.ts", "near.ts"].map((file) => ({ file, line: 1, token: "extra" })),
        rename: false,
      };
      if (baseline === "warm") await buildProjectIndexIncremental(root, SETTINGS);
      const saved = async (file: string) => {
        try {
          return await fsp.readFile(path.join(path.dirname(manifestPathFor(root)), file), "utf8");
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        }
      };
      const manifest = await saved("manifest.json");
      const snapshot = await saved("project-index-snapshot.json");
      const held = baseline === "warm" ? await coldEdges(root, SETTINGS) : [];
      for (const files of [[], [path.join(root, "probe/main.ts")]]) {
        clearMemoryCache();
        const scope = { kind: "resolved-files", files } as const;
        const actual = await loadCurrentProjectIndex({ root, scope, options: SETTINGS });
        const cold = await loadCurrentProjectIndex({ root, scope, options: { ...SETTINGS, cache: "off" } });
        const answers = await probeAnswers(root, await snapshotOf(root, actual), sites);
        expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, cold), sites));
        expect(answers.gotos).toEqual(["not_found"]);
        expect(filesOf(root, actual)).toEqual(files.length ? ["probe/main.ts"] : []);
        expect(edgesOf(root, actual)).toEqual(edgesOf(root, cold));
        expect(sourceExports(root, actual)).toEqual(sourceExports(root, cold));
        const delta = await buildGraphDelta(root, { ...SETTINGS, files, filesAreProjectScope: true });
        if (delta.requiresFullGraph) expect(delta).toMatchObject(RELOAD);
        else expect(applyDelta(held, delta)).toEqual(edgesOf(root, cold));
        expect(await saved("manifest.json")).toBe(manifest);
        expect(await saved("project-index-snapshot.json")).toBe(snapshot);
      }
      const report: BuildReport = { timings: {} };
      const reopened = createAgentSession({
        root,
        buildOptions: { ...SETTINGS, report },
        freshness: { policy: "manual" },
      });
      expect((await expectSessionMembership(root, SETTINGS, sites, "manual", reopened)).gotos).toEqual([
        "probe/extra.ts:1:17",
      ]);
      if (baseline === "warm") expect(report.files?.parsed).toBe(0);
    },
  );

  const unchanged = (): Promise<void> => Promise.resolve();
  const fileEdge = (from: string, target: string, raw: string): Edge => ({
    from,
    to: { type: "file", path: target },
    raw,
  });
  const externalEdge = (from: string, raw: string): Edge => ({ from, to: { type: "external", name: raw }, raw });
  const TS_MAIN = "import { util } from './util';\nexport const value = util;\n";
  const TS_UTIL = "export const util = 1;\n";
  const UTIL_EDGE = fileEdge("main.ts", "util.ts", "./util");
  const EXTERNAL_UTIL = externalEdge("main.ts", "./util");

  describe.each(["tracked", "no git"] as const)("mutation oracle (%s)", (discovery) => {
    it("patches graph option changes without editing the importers", async () => {
      const root = await createProject(
        {
          ".gitignore": "/node_modules/\n",
          "main.ts": "import { value } from 'lib';\nexport const result = value;\n",
          "node_modules/lib/package.json": '{"name":"lib","main":"index.js"}\n',
          "node_modules/lib/index.js": "exports.value = 1;\n",
          "dynamic.js": 'const path = require("path");\nmodule.exports = require(path.join(__dirname, "util"));\n',
          "util.js": "module.exports = {};\n",
          "src/hinted.ts": 'import "components/button";\n',
          "src/components/button.ts": "export const enabled = true;\n",
          "neighbor.ts": "import 'control';\n",
        },
        discovery,
      );
      const caller = await follow(root);
      const installedPackage = fileEdge("main.ts", "node_modules/lib/index.js", "lib");
      const barePackage = externalEdge("main.ts", "lib");
      const pathModule = externalEdge("dynamic.js", "path");
      const bareHint = externalEdge("src/hinted.ts", "components/button");
      const control = externalEdge("neighbor.ts", "control");
      expect(caller.held()).toEqual(sorted([barePackage, pathModule, bareHint, control]));

      const resolutions = [
        { graph: { resolveNodeModules: true }, added: installedPackage, removed: [barePackage] },
        { graph: { dynamicImportHeuristics: true }, added: fileEdge("dynamic.js", "util.js", "./util"), removed: [] },
        {
          graph: { resolutionHints: ["src"] },
          added: fileEdge("src/hinted.ts", "src/components/button.ts", "components/button"),
          removed: [bareHint],
        },
      ];
      for (const { graph, added, removed } of resolutions) {
        const changedFiles = [added.from];
        expect(await caller.step(unchanged, { graph })).toStrictEqual({ changedFiles, added: [added], removed });
        expect(await caller.step(unchanged, { files: [path.join(root, added.from)] })).toStrictEqual({
          changedFiles,
          added: removed,
          removed: [added],
        });
      }
      expect(caller.held()).toEqual(sorted([barePackage, pathModule, bareHint, control]));

      if (discovery === "tracked") {
        expect(await caller.step(unchanged, { gitBase: "HEAD", graph: { resolveNodeModules: true } })).toStrictEqual({
          changedFiles: [],
          ...RELOAD,
        });
        expect(caller.held()).toEqual(sorted([installedPackage, pathModule, bareHint, control]));
      }
      // Tracked discovery runs Git at every step (about 7 s here, with the module warm-up), so keep loaded-runner headroom.
    }, 120_000);

    it("patches a TS importer across edits, unimported adds, delete/restore and rename/back", async () => {
      const source = (specifier: string): string =>
        `import { util } from "${specifier}";\nexport function run() { return util(); }\n`;
      const target = (value: number): string => `export function util() { return ${value}; }\n`;
      const decoy = fileEdge("neighbor.ts", "decoy.ts", "./decoy");
      const root = await createProject(
        {
          "main.ts": source("./util"),
          "util.ts": target(1),
          "neighbor.ts": source("./decoy"),
          "decoy.ts": target(3),
        },
        discovery,
      );
      const caller = await follow(root);
      const checkAnswers = async (hasTarget = true, importer = "main.ts"): Promise<void> => {
        const answers = await reopenedAnswers(root, SETTINGS, {
          uses: [
            { file: importer, line: 2, token: "util" },
            { file: "neighbor.ts", line: 2, token: "util" },
          ],
          declarations: (hasTarget ? ["util.ts", "decoy.ts"] : ["decoy.ts"]).map((file) => ({
            file,
            line: 1,
            token: "util",
          })),
          rename: true,
        });
        expect(answers.gotos).toEqual([hasTarget ? "util.ts:1:17" : "not_found", "decoy.ts:1:17"]);
      };
      expect(caller.held()).toEqual(sorted([UTIL_EDGE, decoy]));
      expect(await caller.step(unchanged)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
      await checkAnswers();
      expect(await caller.step(() => writeFiles(root, { "util.ts": target(2) }))).toStrictEqual({
        changedFiles: ["util.ts"],
        added: [],
        removed: [],
      });
      await checkAnswers();
      expect(await caller.step(() => writeFiles(root, { "extra.ts": "export const extra = 1;\n" }))).toStrictEqual({
        changedFiles: ["extra.ts"],
        added: [],
        removed: [],
      });
      await checkAnswers();
      const removed = await caller.step(() => fsp.unlink(path.join(root, "util.ts")));
      expect(removed).toStrictEqual({
        changedFiles: ["main.ts", "util.ts"],
        added: [EXTERNAL_UTIL],
        removed: [UTIL_EDGE],
      });
      expect(caller.held()).toEqual(sorted([EXTERNAL_UTIL, decoy]));
      await checkAnswers(false);
      expect(await caller.step(() => writeFiles(root, { "util.ts": target(1) }))).toStrictEqual({
        changedFiles: ["main.ts", "util.ts"],
        added: [UTIL_EDGE],
        removed: [EXTERNAL_UTIL],
      });
      await checkAnswers();
      const rename = (before: string, after: string) => () =>
        fsp.rename(path.join(root, before), path.join(root, after));
      const renamed = fileEdge("moved.ts", "util.ts", "./util");
      expect(await caller.step(rename("main.ts", "moved.ts"))).toStrictEqual({
        changedFiles: ["main.ts", "moved.ts"],
        added: [renamed],
        removed: [UTIL_EDGE],
      });
      await checkAnswers(true, "moved.ts");
      expect(await caller.step(rename("moved.ts", "main.ts"))).toStrictEqual({
        changedFiles: ["main.ts", "moved.ts"],
        added: [UTIL_EDGE],
        removed: [renamed],
      });
      expect(caller.held()).toEqual(sorted([UTIL_EDGE, decoy]));
      await checkAnswers();
      // Tracked discovery runs Git at every step: 17 s on Windows CI, past the 30 s default on a loaded runner.
    }, 120_000);

    it("patches the old owner when a discovery option hides or shows it", async () => {
      const root = await createProject(MODULES, discovery);
      const caller = await follow(root);
      expect(await caller.step(unchanged, { discovery: { ignoreGlobs: ["main.cpp"] } })).toStrictEqual({
        changedFiles: ["main.cpp"],
        added: [],
        removed: [FILE_EDGE],
      });
      expect(caller.held()).toEqual([NEIGHBOR_EDGE]);
      expect(await caller.step(unchanged)).toStrictEqual({
        changedFiles: ["main.cpp"],
        added: [FILE_EDGE],
        removed: [],
      });
      expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
    });

    it("patches imports when an extended TS resolver configuration moves an alias", async () => {
      const config = (directory: string): string =>
        JSON.stringify({ compilerOptions: { baseUrl: "../..", paths: { "@lib/value": [`${directory}/value.ts`] } } });
      const inputs = (directory: string) => ({ "node_modules/policy/paths.json": config(directory) });
      const root = await createProject(
        {
          "tsconfig.json": '{"extends":"./node_modules/policy/paths.json"}\n',
          ...inputs("first"),
          "first/value.ts": "export const value = 1;\n",
          "second/value.ts": "export const value = 2;\n",
          "main.ts": 'import { value } from "@lib/value";\nexport const result = value;\n',
          "neighbor.ts": 'import "./first/value";\n',
        },
        discovery,
      );
      const caller = await follow(root);
      const old = fileEdge("main.ts", "first/value.ts", "@lib/value");
      const next = fileEdge("main.ts", "second/value.ts", "@lib/value");
      const decoy = fileEdge("neighbor.ts", "first/value.ts", "./first/value");
      expect(caller.held()).toEqual(sorted([old, decoy]));
      const report: BuildReport = { timings: {} };
      expect(await caller.step(() => writeFiles(root, inputs("second")), { report })).toStrictEqual({
        changedFiles: ["main.ts"],
        added: [next],
        removed: [old],
      });
      expect(report.manifest?.reason).toBe("resolverEnvironmentChanged");
      expect(caller.held()).toEqual(sorted([next, decoy]));
      expect(await caller.step(() => writeFiles(root, inputs("first")))).toStrictEqual({
        changedFiles: ["main.ts"],
        added: [old],
        removed: [next],
      });
    });

    it("journals an unlisted JSON candidate and its removal after the candidate record is lost", async () => {
      const root = await createProject(
        { "main.ts": 'import data from "./settings.json";\nexport const value = data;\n' },
        discovery,
      );
      const caller = await follow(root);
      const external = externalEdge("main.ts", "./settings.json");
      const local = fileEdge("main.ts", "settings.json", "./settings.json");
      expect(caller.held()).toEqual([external]);
      expect(await caller.step(() => writeFiles(root, { "settings.json": '{"value":1}\n' }))).toStrictEqual({
        changedFiles: ["main.ts"],
        added: [local],
        removed: [external],
      });
      const report: BuildReport = { timings: {} };
      const removed = await caller.step(
        async () => {
          const manifestPath = manifestPathFor(root);
          const stored = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as IndexManifest;
          delete stored.jsonCandidates;
          await fsp.writeFile(manifestPath, JSON.stringify(stored));
          await fsp.unlink(path.join(root, "settings.json"));
        },
        { report },
      );
      expect(report.manifest?.reason).toBe("jsonCandidatesInvalid");
      expect(removed).toStrictEqual({ changedFiles: ["main.ts"], added: [external], removed: [local] });
    });

    it("patches an unnamed C++ importer when a module is added and then removed", async () => {
      const { "dynamic/shapes.cppm": module, ...sources } = MODULES;
      const root = await createProject(sources, discovery);
      const caller = await follow(root);
      const checkAnswers = async (hasTarget: boolean): Promise<void> => {
        const answers = await reopenedAnswers(root, SETTINGS, {
          uses: [
            { file: "main.cpp", line: 2, token: "area" },
            { file: "neighbor.cpp", line: 2, token: "area" },
          ],
          declarations: (hasTarget ? ["dynamic/shapes.cppm", "other.cppm"] : ["other.cppm"]).map((file) => ({
            file,
            line: 2,
            token: "area",
          })),
          rename: true,
        });
        expect(answers.gotos).toEqual([hasTarget ? "dynamic/shapes.cppm:2:12" : "not_found", "other.cppm:2:12"]);
      };
      const changedFiles = ["dynamic/shapes.cppm", "main.cpp"];
      expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
      expect(await caller.step(() => writeFiles(root, { "dynamic/shapes.cppm": module }))).toStrictEqual({
        changedFiles,
        added: [FILE_EDGE],
        removed: [EXTERNAL_EDGE],
      });
      await checkAnswers(true);
      expect(await caller.step(() => fsp.unlink(path.join(root, "dynamic/shapes.cppm")))).toStrictEqual({
        changedFiles,
        added: [EXTERNAL_EDGE],
        removed: [FILE_EDGE],
      });
      await checkAnswers(false);
    });

    it("patches a Python import as a namespace-package candidate appears and disappears", async () => {
      const root = await createProject(
        {
          "ns/other.py": "def f():\n    return 2\n",
          "user.py": "import ns.tool as selected\ndef run():\n    return selected.f()\n",
          "neighbor.py": "import ns.other as selected\ndef run():\n    return selected.f()\n",
        },
        discovery,
      );
      const caller = await follow(root);
      const checkAnswers = async (hasTarget: boolean): Promise<void> => {
        const answers = await reopenedAnswers(root, SETTINGS, {
          uses: [
            { file: "user.py", line: 3, token: "f()" },
            { file: "neighbor.py", line: 3, token: "f()" },
          ],
          declarations: (hasTarget ? ["ns/tool.py", "ns/other.py"] : ["ns/other.py"]).map((file) => ({
            file,
            line: 1,
            token: "f()",
          })),
          rename: true,
        });
        expect(answers.gotos).toEqual([hasTarget ? "ns/tool.py:1:5" : "not_found", "ns/other.py:1:5"]);
      };
      const decoy = fileEdge("neighbor.py", "ns/other.py", "ns.other");
      const external = externalEdge("user.py", "ns.tool");
      const local = fileEdge("user.py", "ns/tool.py", "ns.tool");
      expect(caller.held()).toEqual(sorted([external, decoy]));
      const changedFiles = ["ns/tool.py", "user.py"];
      expect(await caller.step(() => writeFiles(root, { "ns/tool.py": "def f():\n    return 1\n" }))).toStrictEqual({
        changedFiles,
        added: [local],
        removed: [external],
      });
      expect(caller.held()).toEqual(sorted([local, decoy]));
      await checkAnswers(true);
      expect(await caller.step(() => fsp.unlink(path.join(root, "ns/tool.py")))).toStrictEqual({
        changedFiles,
        added: [external],
        removed: [local],
      });
      await checkAnswers(false);
    });

    it("patches the C# namespace reader when a second peer is added", async () => {
      const root = await createProject(
        {
          "App.csproj": "<Project />\n",
          "Beta.cs": "namespace Shared;\npublic class Beta {}\n",
          "Other.cs": "namespace Other;\npublic class Alpha {}\n",
          "Use.cs": "using Shared;\nnamespace App;\npublic class Use { public Beta B; public Alpha A; }\n",
        },
        discovery,
      );
      const caller = await follow(root);
      const beta = fileEdge("Use.cs", "Beta.cs", "Shared");
      const alpha = fileEdge("Use.cs", "Alpha.cs", "Shared");
      expect(caller.held()).toEqual([beta]);
      const changedFiles = ["Alpha.cs", "Use.cs"];
      const added = await caller.step(() =>
        writeFiles(root, { "Alpha.cs": "namespace Shared;\npublic class Alpha {}\n" }),
      );
      expect(added).toStrictEqual({ changedFiles, added: [alpha], removed: [] });
      expect(caller.held()).toEqual(sorted([alpha, beta]));
      expect(await caller.step(() => fsp.unlink(path.join(root, "Alpha.cs")))).toStrictEqual({
        changedFiles,
        added: [],
        removed: [alpha],
      });
      // Tracked discovery runs Git at every step (about 5 s here), so keep loaded-runner headroom.
    }, 120_000);

    it("removes each retired display spelling of a mapped case-only rename", async ({ skip }) => {
      const root = await createProject({ "UI.custom": TS_MAIN, "util.ts": TS_UTIL }, discovery);
      if (
        !(await fsp.access(path.join(root, "ui.custom")).then(
          () => true,
          () => false,
        ))
      )
        skip();
      const caller = await follow(root, { ...SETTINGS, languageExtensions: { ".custom": "ts" } });
      const first = fileEdge("UI.custom", "util.ts", "./util");
      const second = fileEdge("ui.custom", "util.ts", "./util");
      expect(caller.held()).toEqual([first]);
      const rename = (before: string, after: string) => async () => {
        if (discovery === "tracked") {
          runGit(root, ["mv", before, "step.custom"]);
          runGit(root, ["mv", "step.custom", after]);
        } else {
          await fsp.rename(path.join(root, before), path.join(root, "step.custom"));
          await fsp.rename(path.join(root, "step.custom"), path.join(root, after));
        }
      };
      const changedFiles = ["UI.custom", "ui.custom"];
      expect(await caller.step(rename("UI.custom", "ui.custom"))).toStrictEqual({
        changedFiles,
        added: [second],
        removed: [first],
      });
      expect(await caller.step(rename("ui.custom", "UI.custom"))).toStrictEqual({
        changedFiles,
        added: [first],
        removed: [second],
      });
    });
  });

  it("reloads when a staged C++ module changes an importer outside the selected Git range", async () => {
    const { "dynamic/shapes.cppm": module, ...sources } = MODULES;
    const root = await createProject(sources, "tracked");
    const caller = await follow(root);
    expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
    const delta = await caller.step(
      async () => {
        await writeFiles(root, { "dynamic/shapes.cppm": module });
        runGit(root, ["add", "dynamic/shapes.cppm"]);
      },
      { gitBase: "HEAD", gitHead: "WORKTREE" },
    );
    expect(delta).toStrictEqual({ changedFiles: ["dynamic/shapes.cppm"], ...RELOAD });
    expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
  });

  it("patches a C++ module that goes from caller-only to discovered without editing its bytes", async () => {
    useTypeScriptEngine("what a C or C++ function uses");
    const root = await createProject({ ...MODULES, "dynamic/.gitignore": "*\n" }, "untracked");
    const caller = await follow(root, SETTINGS, { additionalFiles: [path.join(root, "dynamic/shapes.cppm")] });
    expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
    expect(await caller.step(() => fsp.unlink(path.join(root, "dynamic/.gitignore")))).toStrictEqual({
      changedFiles: ["main.cpp"],
      added: [FILE_EDGE],
      removed: [EXTERNAL_EDGE],
    });
    expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
  });

  it.each(["off", "memory"] as const)("keeps the same disk baseline across repeated %s deltas", async (cache) => {
    const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL }, "no git");
    const caller = await follow(root);
    const baseline = await fsp.readFile(manifestPathFor(root), "utf8");
    const first = await caller.step(() => fsp.unlink(path.join(root, "util.ts")), { cache });
    expect(first).toStrictEqual({ changedFiles: ["main.ts", "util.ts"], added: [EXTERNAL_UTIL], removed: [UTIL_EDGE] });
    expect(await caller.step(unchanged, { cache })).toStrictEqual(first);
    expect(await fsp.readFile(manifestPathFor(root), "utf8")).toBe(baseline);
  });

  it.each([
    "missing proof",
    "incompatible version",
    "invalid JSON",
    "unreadable manifest",
    "missing file entries",
    "array file entries",
  ] as const)("reloads rather than initializing from a saved baseline with %s", async (defect) => {
    const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL }, "no git");
    const caller = await follow(root);
    expect(
      await caller.step(async () => {
        const manifestPath = manifestPathFor(root);
        if (defect === "unreadable manifest") {
          await fsp.unlink(manifestPath);
          await fsp.mkdir(manifestPath);
        } else {
          const stored = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as Partial<IndexManifest>;
          if (defect === "missing proof") delete stored.projectEdgesDigest;
          if (defect === "incompatible version") stored.version = 999;
          if (defect === "missing file entries") delete stored.files;
          const saved = defect === "array file entries" ? { ...stored, files: [] } : stored;
          await fsp.writeFile(manifestPath, defect === "invalid JSON" ? "{" : JSON.stringify(saved));
        }
        if (defect !== "missing proof") await fsp.unlink(path.join(root, "util.ts"));
      }),
    ).toMatchObject(RELOAD);
    expect(caller.held()).toEqual([defect === "missing proof" ? UTIL_EDGE : EXTERNAL_UTIL]);
    if (defect === "unreadable manifest") {
      await fsp.rmdir(manifestPathFor(root));
      await buildProjectIndexIncremental(root, SETTINGS);
    }
    expect(await caller.step(unchanged)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
  });

  it("replaces a manifest written before the project edge digest, then returns a clean delta", async () => {
    const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL }, "no git");
    expect(await coldEdges(root)).toEqual([UTIL_EDGE]);
    // Written by 612d2422, with the machine-specific paths and native runtime fingerprint removed.
    const fixture = new URL("./fixtures/graph-delta-legacy-manifest.json", import.meta.url);
    const manifest = JSON.parse(await fsp.readFile(fixture, "utf8")) as IndexManifest;
    const manifestPath = manifestPathFor(root);
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    await fsp.writeFile(manifestPath, JSON.stringify({ ...manifest, projectRoot: normalizePath(root) }));
    await fsp.unlink(path.join(root, "util.ts"));

    clearMemoryCache();
    const report: BuildReport = { timings: {} };
    expect(await buildGraphDelta(root, { ...SETTINGS, report })).toMatchObject(RELOAD);
    expect(report.manifest?.optionsMismatch).toContain("implementation");
    clearMemoryCache();
    const reopened = edgesOf(root, await buildProjectIndexIncremental(root, SETTINGS));
    expect(reopened).toEqual([EXTERNAL_UTIL]);
    expect(reopened).toEqual(await coldEdges(root));

    clearMemoryCache();
    expect(await buildGraphDelta(root, SETTINGS)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
  });

  it("withholds the graph proof after a failed edge replacement and reloads after recovery", async () => {
    useTypeScriptEngine("file edge collector");
    const root = await createProject(
      { "main.php": "<?php require_once './util.php';\n", "util.php": "<?php function util() {}\n" },
      "no git",
    );
    await follow(root);
    await writeFiles(root, { "main.php": "<?php require_once './replacement.php';\n" });
    clearMemoryCache();
    const readEdges = vi
      .spyOn(edgeCollector, "collectEdgesForFile")
      .mockRejectedValueOnce(new Error("edge read failed"));
    try {
      expect(await buildGraphDelta(root, SETTINGS)).toStrictEqual({ changedFiles: ["main.php"], ...RELOAD });
    } finally {
      readEdges.mockRestore();
    }
    const stored = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as IndexManifest;
    expect(stored.projectEdgesDigest).toBeUndefined();

    // An ordinary update can reuse partial cache rows, but cannot turn them into a delta baseline.
    await writeFiles(root, { "unrelated.php": "<?php function other() {}\n" });
    clearMemoryCache();
    await buildProjectIndexIncremental(root, SETTINGS);
    clearMemoryCache();
    expect(await buildGraphDelta(root, SETTINGS)).toMatchObject(RELOAD);
    clearMemoryCache();
    const reloaded = await buildProjectIndexIncremental(root, SETTINGS);
    expect(edgesOf(root, reloaded)).toEqual([externalEdge("main.php", "./replacement.php")]);
    expect(edgesOf(root, reloaded)).toEqual(await coldEdges(root));
    expect(await buildGraphDelta(root, SETTINGS)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps a disk build warm during three ordinary updates with an unreadable file",
    async () => {
      const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL, "locked.ts": TS_UTIL }, "no git");
      await withFileAccessDenied(path.join(root, "locked.ts"), "read", async () => {
        const buildReport: BuildReport = { timings: {} };
        await buildProjectIndex(root, { ...SETTINGS, report: buildReport });
        expect(buildReport.files?.failed).toBe(1);
        const initial = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as IndexManifest;
        expect(initial.projectEdgesDigest).toBeUndefined();

        const next = externalEdge("main.ts", "replacement");
        await writeFiles(root, { "main.ts": "import 'replacement';\n" });
        for (let round = 0; round < 3; round += 1) {
          clearMemoryCache();
          const report: BuildReport = { timings: {} };
          const updated = await buildProjectIndexIncremental(root, { ...SETTINGS, report });
          expect(edgesOf(root, updated)).toEqual([next]);
          expect(report.manifest?.reused).toBe(true);
          if (round) {
            expect(report.files?.cached).toBeGreaterThanOrEqual(2);
            expect(report.files?.parsed ?? 0).toBeLessThanOrEqual(1);
          }
        }
      });
    },
  );

  it.skipIf(process.getuid?.() === 0).each(["incremental", "full"] as const)(
    "reloads when an unreadable source interrupts the %s graph writer",
    async (build) => {
      const root = await createProject(
        { "main.ts": TS_MAIN, "util.ts": TS_UTIL, "locked.ts": "import './util';\n" },
        "no git",
      );
      await follow(root);
      await writeFiles(root, { "locked.ts": "import 'replacement';\n" });
      const settings = build === "full" ? { ...SETTINGS, discovery: { ignoreGlobs: ["unused/**"] } } : SETTINGS;
      await withFileAccessDenied(path.join(root, "locked.ts"), "read", async () => {
        clearMemoryCache();
        expect(await buildGraphDelta(root, settings)).toMatchObject(RELOAD);
        const stored = JSON.parse(await fsp.readFile(manifestPathFor(root), "utf8")) as IndexManifest;
        expect(stored.projectEdgesDigest).toBeUndefined();
      });

      clearMemoryCache();
      expect(await buildGraphDelta(root, settings)).toMatchObject(RELOAD);
      clearMemoryCache();
      const reopened = edgesOf(root, await buildProjectIndexIncremental(root, settings));
      expect(reopened).toEqual(sorted([externalEdge("locked.ts", "replacement"), UTIL_EDGE]));
      expect(reopened).toEqual(await coldEdges(root, settings));
      expect(await buildGraphDelta(root, settings)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "does not emit an applicable patch when the manifest cannot advance",
    async () => {
      const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL }, "no git");
      const caller = await follow(root);
      const manifestPath = manifestPathFor(root);
      const baseline = await fsp.readFile(manifestPath, "utf8");
      await fsp.unlink(path.join(root, "util.ts"));
      await withFileAccessDenied(manifestPath, "replace", async () => {
        clearMemoryCache();
        const first = await buildGraphDelta(root, SETTINGS);
        expect(first).toMatchObject(RELOAD);
        expect(applyDelta(caller.held(), first)).toEqual(caller.held());
        expect(await fsp.readFile(manifestPath, "utf8")).toBe(baseline);
      });

      expect(await caller.step(unchanged)).toStrictEqual({
        changedFiles: ["main.ts", "util.ts"],
        added: [EXTERNAL_UTIL],
        removed: [UTIL_EDGE],
      });
      expect(await caller.step(unchanged)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
    },
  );

  it("initializes a missing manifest with additions only for the named owner", async () => {
    const root = await createProject(
      { "main.ts": TS_MAIN, "util.ts": TS_UTIL, "other.ts": "import 'decoy';\n" },
      "no git",
    );
    expect(await buildGraphDelta(root, { ...SETTINGS, files: [path.join(root, "main.ts")] })).toStrictEqual({
      changedFiles: ["main.ts"],
      added: [UTIL_EDGE],
      removed: [],
    });
  });

  it("treats files: [] as an empty owner selection, not as unfiltered discovery", async () => {
    const root = await createProject({ "main.ts": TS_MAIN, "util.ts": TS_UTIL }, "no git");
    const selection = { files: [] };
    const empty = { changedFiles: [], added: [], removed: [] };
    expect(await buildGraphDelta(root, { ...SETTINGS, ...selection })).toStrictEqual(empty);

    const caller = await follow(root);
    expect(caller.held()).toEqual([UTIL_EDGE]);
    expect(await caller.step(unchanged, selection)).toStrictEqual(empty);
    expect(await caller.step(() => fsp.unlink(path.join(root, "util.ts")), selection)).toStrictEqual({
      changedFiles: [],
      ...RELOAD,
    });
    expect(caller.held()).toEqual([EXTERNAL_UTIL]);
    expect(await caller.step(unchanged, selection)).toStrictEqual(empty);
  });

  it("reports SQL edges from widened source collection as ordinary replacements", async () => {
    const root = await createProject(
      {
        "table.sql": "CREATE TABLE item (id INT);\n",
        "query.sql": "CREATE VIEW all_items AS SELECT id FROM item;\n",
      },
      "no git",
    );
    const caller = await follow(root);
    const edge = fileEdge(
      "query.sql",
      "table.sql",
      byEngine("the text of a SQL dependency", "sql:reads_from:item", "item"),
    );
    expect(caller.held()).toContainEqual(edge);
    const delta = await caller.step(() => writeFiles(root, { "table.sql": "CREATE TABLE renamed (id INT);\n" }));
    expect(delta.changedFiles).toEqual(["query.sql", "table.sql"]);
    expect(delta.removed).toContainEqual(edge);
    expect(delta.requiresFullGraph).toBeUndefined();
    expect(caller.held()).not.toContainEqual(edge);
  });

  it("patches a retained SQL reader when a discovery option hides and reveals its table", async () => {
    const root = await createProject(
      {
        "schema/table.sql": "CREATE TABLE item (id INT);\n",
        "query.sql": "CREATE VIEW all_items AS SELECT id FROM item;\n",
      },
      "no git",
    );
    const caller = await follow(root);
    const edge = fileEdge(
      "query.sql",
      "schema/table.sql",
      byEngine("the text of a SQL dependency", "sql:reads_from:item", "item"),
    );
    const changedFiles = ["query.sql", "schema/table.sql"];
    expect(caller.held()).toContainEqual(edge);
    expect(await caller.step(unchanged, { discovery: { ignoreGlobs: ["schema/**"] } })).toStrictEqual({
      changedFiles,
      added: [],
      removed: [edge],
    });
    expect(caller.held()).not.toContainEqual(edge);
    expect(await caller.step(unchanged)).toStrictEqual({ changedFiles, added: [edge], removed: [] });
  });

  it.for(["repository", "subdirectory"] as const)(
    "patches Git ignore changes through an alias of a %s",
    { timeout: 120_000 },
    async (scope, context) => {
      const prefix = (file: string) => (scope === "subdirectory" ? `scope/${file}` : file);
      const excluded = "excluded.cpp";
      const project = await createProject(
        {
          ...Object.fromEntries(Object.entries(MODULES).map(([file, text]) => [prefix(file), text])),
          [prefix(excluded)]: "import other;\n",
          ".git/info/exclude": `${prefix(excluded)}\n`,
        },
        "untracked",
      );
      const physical = await fsp.realpath(scope === "subdirectory" ? path.join(project, "scope") : project);
      const alias = path.join(await roots.create("dg-git-alias-"), "project");
      if (!(await tryCreateDirectorySymlink(physical, alias)))
        return context.skip("This account may not create directory links.");
      try {
        const before = sorted([FILE_EDGE, NEIGHBOR_EDGE]);
        const after = sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]);
        const named = ["dynamic/shapes.cppm", "main.cpp"];
        const hide = { changedFiles: named, added: [EXTERNAL_EDGE], removed: [FILE_EDGE] };
        const show = { changedFiles: named, added: [FILE_EDGE], removed: [EXTERNAL_EDGE] };
        const noChange = { changedFiles: [], added: [], removed: [] };
        const setExcludes = (pattern = "") =>
          writeFiles(project, { ".git/info/exclude": `${prefix(excluded)}\n${pattern}` });
        const gitignore = "dynamic/.gitignore";
        const nestedHide = () => writeFiles(physical, { [gitignore]: "*\n" });
        const nestedShow = () => fsp.unlink(path.join(physical, gitignore));
        const realSettings = { ...SETTINGS, cacheDir: await roots.create("dg-real-cache-") };
        const realCaller = await follow(physical, realSettings);
        const aliasSettings = { ...SETTINGS, cacheDir: await roots.create("dg-alias-cache-") };
        const aliasCaller = await follow(alias, aliasSettings);
        expect(realCaller.held()).toEqual(before);
        expect(aliasCaller.held()).toEqual(before);
        const gotos: ProbeSites = {
          uses: [
            { file: "main.cpp", line: 2, token: "area" },
            { file: "neighbor.cpp", line: 2, token: "area" },
          ],
          declarations: [],
          rename: false,
        };
        // The references (with their coverage), the rename preview and the symbol graph, which each state is probed for once.
        const everything: ProbeSites = {
          ...gotos,
          declarations: [
            { file: "dynamic/shapes.cppm", line: 2, token: "area" },
            { file: "other.cppm", line: 2, token: "area" },
          ],
          rename: true,
          detail: true,
        };
        const probedStates = new Set<unknown>();

        for (const [change, delta, graph] of [
          [nestedHide, hide, after],
          [nestedShow, show, before],
          [() => setExcludes(`/${prefix("dynamic")}/\n`), hide, after],
          [nestedHide, noChange, after],
          [nestedShow, noChange, after],
          [setExcludes, show, before],
        ] as const) {
          expect(await realCaller.step(change)).toStrictEqual(delta);
          expect(await aliasCaller.step(unchanged)).toStrictEqual(delta);
          expect(aliasCaller.held()).toEqual(graph);
          const firstOfState = !probedStates.has(graph);
          probedStates.add(graph);
          const answers = await reopenedAnswers(alias, aliasSettings, firstOfState ? everything : gotos);
          expect(answers.gotos).toEqual([
            graph === after ? "not_found" : "dynamic/shapes.cppm:2:12",
            "other.cppm:2:12",
          ]);
          // Every consumer answers at the alias as it does at the real root.
          if (firstOfState) expect(answers).toEqual(await reopenedAnswers(physical, realSettings, everything));
        }
      } finally {
        await fsp.unlink(alias);
      }
    },
  );

  describe("a warm build through an alias of the project root", () => {
    type Layout = "repository" | "subdirectory";
    type ChainRules = { project?: string; repository?: string; exclude?: string };
    type ChainProject = {
      /** The real project root. */
      root: string;
      /** `file` of the project, spelled relative to the repository root. */
      at: (file: string) => string;
      write: (file: string, text: string) => Promise<void>;
      remove: (file: string) => Promise<void>;
      rename: (from: string, to: string) => Promise<void>;
      /**
       * Replaces the rules of the project root's `.gitignore`, of the repository root's (the same file where the two
       * directories are one) and, when given, of Git's exclude file.
       */
      rules: (rules: ChainRules) => Promise<void>;
      commit: () => void;
    };
    type ChainStep = {
      name: string;
      apply: (project: ChainProject) => Promise<void>;
      /** The source files on disk that a rule hides, or that Git does not list for another reason, after the step. */
      hidden: readonly string[];
    };

    const caller = (name: string, target: string): string =>
      `import { area } from "${target}";\nexport function ${name}() { return area(); }\n`;
    const AREA = "export function area() { return 1; }\n";
    const OTHER = "export function area() { return 2; }\n";
    const FILES: Record<string, string> = {
      "main.ts": caller("main", "./shapes/area"),
      "neighbor.ts": caller("neighbor", "./other"),
      "other.ts": OTHER,
      "shapes/area.ts": AREA,
      "user.ts": caller("user", "./shapes/area"),
      "sub/near.ts": caller("near", "../shapes/area"),
      "excluded.ts": caller("excluded", "./shapes/area"),
    };
    /** The files that import `shapes/area`, which a rule can hide, in lower case: a case-only rename keeps them. */
    const CALLERS = new Set(
      [
        "main.ts",
        "user.ts",
        "sub/near.ts",
        "excluded.ts",
        "anch.ts",
        "sub/anch.ts",
        "unanch.ts",
        "sub/unanch.ts",
        "gen/keep.gen.ts",
        "gen/drop.gen.ts",
        "fresh/a.ts",
        "fresh/b.ts",
      ].map((file) => file.toLowerCase()),
    );

    async function createChainProject(layout: Layout): Promise<ChainProject> {
      const repository = await fsp.realpath(await roots.create("dg-chain-"));
      const at = (file: string): string => (layout === "repository" ? file : `scope/${file}`);
      const root = layout === "repository" ? repository : path.join(repository, "scope");
      runGit(repository, ["init", "-q"]);
      runGit(repository, ["config", "core.autocrlf", "false"]);
      await writeFiles(repository, { "seed.txt": "seed\n" });
      runGit(repository, ["add", "-A"]);
      runGit(repository, ["commit", "-qm", "seed"]);
      const project: ChainProject = {
        root,
        at,
        write: (file, text) => writeFiles(root, { [file]: text }),
        remove: (file) => fsp.rm(path.join(root, file), { force: true }),
        rename: (from, to) => moveFile(root, from, to),
        rules: ({ project: inProject = "", repository: inRepository = "", exclude }) =>
          writeFiles(repository, {
            ...(layout === "repository"
              ? { ".gitignore": inRepository + inProject }
              : { ".gitignore": inRepository, "scope/.gitignore": inProject }),
            ...(exclude === undefined ? {} : { ".git/info/exclude": exclude }),
          }),
        commit: () => {
          runGit(repository, ["add", "-A"]);
          runGit(repository, ["commit", "-qm", "step"]);
        },
      };
      await writeFiles(root, FILES);
      await project.rules({ exclude: `${at("excluded.ts")}\n` });
      return project;
    }

    /**
     * The `.ts` files that Git lists at the real root: the untracked ones that no rule ignores, and the tracked ones
     * that no rule matches. Git lists a tracked file whatever the rules say, and a project does not take it then.
     */
    function gitListing(root: string): string[] {
      const git = (...args: string[]): string[] =>
        runGit(root, ["ls-files", "-z", "--exclude-standard", ...args]).split("\0");
      const matched = new Set(git("--cached", "--ignored"));
      return git("--cached", "--others")
        .filter((file) => file.endsWith(".ts") && !matched.has(file) && existsSync(path.join(root, file)))
        .sort();
    }

    async function sourcesOnDisk(root: string): Promise<string[]> {
      const entries = await fsp.readdir(root, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => normalizePath(path.relative(root, path.join(entry.parentPath, entry.name))))
        .filter((file) => !file.startsWith(".git/"))
        .sort();
    }

    const everyRule = (project: ChainProject): ChainRules => ({
      repository: `/${project.at("anch.ts")}\n`,
      project: "unanch.ts\nsub/*.ts\ngen/*.gen.ts\n!gen/keep.gen.ts\n",
    });
    const EXCLUDED = ["excluded.ts"];
    const STEPS: ChainStep[] = [
      { name: "first build", apply: async () => undefined, hidden: EXCLUDED },
      {
        name: "two sources hide a file",
        apply: (project) =>
          project.rules({ project: "user.ts\n", exclude: `${project.at("excluded.ts")}\n${project.at("user.ts")}\n` }),
        hidden: [...EXCLUDED, "user.ts"],
      },
      {
        name: "one of them stops, and the other still hides it",
        apply: (project) => project.rules({ exclude: `${project.at("excluded.ts")}\n${project.at("user.ts")}\n` }),
        hidden: [...EXCLUDED, "user.ts"],
      },
      {
        // The other source stops too. An anchored rule, an unanchored one, a partial one, and a negation that shows
        // one file of a hidden pair apply to the new files.
        name: "rules of every kind apply to new files",
        apply: async (project) => {
          await project.write("anch.ts", caller("anch", "./shapes/area"));
          await project.write("sub/anch.ts", caller("subAnch", "../shapes/area"));
          await project.write("unanch.ts", caller("unanch", "./shapes/area"));
          await project.write("sub/unanch.ts", caller("subUnanch", "../shapes/area"));
          await project.write("gen/keep.gen.ts", caller("keep", "../shapes/area"));
          await project.write("gen/drop.gen.ts", caller("drop", "../shapes/area"));
          await project.rules({ ...everyRule(project), exclude: `${project.at("excluded.ts")}\n` });
        },
        hidden: [...EXCLUDED, "anch.ts", "sub/anch.ts", "sub/near.ts", "sub/unanch.ts", "unanch.ts", "gen/drop.gen.ts"],
      },
      { name: "every rule is dropped", apply: (project) => project.rules({}), hidden: EXCLUDED },
      {
        name: "a new directory",
        apply: async (project) => {
          await project.write("fresh/a.ts", caller("freshA", "../shapes/area"));
          await project.write("fresh/b.ts", caller("freshB", "../shapes/area"));
        },
        hidden: EXCLUDED,
      },
      {
        name: "its own ignore file hides it",
        apply: (project) => project.write("fresh/.gitignore", "*\n"),
        hidden: [...EXCLUDED, "fresh/a.ts", "fresh/b.ts"],
      },
      {
        name: "the ignore file is deleted again",
        apply: (project) => project.remove("fresh/.gitignore"),
        hidden: EXCLUDED,
      },
      {
        name: "an untracked file changes case",
        apply: (project) => project.rename("user.ts", "User.ts"),
        hidden: EXCLUDED,
      },
      { name: "a commit", apply: async (project) => project.commit(), hidden: EXCLUDED },
      {
        // A tracked file that a rule matches is hidden, though Git lists it: an anchored rule, a partial one, and a negation.
        name: "rules hide tracked files",
        apply: (project) =>
          project.rules({
            repository: `/${project.at("neighbor.ts")}\n`,
            project: "sub/*.ts\ngen/*.gen.ts\n!gen/keep.gen.ts\n",
          }),
        hidden: [...EXCLUDED, "neighbor.ts", "sub/anch.ts", "sub/near.ts", "sub/unanch.ts", "gen/drop.gen.ts"],
      },
      { name: "the rules are dropped", apply: (project) => project.rules({}), hidden: EXCLUDED },
      {
        name: "a tracked file changes case",
        apply: (project) => project.rename("other.ts", "Other.ts"),
        hidden: EXCLUDED,
      },
      {
        name: "both change case back",
        apply: async (project) => {
          await project.rename("Other.ts", "other.ts");
          await project.rename("User.ts", "user.ts");
        },
        hidden: EXCLUDED,
      },
      {
        name: "a file is edited",
        apply: (project) => project.write("other.ts", "export function area() { return 22; }\n"),
        hidden: EXCLUDED,
      },
      { name: "a file is deleted", apply: (project) => project.remove("shapes/area.ts"), hidden: EXCLUDED },
      {
        name: "a file is renamed",
        apply: (project) => project.rename("other.ts", "renamed.ts"),
        hidden: EXCLUDED,
      },
      {
        name: "the rename is undone",
        apply: (project) => project.rename("renamed.ts", "other.ts"),
        hidden: EXCLUDED,
      },
      {
        name: "the deleted file is restored",
        apply: (project) => project.write("shapes/area.ts", AREA),
        hidden: EXCLUDED,
      },
    ];

    for (const { layout, cache } of [
      { layout: "repository", cache: "memory" },
      { layout: "subdirectory", cache: "disk" },
    ] as const) {
      it(`equals a cold build, and Git's listing at the real root, as the project changes (${layout} root, ${cache} cache)`, async (context) => {
        const project = await createChainProject(layout);
        const alias = await aliases.create("junction", project.root, context);
        const options: BuildOptions = {
          threads: 1,
          logLevel: "silent",
          cache,
          ...(cache === "disk" ? { cacheDir: await roots.create("dg-chain-cache-") } : {}),
        };
        if (cache === "disk") diskCaches.push({ root: alias, options });
        const warm: WarmBuild = {
          name: `${cache} update`,
          build: async (target, report) => {
            // A later process reads the disk cache without the memory cache the last one filled.
            if (cache === "disk") clearMemoryCache();
            return await buildProjectIndexIncremental(target, { ...options, report });
          },
        };
        const lowerCase = (files: readonly string[]): string[] => files.map((file) => file.toLowerCase()).sort();

        for (const step of STEPS) {
          await step.apply(project);
          const label = `${step.name} (${layout} root, ${cache} cache)`;
          const checked = await warmMatchingCold(warm, alias);
          const listing = filesOf(alias, checked.index);

          // The warm build holds what Git lists at the real root, which is every file on disk that no rule hides.
          expect(listing, label).toEqual(gitListing(project.root));
          const hidden = new Set(step.hidden);
          expect(lowerCase(listing), label).toEqual(
            lowerCase((await sourcesOnDisk(project.root)).filter((file) => !hidden.has(file.toLowerCase()))),
          );

          // What navigation through the alias finds: the declaration, and exactly the visible files that use it.
          const target = { file: "shapes/area.ts", line: 1, token: "area" };
          const found = listing.includes(target.file);
          expect(await definitionLocation(checked, alias, { file: "main.ts", line: 2, token: "area" }), label).toBe(
            found ? "shapes/area.ts:1" : undefined,
          );
          if (!found) continue;
          const callers = listing.filter((file) => CALLERS.has(file.toLowerCase()));
          // Where names are case-sensitive, `Other.ts` leaves the import of `./other` and its `area` unproven.
          const neighborResolves = !listing.includes("neighbor.ts") || existsSync(path.join(project.root, "other.ts"));
          expect(await referenceSummary(checked, alias, target), label).toEqual({
            coverage: neighborResolves ? "complete" : "partial",
            files: [target.file, ...callers].sort(),
          });
        }
      }, 120_000);
    }
  });

  describe("an ignore file", () => {
    it("lists the indirect edge changes when an ignore file inside an untracked directory hides a module", async () => {
      const root = await createProject(MODULES, "untracked");
      const caller = await follow(root);
      expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));

      // The ignore file hides its directory and itself, so the configuration hash stays the same: only Git's listing shows
      // that the module is gone, and `main.cpp` resolves to nothing without an edit.
      expect(await caller.step(() => writeFiles(root, { "dynamic/.gitignore": "*\n" }))).toStrictEqual({
        changedFiles: ["dynamic/shapes.cppm", "main.cpp"],
        added: [EXTERNAL_EDGE],
        removed: [FILE_EDGE],
      });
      expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));

      // A later call starts with the graph that the disk update left.
      expect(await caller.step(async () => {})).toStrictEqual({ changedFiles: [], added: [], removed: [] });
    });

    it("lists the exact edges of a module that shows again when the caller names its importer", async () => {
      const root = await createProject(MODULES, "untracked");
      await writeFiles(root, { "dynamic/.gitignore": "*\n" });
      const caller = await follow(root);

      const delta = await caller.step(() => fsp.rm(path.join(root, "dynamic/.gitignore")), {
        files: [path.join(root, "main.cpp")],
      });
      expect(delta).toStrictEqual({
        changedFiles: ["main.cpp"],
        added: [FILE_EDGE],
        removed: [EXTERNAL_EDGE],
      });
    });

    it("reports hiding and revealing a tracked module, but not changing an unrelated ignore rule", async () => {
      const root = await createProject(MODULES, "tracked");
      const caller = await follow(root);

      expect(await caller.step(() => writeFiles(root, { ".gitignore": "unrelated/\n" }))).toStrictEqual({
        changedFiles: [],
        added: [],
        removed: [],
      });
      expect(await caller.step(() => writeFiles(root, { ".gitignore": "dynamic/shapes.cppm\n" }))).toStrictEqual({
        changedFiles: ["dynamic/shapes.cppm", "main.cpp"],
        added: [EXTERNAL_EDGE],
        removed: [FILE_EDGE],
      });
      expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
      expect(
        await caller.step(() => writeFiles(root, { ".gitignore": "dynamic/shapes.cppm\n!dynamic/shapes.cppm\n" })),
      ).toStrictEqual({
        changedFiles: ["dynamic/shapes.cppm", "main.cpp"],
        added: [FILE_EDGE],
        removed: [EXTERNAL_EDGE],
      });
      expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
    });
  });

  describe("edges that no manifest records", () => {
    const WORKSPACE = {
      "package.json": '{"name":"example-workspace","private":true,"workspaces":["packages/*"]}\n',
      "packages/app/package.json": '{"name":"app","dependencies":{"lib":"1.0.0"}}\n',
      "packages/lib/package.json": '{"name":"lib","version":"1.0.0"}\n',
    };
    const PACKAGE_EDGE: Edge = {
      from: "packages/app/package.json",
      to: { type: "file", path: "packages/lib/package.json" },
      raw: "lib",
    };

    it("says to reload the graph when a rule shows a workspace package and when it hides it again", async () => {
      const root = await createProject({ ...WORKSPACE, ".gitignore": "/packages/app/\n" }, "no git");
      const caller = await follow(root);
      expect(caller.held()).toEqual([]);

      // The graph holds the dependency of one package on another; the manifest records no edge for either.
      expect(await caller.step(() => fsp.rm(path.join(root, ".gitignore")))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual([PACKAGE_EDGE]);
      expect(await caller.step(() => writeFiles(root, { ".gitignore": "/packages/app/\n" }))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual([]);
    });

    it.each([
      ["tracked", "unfiltered"],
      ["tracked", "named"],
      ["no git", "unfiltered"],
      ["no git", "named"],
    ] as const)("reloads only when workspace manifest edges move (%s, %s)", async (discovery, selection) => {
      const app = "packages/app/package.json";
      const other = "packages/other/package.json";
      const source = "packages/app/index.ts";
      const otherManifest = '{"name":"other"}\n';
      const root = await createProject(
        { ...WORKSPACE, [other]: otherManifest, [source]: "import 'before';\n" },
        discovery,
      );
      const caller = await follow(root);
      const otherEdge = fileEdge(app, other, "other");
      const before = externalEdge(source, "before");
      const after = externalEdge(source, "after");
      const select = (...files: string[]): Pick<IncrementalBuildOptions, "files"> =>
        selection === "named" ? { files: files.map((file) => path.join(root, file)) } : {};
      const dependencies = (deps: Record<string, string>) => () =>
        writeFiles(root, { [app]: JSON.stringify({ name: "app", dependencies: deps }) + "\n" });
      expect(caller.held()).toEqual(sorted([PACKAGE_EDGE, before]));

      expect(await caller.step(dependencies({ lib: "1.0.0", other: "1.0.0" }), select(app))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual(sorted([PACKAGE_EDGE, otherEdge, before]));
      expect(await caller.step(dependencies({ other: "1.0.0" }), select(app))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual(sorted([otherEdge, before]));
      expect(await caller.step(dependencies({ other: "^1.0.0" }), select(app))).toStrictEqual({
        changedFiles: [app],
        added: [],
        removed: [],
      });

      expect(await caller.step(() => fsp.unlink(path.join(root, other)), select(app, other))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual([before]);
      expect(await caller.step(() => writeFiles(root, { [other]: otherManifest }), select(app, other))).toMatchObject(
        RELOAD,
      );
      expect(caller.held()).toEqual(sorted([otherEdge, before]));

      expect(
        await caller.step(() => writeFiles(root, { [source]: "import 'after';\n" }), select(source)),
      ).toStrictEqual({
        changedFiles: [source],
        added: [after],
        removed: [before],
      });
      expect(caller.held()).toEqual(sorted([otherEdge, after]));
    });

    const ANGULAR_DIRECTORY = "src/adapter/aws-lambda/";
    const ANGULAR = {
      [`${ANGULAR_DIRECTORY}types.ts`]: "export const value = 1;\n",
      [`${ANGULAR_DIRECTORY}handler.ts`]:
        "import { value } from './types';\nangular.module('admin').directive('userCard', ['userService', function userCard(userService) {\n  return { controller: 'UserCtrl', templateUrl: './user-card.html', value };\n}]);\n",
      [`${ANGULAR_DIRECTORY}conninfo.ts`]: "angular.module('admin').controller('UserCtrl', function UserCtrl() {});\n",
      [`${ANGULAR_DIRECTORY}index.ts`]: "angular.module('admin').service('userService', function userService() {});\n",
      [`${ANGULAR_DIRECTORY}user-card.html`]: "<section>card</section>\n",
    };

    it.each(["tracked", "no git"] as const)(
      "reloads on controller reveal, removal and final framework edge loss (%s)",
      async (discovery) => {
        const directive =
          "angular.module('admin').directive('card', function() { return { controller: 'UserCtrl' }; });\n";
        const root = await createProject({ "directive.ts": directive, "other.ts": "import 'decoy';\n" }, discovery);
        const caller = await follow(root);
        const decoy = externalEdge("other.ts", "decoy");
        const external = externalEdge("directive.ts", "UserCtrl");
        const local = fileEdge("directive.ts", "controller.ts", "UserCtrl");
        expect(caller.held()).toEqual(sorted([decoy, external]));
        expect(
          await caller.step(() =>
            writeFiles(root, {
              "controller.ts": "angular.module('admin').controller('UserCtrl', function UserCtrl() {});\n",
            }),
          ),
        ).toMatchObject(RELOAD);
        expect(caller.held()).toEqual(sorted([decoy, local]));
        expect(await caller.step(() => fsp.unlink(path.join(root, "controller.ts")))).toMatchObject(RELOAD);
        expect(caller.held()).toEqual(sorted([decoy, external]));
        expect(
          await caller.step(() => writeFiles(root, { "directive.ts": "export const noDirective = true;\n" })),
        ).toMatchObject(RELOAD);
        expect(caller.held()).toEqual([decoy]);
        expect(await caller.step(unchanged)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
      },
    );

    it("does not reload when a framework contribution duplicates an ordinary edge", async () => {
      const source = "import './card.html';\n";
      const directive =
        "angular.module('admin').directive('card', function() { return { templateUrl: './card.html' }; });\n";
      const root = await createProject({ "directive.ts": source + directive, "card.html": "<p>card</p>\n" }, "no git");
      const caller = await follow(root);
      const edge = fileEdge("directive.ts", "card.html", "./card.html");
      expect(caller.held()).toEqual([edge]);
      for (const contents of [source, source + directive]) {
        expect(await caller.step(() => writeFiles(root, { "directive.ts": contents }))).toStrictEqual({
          changedFiles: ["directive.ts"],
          added: [],
          removed: [],
        });
      }
      expect(caller.held()).toEqual([edge]);
    });

    it("patches ordinary imports without reloading unchanged AngularJS edges", async () => {
      const root = await createProject(ANGULAR, "tracked");
      const caller = await follow(root);
      // The import, and the controller, the service and the template that the AngularJS directive names.
      expect(caller.held()).toHaveLength(4);

      const delta = await caller.step(async () => {
        await fsp.rm(path.join(root, `${ANGULAR_DIRECTORY}types.ts`));
        await writeFiles(root, { ".gitignore": "generated/\n" });
      });
      const from = `${ANGULAR_DIRECTORY}handler.ts`;
      const target = `${ANGULAR_DIRECTORY}types.ts`;
      expect(delta).toStrictEqual({
        changedFiles: [from, target],
        added: [{ from, to: { type: "external", name: "./types" }, raw: "./types" }],
        removed: [{ from, to: { type: "file", path: target }, raw: "./types" }],
      });
      expect(caller.held()).toHaveLength(4);
    });
  });

  describe("a file that is added", () => {
    it("lists the edges of a file that is added and that nothing imports, and sets no flag", async () => {
      const root = await createProject({ "main.ts": "export const main = 1;\n" }, "tracked");
      const caller = await follow(root);

      expect(
        await caller.step(() =>
          writeFiles(root, { "extra.ts": 'import { main } from "./main";\nexport const extra = main;\n' }),
        ),
      ).toStrictEqual({
        changedFiles: ["extra.ts"],
        added: [{ from: "extra.ts", to: { type: "file", path: "main.ts" }, raw: "./main" }],
        removed: [],
      });
    });

    it("opens the baseline manifest only once per delta", async () => {
      const root = await createProject(
        { "main.ts": 'import { lib } from "./lib";\nexport const main = lib;\n', "lib.ts": "export const lib = 1;\n" },
        "tracked",
      );
      await buildProjectIndexIncremental(root, SETTINGS);
      const manifestReads = async (change: () => Promise<void>): Promise<number> => {
        await change();
        clearMemoryCache();
        // A process holds the manifest that it wrote. Another time stamp makes it read the file like a new one.
        await fsp.utimes(manifestPathFor(root), new Date(), new Date(Date.now() + 5_000));
        const reads = vi.spyOn(fsp, "readFile");
        try {
          await buildGraphDelta(root, SETTINGS);
          return reads.mock.calls.filter(([file]) => String(file).endsWith("manifest.json")).length;
        } finally {
          reads.mockRestore();
        }
      };

      // Planning and comparison use the same generation, even on a writing update.
      const edit = await manifestReads(() => writeFiles(root, { "lib.ts": "export const lib = 2;\n" }));
      const add = await manifestReads(() => writeFiles(root, { "extra.ts": "export const extra = 1;\n" }));
      expect([edit, add]).toEqual([1, 1]);
    });

    describe("in a pull request's Git range", () => {
      const BASE_FILES = {
        "a.ts": "export const a = 1;\n",
        "b.ts": 'import { a } from "./a";\nexport const b = a;\n',
        "other.ts": 'import { b } from "./b";\nexport const other = b;\n',
      };
      const RANGE_OPTIONS = {
        ...SETTINGS,
        gitBase: "HEAD~1",
        gitHead: "HEAD",
      } as const satisfies IncrementalBuildOptions;
      const NEW_EDGE: Edge = { from: "b.ts", to: { type: "file", path: "c.ts" }, raw: "./c" };
      const OLD_EDGE: Edge = { from: "b.ts", to: { type: "file", path: "a.ts" }, raw: "./a" };

      /** A second commit that adds `c.ts` and points `b.ts` at it. */
      async function commitRange(root: string): Promise<void> {
        await writeFiles(root, {
          "c.ts": "export const c = 2;\n",
          "b.ts": 'import { c } from "./c";\nexport const b = c;\n',
        });
        runGit(root, ["add", "b.ts", "c.ts"]);
        runGit(root, ["commit", "-qm", "range"]);
      }

      it("lists the edges of the files it names when no manifest holds the earlier graph, and sets no flag", async () => {
        const root = await createProject(BASE_FILES, "tracked");
        await commitRange(root);

        // The first run of a clean checkout: nothing recorded the graph before the range, so there is no earlier edge to remove.
        expect(await buildGraphDelta(root, RANGE_OPTIONS)).toStrictEqual({
          changedFiles: ["b.ts", "c.ts"],
          added: [NEW_EDGE],
          removed: [],
        });
      });

      it("lists the edges the range moved when the manifest holds the graph of its base, and sets no flag", async () => {
        const root = await createProject(BASE_FILES, "tracked");
        await buildProjectIndexIncremental(root, SETTINGS);
        await commitRange(root);
        clearMemoryCache();

        expect(await buildGraphDelta(root, RANGE_OPTIONS)).toStrictEqual({
          changedFiles: ["b.ts", "c.ts"],
          added: [NEW_EDGE],
          removed: [OLD_EDGE],
        });
      });

      it("checks the current worktree even when the selected Git range names nothing", async () => {
        const root = await createProject(BASE_FILES, "tracked");
        const caller = await follow(root);
        const delta = await caller.step(() => writeFiles(root, { "b.ts": "import 'replacement';\n" }), {
          gitBase: "HEAD",
          gitHead: "HEAD",
        });
        expect(delta).toStrictEqual({ changedFiles: [], ...RELOAD });
        expect(caller.held()).toContainEqual(externalEdge("b.ts", "replacement"));
      });
    });
  });

  describe("an update that only edits or deletes", () => {
    it("lists the exact edges of an edit and of a deletion, and nothing when nothing changed, and sets no flag", async () => {
      const root = await createProject(MODULES, "tracked");
      const caller = await follow(root);

      expect(await caller.step(async () => {})).toStrictEqual({ changedFiles: [], added: [], removed: [] });
      expect(
        await caller.step(() => writeFiles(root, { "main.cpp": "import other;\nint probe() { return area(); }\n" })),
      ).toStrictEqual({
        changedFiles: ["main.cpp"],
        added: [{ from: "main.cpp", to: { type: "file", path: "other.cppm" }, raw: "other" }],
        removed: [FILE_EDGE],
      });
      expect(await caller.step(() => fsp.rm(path.join(root, "neighbor.cpp")))).toStrictEqual({
        changedFiles: ["neighbor.cpp"],
        added: [],
        removed: [NEIGHBOR_EDGE],
      });
    });
  });

  describe("a file that a caller named", () => {
    /** `named.ts` is hidden by a discovery rule, and indexed because an earlier update named it. */
    const HIDING = { ...SETTINGS, discovery: { ignoreGlobs: ["named.ts"] } } as const satisfies BuildOptions;
    const FILES = {
      "main.ts": "export const main = 1;\n",
      "other.ts": "export const other = 2;\n",
      "importer.ts": 'import { named } from "./named";\nexport const importer = named;\n',
      "named.ts": 'import { main } from "./main";\nexport const named = main;\n',
    };
    const NAMED_EDGE: Edge = { from: "named.ts", to: { type: "file", path: "main.ts" }, raw: "./main" };

    /** A tracked project that an update has indexed without `named.ts`, which the rule hides. */
    async function hiddenProject(): Promise<string> {
      const root = await createProject(FILES, "tracked");
      await buildProjectIndexIncremental(root, HIDING);
      return root;
    }

    const naming = (root: string): Pick<IncrementalBuildOptions, "additionalFiles"> => ({
      additionalFiles: [path.join(root, "named.ts")],
    });

    it("reports the outgoing edges of a retired explicit override", async () => {
      const root = await hiddenProject();
      const caller = await follow(root, HIDING, naming(root));
      expect(caller.held()).toContainEqual(NAMED_EDGE);

      // The rule still hides the file and no caller names it now: the update drops it, and the edges it and its importer held.
      expect(await caller.step(async () => {})).toStrictEqual({
        changedFiles: ["named.ts"],
        added: [],
        removed: [NAMED_EDGE],
      });
      expect(caller.held()).not.toContainEqual(NAMED_EDGE);

      // The next call uses the new disk baseline and sees only this edit.
      expect(await caller.step(() => writeFiles(root, { "other.ts": "export const other = 3;\n" }))).toStrictEqual({
        changedFiles: ["other.ts"],
        added: [],
        removed: [],
      });
    });

    it("says to reload the graph when the update that drops the file names an importer of it", async () => {
      const root = await hiddenProject();
      const caller = await follow(root, HIDING, naming(root));

      const delta = await caller.step(async () => {}, { files: [path.join(root, "importer.ts")] });

      expect(delta).toStrictEqual({ changedFiles: ["importer.ts"], ...RELOAD });
    });

    it("lists the exact edges, and sets no flag, while the update names the file again", async () => {
      const root = await hiddenProject();
      const named = naming(root);
      await buildProjectIndexIncremental(root, { ...HIDING, ...named });

      clearMemoryCache();
      expect(await buildGraphDelta(root, { ...HIDING, ...named })).toStrictEqual({
        changedFiles: [],
        added: [],
        removed: [],
      });

      await writeFiles(root, { "named.ts": 'import { other } from "./other";\nexport const named = other;\n' });
      clearMemoryCache();
      expect(await buildGraphDelta(root, { ...HIDING, ...named })).toStrictEqual({
        changedFiles: ["named.ts"],
        added: [{ from: "named.ts", to: { type: "file", path: "other.ts" }, raw: "./other" }],
        removed: [NAMED_EDGE],
      });
    });

    it("lists the exact edges, and sets no flag, when the files override names the retained file", async () => {
      const root = await hiddenProject();
      await buildProjectIndexIncremental(root, { ...HIDING, ...naming(root) });
      await writeFiles(root, { "named.ts": 'import { other } from "./other";\nexport const named = other;\n' });

      // The override keeps the file in the project, so the delta can list the edge that the edit moved.
      clearMemoryCache();
      expect(await buildGraphDelta(root, { ...HIDING, files: [path.join(root, "named.ts")] })).toStrictEqual({
        changedFiles: ["named.ts"],
        added: [{ from: "named.ts", to: { type: "file", path: "other.ts" }, raw: "./other" }],
        removed: [NAMED_EDGE],
      });
    });

    it("removes the old edge of a dropped override even if its bytes changed", async () => {
      const root = await hiddenProject();
      await buildProjectIndexIncremental(root, { ...HIDING, ...naming(root) });
      await writeFiles(root, { "named.ts": 'import { other } from "./other";\nexport const named = other;\n' });

      // The update drops the file. Its unpublished new import must not be in the patch.
      clearMemoryCache();
      expect(await buildGraphDelta(root, HIDING)).toStrictEqual({
        changedFiles: ["named.ts"],
        added: [],
        removed: [NAMED_EDGE],
      });
    });
  });

  describe("a file with a mapped extension", () => {
    const MAPPED = { ...SETTINGS, languageExtensions: MAPPED_EXTENSIONS } as const satisfies BuildOptions;
    const FILES = {
      "api.ts": "export function area() { return 1; }\n",
      "decoy.ts": "export function area() { return 2; }\n",
      "neighbor.ts": 'import { area } from "./decoy";\nexport function neighbor() { return area(); }\n',
      ".gitignore": "/excluded/\n",
    };
    const CALLER = 'import { area as calc } from "../api";\nexport function probe() { return calc() + calc(); }\n';
    const NEW_FILES = {
      "dynamic/caller.custom": CALLER,
      "dynamic/unmapped.nope": CALLER,
      "excluded/hidden.custom": CALLER,
    };
    const NEIGHBOR_EDGE: Edge = { from: "neighbor.ts", to: { type: "file", path: "decoy.ts" }, raw: "./decoy" };
    const CALLER_EDGE: Edge = { from: "dynamic/caller.custom", to: { type: "file", path: "api.ts" }, raw: "../api" };

    it("lists the edge of a new caller, and none of an unmapped sibling or an ignored file, as a cold build holds them", async () => {
      const root = await createProject(FILES, "tracked");
      const caller = await follow(root, MAPPED);
      expect(caller.held()).toEqual([NEIGHBOR_EDGE]);

      expect(await caller.step(() => writeFiles(root, NEW_FILES))).toStrictEqual({
        changedFiles: ["dynamic/caller.custom"],
        added: [CALLER_EDGE],
        removed: [],
      });
      // The next update finds the caller in the manifest: it reports nothing, and the file stays.
      expect(await caller.step(async () => {})).toStrictEqual({ changedFiles: [], added: [], removed: [] });

      // The disk cache, reopened, holds what a cold build holds.
      clearMemoryCache();
      const warm = await buildProjectIndexIncremental(root, MAPPED);
      const cold = await buildProjectIndex(root, { ...MAPPED, cache: "off" });
      expect(filesOf(root, warm)).toEqual(["api.ts", "decoy.ts", "dynamic/caller.custom", "neighbor.ts"]);
      expect(filesOf(root, warm)).toEqual(filesOf(root, cold));
      expect(edgesOf(root, warm)).toEqual(edgesOf(root, cold));
    });

    it("removes the edge when a rule hides the caller and adds it when the rule goes", async () => {
      const root = await createProject(FILES, "tracked");
      const caller = await follow(root, MAPPED);
      await caller.step(() => writeFiles(root, NEW_FILES));

      expect(await caller.step(() => writeFiles(root, { "dynamic/.gitignore": "*\n" }))).toStrictEqual({
        changedFiles: ["dynamic/caller.custom"],
        added: [],
        removed: [CALLER_EDGE],
      });
      expect(caller.held()).toEqual([NEIGHBOR_EDGE]);

      expect(await caller.step(() => fsp.rm(path.join(root, "dynamic/.gitignore")))).toStrictEqual({
        changedFiles: ["dynamic/caller.custom"],
        added: [CALLER_EDGE],
        removed: [],
      });
    });

    it.each(MAPPED_EDITS)(
      "lists the exact edges of an indexed caller that an edit changes, and reopens with a cold build's answers ($name)",
      async (edit) => {
        const root = await createProject(edit.committed, "tracked");
        await writeMappedFile(root, edit, "before");
        const caller = await follow(root, MAPPED);

        // An earlier update indexed the untracked file. Git reports nothing about an edit to it: the update finds the edit
        // by the file's stat.
        const delta = await caller.step(() => writeMappedFile(root, edit, "after"));

        expect(delta).toStrictEqual({ changedFiles: [edit.file], added: edit.added, removed: edit.removed });
        expect(await reopenedAnswers(root, MAPPED, edit.sites)).toEqual(edit.expected);
      },
    );

    describe("when a caller named it while an ignore file hid it", () => {
      const TARGET = "override/target.custom";
      const TRANSIENT_PROJECT = {
        "api.ts": "export function area() { return 1; }\n",
        "decoy.ts": "export function area() { return 2; }\n",
        "neighbor.ts": 'import { area } from "./decoy";\nexport function neighbor() { return area(); }\n',
        "main.ts": `import { area as calc } from "./${TARGET}";\nexport function main() { return calc() + calc(); }\n`,
        "dynamic/stable.custom":
          'import { area as calc } from "../api";\nexport function stable() { return calc(); }\n',
        [TARGET]: "export function area() { return 1; }\n",
        // The ignore file hides its directory and itself, so the configuration hash does not change when it goes.
        "override/.gitignore": "*\n",
      };
      /** Both calls of `main.ts`, and the callers of two other declarations of the same name. */
      const TRANSIENT_SITES = {
        uses: [
          { file: "main.ts", line: 2, token: "calc" },
          { file: "main.ts", line: 2, token: "calc", occurrence: 2 },
          { file: "dynamic/stable.custom", line: 2, token: "calc" },
          { file: "neighbor.ts", line: 2, token: "area" },
        ],
        declarations: [
          { file: TARGET, line: 1, token: "area" },
          { file: "api.ts", line: 1, token: "area" },
          { file: "decoy.ts", line: 1, token: "area" },
        ],
        rename: true,
      } satisfies ProbeSites;
      /** The answers while the target is part of the project. */
      const TARGET_LISTED: ProbedAnswers = {
        gotos: ["override/target.custom:1:17", "override/target.custom:1:17", "api.ts:1:17", "decoy.ts:1:17"],
        references: [
          {
            coverage: "complete",
            sites: ["main.ts:1:10", "main.ts:1:18", "main.ts:2:33", "main.ts:2:42", "override/target.custom:1:17"],
          },
          {
            coverage: "complete",
            sites: [
              "api.ts:1:17",
              "dynamic/stable.custom:1:10",
              "dynamic/stable.custom:1:18",
              "dynamic/stable.custom:2:35",
            ],
          },
          { coverage: "complete", sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
        ],
        calls: [
          "dynamic/stable.custom:stable -> api.ts:area @dynamic/stable.custom:2:35",
          "main.ts:main -> override/target.custom:area @main.ts:2:33",
          "main.ts:main -> override/target.custom:area @main.ts:2:42",
          "neighbor.ts:neighbor -> decoy.ts:area @neighbor.ts:2:37",
        ],
        renames: [
          { safe: true, sites: ["main.ts:1:10", "override/target.custom:1:17"] },
          { safe: true, sites: ["api.ts:1:17", "dynamic/stable.custom:1:10"] },
          { safe: true, sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
        ],
      };
      /** The answers once the target has left the project: both calls of `main.ts` resolve to nothing. */
      const TARGET_DROPPED: ProbedAnswers = {
        gotos: ["not_found", "not_found", "api.ts:1:17", "decoy.ts:1:17"],
        references: [
          "not_found",
          {
            coverage: "partial",
            unaccountedOccurrence: "main.ts:1:10",
            sites: [
              "api.ts:1:17",
              "dynamic/stable.custom:1:10",
              "dynamic/stable.custom:1:18",
              "dynamic/stable.custom:2:35",
            ],
          },
          {
            coverage: "partial",
            sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"],
            unaccountedOccurrence: "main.ts:1:10",
          },
        ],
        calls: [
          "dynamic/stable.custom:stable -> api.ts:area @dynamic/stable.custom:2:35",
          "neighbor.ts:neighbor -> decoy.ts:area @neighbor.ts:2:37",
        ],
        renames: [
          "not_found",
          { safe: false, sites: ["api.ts:1:17", "dynamic/stable.custom:1:10"] },
          { safe: false, sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
        ],
      };

      it("keeps both importer sites and the same-named controls with a cold build's answers when the file leaves, and when the rule goes", async () => {
        const root = await createProject(TRANSIENT_PROJECT, "untracked");
        const named = { additionalFiles: [path.join(root, TARGET)] };
        await buildProjectIndexIncremental(root, { ...MAPPED, ...named });

        // The rule still hides the file and no update names it now: it leaves the project without moving topology.
        clearMemoryCache();
        expect(await buildGraphDelta(root, MAPPED)).toStrictEqual({ changedFiles: [TARGET], added: [], removed: [] });
        expect(await reopenedAnswers(root, MAPPED, TRANSIENT_SITES)).toEqual(TARGET_DROPPED);

        // Named again, the file stays while the rule goes: discovery lists it, so nothing moved and the graph is as held.
        await buildProjectIndexIncremental(root, { ...MAPPED, ...named });
        await fsp.rm(path.join(root, "override/.gitignore"));
        clearMemoryCache();
        expect(await buildGraphDelta(root, MAPPED)).toStrictEqual({ changedFiles: [], added: [], removed: [] });
        expect(await reopenedAnswers(root, MAPPED, TRANSIENT_SITES)).toEqual(TARGET_LISTED);
      });
    });

    it.each([".custom", ".ts"] as const)(
      "uses only the update's existence and metadata checks for an indexed untracked caller (%s)",
      async (extension) => {
        const root = await createProject({ "main.ts": "export const main = 1;\n" }, "tracked");
        const caller = `known${extension}`;
        await writeFiles(root, { [caller]: "export function area() { return 1; }\n" });
        await buildProjectIndexIncremental(root, MAPPED);
        clearMemoryCache();
        const access = vi.spyOn(fsp, "access");
        const stat = vi.spyOn(fsp, "stat");
        const lstat = vi.spyOn(fsp, "lstat");
        const askedAbout = (calls: ReadonlyArray<readonly unknown[]>): number =>
          calls.filter(([file]) => String(file).endsWith(caller)).length;

        try {
          expect(await buildGraphDelta(root, MAPPED)).toStrictEqual({ changedFiles: [], added: [], removed: [] });

          // The delta must not repeat a discovery/signature pass that the update already made.
          expect(askedAbout(access.mock.calls)).toBe(1);
          expect(askedAbout(stat.mock.calls) + askedAbout(lstat.mock.calls)).toBe(1);
        } finally {
          access.mockRestore();
          stat.mockRestore();
          lstat.mockRestore();
        }
      },
    );

    describe("when a caller named two of them while an ignore file hid them", () => {
      const RETAINED = "hidden/retained.custom";
      const DROPPED = "hidden/dropped.custom";
      const LIVE = "dynamic/caller.custom";
      const call = (module: string, name: string): string =>
        `import { area as calc } from "${module}";\nexport function ${name}() { return calc(); }\n`;
      const TRACKED_FILES = {
        "api.ts": "export function area() { return 1; }\n",
        "decoy.ts": "export function area() { return 2; }\n",
        "near.ts": 'import { area } from "./decoy";\nexport function near() { return area(); }\n',
        "retained.ts": call(`./${RETAINED}`, "retained"),
        "dropped.ts": call(`./${DROPPED}`, "dropped"),
      };
      const UNTRACKED_FILES = {
        [RETAINED]: "export function area() { return 10; }\n",
        [DROPPED]: 'import { area as leaf } from "../api";\nexport function area() { return leaf(); }\n',
        [LIVE]: call("../api", "dynamic"),
        // The ignore file hides its directory and itself, so the configuration hash does not change.
        "hidden/.gitignore": "*\n",
      };
      const ALL_FILES = [...Object.keys(TRACKED_FILES), RETAINED, DROPPED, LIVE];
      /** The importer of each hidden file, the live caller that the update edits, and the control with its own `area`. */
      const RETENTION_SITES = {
        uses: [
          { file: "retained.ts", line: 2, token: "calc" },
          { file: "dropped.ts", line: 2, token: "calc" },
          { file: LIVE, line: 2, token: "calc" },
          { file: "near.ts", line: 2, token: "area" },
        ],
        declarations: [
          { file: RETAINED, line: 1, token: "area" },
          { file: DROPPED, line: 2, token: "area" },
          { file: "api.ts", line: 1, token: "area" },
          { file: "decoy.ts", line: 1, token: "area" },
        ],
        rename: true,
      } satisfies ProbeSites;
      const droppedImportDoubt = { coverage: "partial", unaccountedOccurrence: "dropped.ts:1:10" };
      /** The answers while the project keeps the retained file only: the importer of the dropped one resolves to nothing. */
      const ONE_KEPT: ProbedAnswers = {
        gotos: ["hidden/retained.custom:1:17", "not_found", "decoy.ts:1:17", "decoy.ts:1:17"],
        references: [
          {
            ...droppedImportDoubt,
            sites: ["hidden/retained.custom:1:17", "retained.ts:1:10", "retained.ts:1:18", "retained.ts:2:37"],
          },
          "not_found",
          { ...droppedImportDoubt, sites: ["api.ts:1:17"] },
          {
            ...droppedImportDoubt,
            sites: [
              "decoy.ts:1:17",
              "dynamic/caller.custom:1:10",
              "dynamic/caller.custom:1:18",
              "dynamic/caller.custom:2:36",
              "near.ts:1:10",
              "near.ts:2:33",
            ],
          },
        ],
        calls: [
          "dynamic/caller.custom:dynamic -> decoy.ts:area @dynamic/caller.custom:2:36",
          "near.ts:near -> decoy.ts:area @near.ts:2:33",
          "retained.ts:retained -> hidden/retained.custom:area @retained.ts:2:37",
        ],
        renames: [
          { safe: false, sites: ["hidden/retained.custom:1:17", "retained.ts:1:10"] },
          "not_found",
          { safe: false, sites: ["api.ts:1:17"] },
          { safe: false, sites: ["decoy.ts:1:17", "dynamic/caller.custom:1:10", "near.ts:1:10", "near.ts:2:33"] },
        ],
      };
      /** The files of the project while it keeps the retained file only. */
      const ONE_KEPT_FILES = [
        "api.ts",
        "decoy.ts",
        "dropped.ts",
        "dynamic/caller.custom",
        "hidden/retained.custom",
        "near.ts",
        "retained.ts",
      ];
      /**
       * The file edges while the project keeps the retained file only. The import in `dropped.ts` still names the file that
       * left the project, so that physical edge stays; the edge from the dropped file to `api.ts` goes with the file.
       */
      const ONE_KEPT_EDGES = sorted([
        { from: "dropped.ts", to: { type: "file", path: DROPPED }, raw: `./${DROPPED}` },
        { from: LIVE, to: { type: "file", path: "decoy.ts" }, raw: "../decoy" },
        { from: "near.ts", to: { type: "file", path: "decoy.ts" }, raw: "./decoy" },
        { from: "retained.ts", to: { type: "file", path: RETAINED }, raw: `./${RETAINED}` },
      ]);
      /** The answers while the project keeps both files. */
      const BOTH_KEPT: ProbedAnswers = {
        gotos: ["hidden/retained.custom:1:17", "hidden/dropped.custom:2:17", "decoy.ts:1:17", "decoy.ts:1:17"],
        references: [
          {
            coverage: "complete",
            sites: ["hidden/retained.custom:1:17", "retained.ts:1:10", "retained.ts:1:18", "retained.ts:2:37"],
          },
          {
            // The identically spelled import is from api.ts, not the export declared in this file.
            coverage: "complete",
            sites: ["dropped.ts:1:10", "dropped.ts:1:18", "dropped.ts:2:36", "hidden/dropped.custom:2:17"],
          },
          {
            coverage: "complete",
            sites: [
              "api.ts:1:17",
              "hidden/dropped.custom:1:10",
              "hidden/dropped.custom:1:18",
              "hidden/dropped.custom:2:33",
            ],
          },
          {
            coverage: "complete",
            sites: [
              "decoy.ts:1:17",
              "dynamic/caller.custom:1:10",
              "dynamic/caller.custom:1:18",
              "dynamic/caller.custom:2:36",
              "near.ts:1:10",
              "near.ts:2:33",
            ],
          },
        ],
        calls: [
          "dropped.ts:dropped -> hidden/dropped.custom:area @dropped.ts:2:36",
          "dynamic/caller.custom:dynamic -> decoy.ts:area @dynamic/caller.custom:2:36",
          "hidden/dropped.custom:area -> api.ts:area @hidden/dropped.custom:2:33",
          "near.ts:near -> decoy.ts:area @near.ts:2:33",
          "retained.ts:retained -> hidden/retained.custom:area @retained.ts:2:37",
        ],
        renames: [
          { safe: true, sites: ["hidden/retained.custom:1:17", "retained.ts:1:10"] },
          { safe: true, sites: ["dropped.ts:1:10", "hidden/dropped.custom:2:17"] },
          { safe: true, sites: ["api.ts:1:17", "hidden/dropped.custom:1:10"] },
          { safe: true, sites: ["decoy.ts:1:17", "dynamic/caller.custom:1:10", "near.ts:1:10", "near.ts:2:33"] },
        ],
      };

      /** A tracked project whose two hidden files an earlier update indexed because a caller named them. */
      async function namedProject(): Promise<{ root: string; held: Edge[] }> {
        const root = await createProject(TRACKED_FILES, "tracked");
        await writeFiles(root, UNTRACKED_FILES);
        const first = await buildProjectIndexIncremental(root, {
          ...MAPPED,
          additionalFiles: [RETAINED, DROPPED].map((file) => path.join(root, file)),
        });
        return { root, held: edgesOf(root, first) };
      }

      /** A cold build of exactly `files`, which lists a hidden file because it is named. */
      async function coldBuildOf(root: string, files: readonly string[]): Promise<ProjectIndex> {
        return await buildProjectIndexFromFiles(
          root,
          files.map((file) => path.join(root, file)),
          { ...MAPPED, cache: "off" },
        );
      }

      it("says to reload the graph when the files override keeps one of the two files, and a reopened index equals a cold build of the files that remain", async () => {
        const { root } = await namedProject();
        await writeFiles(root, { [LIVE]: call("../decoy", "dynamic") });
        const request = { ...MAPPED, files: [path.join(root, RETAINED)] };

        // The update drops `hidden/dropped.custom` and its edge to `api.ts`, which no list of added and removed edges names.
        clearMemoryCache();
        expect(await buildGraphDelta(root, request)).toStrictEqual({ changedFiles: [RETAINED], ...RELOAD });

        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, request);
        const cold = await coldBuildOf(
          root,
          ALL_FILES.filter((file) => file !== DROPPED),
        );
        // The dropped file is no member any more. The import in `dropped.ts` still names it, so that physical edge stays and
        // only the symbol call through the import is removed, as the answers below show.
        expect(filesOf(root, reopened)).toEqual(filesOf(root, cold));
        expect(filesOf(root, reopened)).toEqual(ONE_KEPT_FILES);
        expect(edgesOf(root, reopened)).toEqual(edgesOf(root, cold));
        expect(edgesOf(root, reopened)).toEqual(ONE_KEPT_EDGES);
        const answers = await probeAnswers(root, await snapshotOf(root, reopened), RETENTION_SITES);
        expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, cold), RETENTION_SITES));
        expect(answers).toEqual(ONE_KEPT);
      });

      it("lists the exact edges, and sets no flag, when the files override keeps both files", async () => {
        const { root, held } = await namedProject();
        await writeFiles(root, { [LIVE]: call("../decoy", "dynamic") });
        const request = { ...MAPPED, files: [LIVE, RETAINED, DROPPED].map((file) => path.join(root, file)) };

        clearMemoryCache();
        const delta = await buildGraphDelta(root, request);

        expect(delta).toStrictEqual({
          changedFiles: [LIVE, DROPPED, RETAINED],
          added: [{ from: LIVE, to: { type: "file", path: "decoy.ts" }, raw: "../decoy" }],
          removed: [{ from: LIVE, to: { type: "file", path: "api.ts" }, raw: "../api" }],
        });
        const cold = await coldBuildOf(root, ALL_FILES);
        expect(applyDelta(held, delta)).toEqual(edgesOf(root, cold));
        clearMemoryCache();
        const reopened = await buildProjectIndexIncremental(root, request);
        expect(filesOf(root, reopened)).toEqual([...ALL_FILES].sort());
        expect(filesOf(root, reopened)).toEqual(filesOf(root, cold));
        expect(edgesOf(root, reopened)).toEqual(edgesOf(root, cold));
        const answers = await probeAnswers(root, await snapshotOf(root, reopened), RETENTION_SITES);
        expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, cold), RETENTION_SITES));
        expect(answers).toEqual(BOTH_KEPT);
      });
    });
  });

  describe("a manifest that decides how the files below it resolve", () => {
    const composer = (prefix: string, directory: string): string =>
      `${JSON.stringify({ autoload: { "psr-4": { [`${prefix}\\`]: directory } } })}\n`;
    const COMPOSER_FILES = {
      "composer.json": composer("App", "src/"),
      "src/Models/User.php": "<?php\nnamespace App\\Models;\nclass User {}\n",
      "public/index.php": "<?php\nuse App\\Models\\User;\n$u = new User();\n",
      "lib/composer.json": composer("Lib", "classes/"),
      "lib/classes/Util.php": "<?php\nnamespace Lib;\nclass Util {}\n",
      "lib/main.php": "<?php\nuse Lib\\Util;\n$u = new Util();\n",
    };
    const LIB_EDGE: Edge = {
      from: "lib/main.php",
      to: { type: "file", path: "lib/classes/Util.php" },
      raw: "Lib\\Util",
    };
    const goMod = (module: string): string => `module ${module}\n\ngo 1.21\n`;
    const GO_FILES = {
      "go.mod": goMod("example.com/app"),
      "main.go": 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Run() }\n',
      "util/a.go": "package util\n\nfunc Run() {}\n",
      "tools/go.mod": goMod("example.com/tools"),
      "tools/t.go": 'package tools\n\nimport "example.com/tools/inner"\n\nfunc T() { inner.I() }\n',
      "tools/inner/i.go": "package inner\n\nfunc I() {}\n",
    };

    it.each(["tracked", "untracked", "no git"] as const)(
      "patches unchanged importers when a nested composer.json is deleted, restored, or edited, %s",
      async (discovery) => {
        const root = await createProject(COMPOSER_FILES, discovery);
        const caller = await follow(root);
        expect(caller.held()).toContainEqual(LIB_EDGE);

        const changedFiles = ["lib/composer.json", "lib/main.php"];
        const external: Edge = { ...LIB_EDGE, to: { type: "external", name: LIB_EDGE.raw } };
        expect(await caller.step(() => fsp.rm(path.join(root, "lib/composer.json")))).toStrictEqual({
          changedFiles,
          added: [external],
          removed: [LIB_EDGE],
        });
        expect(caller.held()).not.toContainEqual(LIB_EDGE);
        const restore = () => writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
        expect(await caller.step(restore)).toStrictEqual({ changedFiles, added: [LIB_EDGE], removed: [external] });
        expect(caller.held()).toContainEqual(LIB_EDGE);
        const remap = () => writeFiles(root, { "lib/composer.json": composer("Lib", "other/") });
        expect(await caller.step(remap)).toStrictEqual({ changedFiles, added: [external], removed: [LIB_EDGE] });
        expect(caller.held()).not.toContainEqual(LIB_EDGE);

        // An edit of a file below it names that file's edges again.
        const edit = await caller.step(() => writeFiles(root, { "lib/main.php": "<?php\nuse Lib\\Other;\n" }));
        expect(edit.requiresFullGraph).toBeUndefined();
        expect(edit.changedFiles).toEqual(["lib/main.php"]);
      },
    );

    it("patches the edges of a Maven build file deletion and restoration, but not a body edit", async () => {
      useTypeScriptEngine("detailed graph units");
      const root = await createProject(
        {
          "mod-a/pom.xml": "<project/>\n",
          "mod-a/src/main/java/com/acme/a/Use.java":
            "package com.acme.a;\nimport com.acme.a.*;\npublic class Use { Beta b; }\n",
          "mod-b/pom.xml": "<project/>\n",
          "mod-b/src/main/java/com/acme/a/Beta.java": "package com.acme.a;\npublic class Beta {}\n",
        },
        "tracked",
      );
      const caller = await follow(root);

      // Resolution reads which directory holds a build file, not what the file says.
      const edit = () => writeFiles(root, { "mod-a/pom.xml": "<project><!-- edited --></project>\n" });
      expect(await caller.step(edit)).toStrictEqual({ changedFiles: ["mod-a/pom.xml"], added: [], removed: [] });
      // Without it, mod-a's files resolve among every file of the project, mod-b's included.
      const from = "mod-a/src/main/java/com/acme/a/Use.java";
      const edge: Edge = {
        from,
        to: { type: "file", path: "mod-b/src/main/java/com/acme/a/Beta.java" },
        raw: "com.acme.a",
      };
      const changedFiles = ["mod-a/pom.xml", from];
      expect(await caller.step(() => fsp.rm(path.join(root, "mod-a/pom.xml")))).toStrictEqual({
        changedFiles,
        added: [edge],
        removed: [],
      });
      expect(await caller.step(() => writeFiles(root, { "mod-a/pom.xml": "<project/>\n" }))).toStrictEqual({
        changedFiles,
        added: [],
        removed: [edge],
      });
    });

    it("patches unchanged Go importers when a nested go.mod renames its module", async () => {
      const root = await createProject(GO_FILES, "tracked");
      const caller = await follow(root);

      const remap = await caller.step(() => writeFiles(root, { "tools/go.mod": goMod("example.com/kit") }));
      const restored = await caller.step(() => writeFiles(root, { "tools/go.mod": goMod("example.com/tools") }));
      expect(remap.changedFiles).toEqual(["tools/go.mod", "tools/t.go"]);
      expect(remap.added).toEqual([
        {
          from: "tools/t.go",
          raw: "example.com/tools/inner",
          to: { type: "external", name: "example.com/tools/inner" },
        },
      ]);
      expect(restored).toStrictEqual({ changedFiles: remap.changedFiles, added: remap.removed, removed: remap.added });
      const edit = await caller.step(() =>
        writeFiles(root, { "util/a.go": "package util\n\nfunc Run() {}\n\nfunc B() {}\n" }),
      );
      expect(edit).toStrictEqual({ changedFiles: ["util/a.go"], added: [], removed: [] });
    });

    it.each(["only the manifest", "the manifest and reader"] as const)(
      "uses a Git range to bound a Go remap that names %s",
      async (selection) => {
        const root = await createProject(GO_FILES, "tracked");
        const caller = await follow(root);
        const namesReader = selection === "the manifest and reader";
        const delta = await caller.step(
          async () => {
            await writeFiles(root, { "tools/go.mod": goMod("example.com/kit") });
            if (namesReader)
              await writeFiles(root, { "tools/t.go": `${GO_FILES["tools/t.go"]}\n// range selects this file\n` });
            runGit(root, ["add", "-A", "tools"]);
            runGit(root, ["commit", "-qm", "remap"]);
            // The range names the importer even though the working tree matches the disk baseline.
            if (namesReader) await writeFiles(root, { "tools/t.go": GO_FILES["tools/t.go"] });
          },
          { gitBase: "HEAD~1", gitHead: "HEAD" },
        );
        if (namesReader) {
          expect(delta).toStrictEqual({
            changedFiles: ["tools/go.mod", "tools/t.go"],
            added: [externalEdge("tools/t.go", "example.com/tools/inner")],
            removed: [fileEdge("tools/t.go", "tools/inner/i.go", "example.com/tools/inner")],
          });
        } else {
          expect(delta).toStrictEqual({ changedFiles: ["tools/go.mod"], ...RELOAD });
        }
      },
    );

    it("patches an untracked mapped importer of a nested composer.json", async () => {
      const mapped = { ...SETTINGS, languageExtensions: { ".inc": "php" } } as const satisfies BuildOptions;
      const root = await createProject(COMPOSER_FILES, "tracked");
      await writeFiles(root, { "lib/helper.inc": "<?php\nuse Lib\\Util;\n$h = new Util();\n" });
      const helperEdge: Edge = { ...LIB_EDGE, from: "lib/helper.inc" };
      const caller = await follow(root, mapped);
      expect(caller.held()).toContainEqual(helperEdge);

      const remap = () => writeFiles(root, { "lib/composer.json": composer("Lib", "other/") });
      const changed = await caller.step(remap);
      expect(changed.removed).toEqual([helperEdge, LIB_EDGE]);
      expect(changed.requiresFullGraph).toBeUndefined();
      expect(caller.held()).not.toContainEqual(helperEdge);
      const restore = () => writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
      expect(await caller.step(restore)).toStrictEqual({
        changedFiles: changed.changedFiles,
        added: changed.removed,
        removed: changed.added,
      });
      expect(caller.held()).toContainEqual(helperEdge);
    });

    it("patches a nested composer.json remap together with an ignore edit", async () => {
      const root = await createProject(COMPOSER_FILES, "tracked");
      const caller = await follow(root);

      const both = () =>
        writeFiles(root, { "lib/composer.json": composer("Lib", "other/"), ".gitignore": "src/Models/\n" });
      const changed = await caller.step(both);
      expect(changed.removed).toEqual([LIB_EDGE]);
      expect(changed.requiresFullGraph).toBeUndefined();
      expect(caller.held()).not.toContainEqual(LIB_EDGE);
      const undo = async () => {
        await writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
        await fsp.rm(path.join(root, ".gitignore"));
      };
      expect((await caller.step(undo)).added).toEqual([LIB_EDGE]);
      expect(caller.held()).toContainEqual(LIB_EDGE);
    });

    it.each(["tracked", "no git"] as const)(
      "patches or reloads a Go workspace when its sibling module changes, %s",
      async (discovery) => {
        const manifest = "shared/go.mod";
        const importer = "ws/main.go";
        const specifier = "example.com/shared/calc";
        const definition = "shared/calc/add.go";
        const content = goMod("example.com/shared");
        const root = await createProject(
          {
            "ws/go.work": "go 1.21\n\nuse ../shared\n",
            [importer]: `package main\n\nimport "${specifier}"\n\nfunc Run() int { return calc.Add() }\n`,
            [manifest]: content,
            [definition]: "package calc\n\nfunc Add() int { return 1 }\n",
          },
          discovery,
        );
        const caller = await follow(root);
        const bound = fileEdge(importer, definition, specifier);
        expect(caller.held()).toContainEqual(bound);

        await caller.step(() => writeFiles(root, { [manifest]: goMod("example.com/renamed") }));
        expect(caller.held()).toContainEqual(externalEdge(importer, specifier));
        await caller.step(() => writeFiles(root, { [manifest]: content }));
        expect(caller.held()).toContainEqual(bound);

        const selection = { files: [path.join(root, manifest)] };
        await caller.step(() => fsp.rm(path.join(root, manifest)), selection);
        expect(caller.held()).toContainEqual(externalEdge(importer, specifier));
        await caller.step(() => writeFiles(root, { [manifest]: content }), selection);
        expect(caller.held()).toContainEqual(bound);
      },
    );

    it("reports edge changes only for go.mod files used by the workspace", async () => {
      const root = await createProject({ ...GO_FILES, "go.work": "go 1.21\n\nuse .\n" }, "tracked");
      const caller = await follow(root);
      const rename = (module: string) => () => writeFiles(root, { "tools/go.mod": goMod(module) });

      // The unused manifest changes, but none of the published edges change.
      const manifestOnly = { changedFiles: ["tools/go.mod"], added: [], removed: [] };
      expect(await caller.step(rename("example.com/kit"))).toStrictEqual(manifestOnly);
      expect(await caller.step(rename("example.com/tools"))).toStrictEqual(manifestOnly);
      const useBoth = () => writeFiles(root, { "go.work": "go 1.21\n\nuse (\n\t.\n\t./tools\n)\n" });
      expect((await caller.step(useBoth)).changedFiles).toContain("tools/t.go");
      const moved = await caller.step(rename("example.com/kit"));
      expect(moved.removed).toContainEqual({
        from: "tools/t.go",
        to: { type: "file", path: "tools/inner/i.go" },
        raw: "example.com/tools/inner",
      });
      expect(await caller.step(rename("example.com/tools"))).toStrictEqual({
        changedFiles: moved.changedFiles,
        added: moved.removed,
        removed: moved.added,
      });
    });

    it("lists no edges when a caller names a manifest that did not change", async () => {
      const php = await createProject(COMPOSER_FILES, "tracked");
      const composerCaller = await follow(php);
      expect(await composerCaller.step(unchanged, { files: [path.join(php, "lib/composer.json")] })).toStrictEqual({
        changedFiles: ["lib/composer.json"],
        added: [],
        removed: [],
      });
      const go = await createProject(GO_FILES, "tracked");
      const goCaller = await follow(go);
      expect(await goCaller.step(unchanged, { files: [path.join(go, "tools/go.mod")] })).toStrictEqual({
        changedFiles: ["tools/go.mod"],
        added: [],
        removed: [],
      });
      // Without Git and with `cacheStrict: false`, the manifest records only its stat, which did not change either.
      const plain = await createProject(COMPOSER_FILES, "no git");
      const plainCaller = await follow(plain, { ...SETTINGS, cacheStrict: false });
      expect(await plainCaller.step(unchanged, { files: [path.join(plain, "lib/composer.json")] })).toStrictEqual({
        changedFiles: ["lib/composer.json"],
        added: [],
        removed: [],
      });
    });

    describe("when one update remaps the composer.json that two mapped importers read", () => {
      // An unfiltered delta includes both mapped importers. A bounded delta needs to name both edge owners.
      const mapped = { ...SETTINGS, languageExtensions: { ".inc": "php" } } as const satisfies BuildOptions;
      const importer = (namespace: string): string =>
        `<?php\nnamespace ${namespace};\nuse Lib\\Gadget;\nfunction create() { return new Gadget(); }\n`;
      const IMPORTERS: Readonly<Record<string, string>> = {
        "ws/first.inc": importer("First"),
        "ws/second.inc": importer("Second"),
      };
      const FILES = {
        "ws/composer.json": composer("Lib", "../targets/old/"),
        ...IMPORTERS,
        "targets/old/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget {}\n",
        "targets/new/Gadget.php": "<?php\nnamespace Lib;\nclass Gadget {}\n",
      };
      const edgesTo = (target: string): Edge[] =>
        Object.keys(IMPORTERS).map((from) => ({
          from,
          to: { type: "file", path: `targets/${target}/Gadget.php` },
          raw: "Lib\\Gadget",
        }));
      const CASES = (["tracked", "no git"] as const).flatMap((discovery) =>
        ([2, 1] as const).flatMap((count) => (["path", "edit"] as const).map((by) => ({ discovery, count, by }))),
      );

      it.each(CASES)("names $count of them by $by, $discovery", async ({ discovery, count, by }) => {
        const root = await createProject(FILES, discovery);
        const caller = await follow(root, mapped);
        expect(caller.held()).toEqual(expect.arrayContaining(edgesTo("old")));
        const named = Object.keys(IMPORTERS).slice(0, count);
        const remap = async () => {
          await writeFiles(root, { "ws/composer.json": composer("Lib", "../targets/new/") });
          if (by !== "edit") return;
          await writeFiles(root, Object.fromEntries(named.map((file) => [file, `${IMPORTERS[file]}// edited\n`])));
        };
        const files = by === "path" ? { files: named.map((file) => path.join(root, file)) } : {};
        const delta = await caller.step(remap, files);
        expect(caller.held()).toEqual(expect.arrayContaining(edgesTo("new")));
        const changedFiles = by === "path" ? named : ["ws/composer.json", ...Object.keys(IMPORTERS)];
        if (by === "edit" || count === Object.keys(IMPORTERS).length) {
          expect(delta).toStrictEqual({ changedFiles, added: edgesTo("new"), removed: edgesTo("old") });
        } else {
          expect(delta).toStrictEqual({ changedFiles, ...RELOAD });
        }
      });
    });

    describe("a named composer.json remapped without a change to its size or modification time", () => {
      const STAMP = 1_700_000_000;
      const MANIFEST = "nested/composer.json";
      const importer = (namespace: string): string =>
        `<?php\nnamespace ${namespace};\nuse Lib\\Gadget as LocalGadget;\n` +
        "function view() { return LocalGadget::ping(); }\nfunction create() { return new LocalGadget(); }\n";
      const gadget = (value: number): string =>
        `<?php\nnamespace Lib;\nclass Gadget { public static function ping(): int { return ${value}; } }\n`;
      const IMPORTERS = ["nested/one.inc", "nested/two.inc"];
      const FILES = {
        [MANIFEST]: composer("Lib", "../old/"),
        "nested/one.inc": importer("One"),
        "nested/two.inc": importer("Two"),
        "old/Gadget.php": gadget(1),
        "new/Gadget.php": gadget(2),
      };
      const SITES: ProbeSites = {
        uses: IMPORTERS.flatMap((file) => [
          { file, line: 4, token: "ping" },
          { file, line: 5, token: "LocalGadget" },
        ]),
        declarations: ["old/Gadget.php", "new/Gadget.php"].flatMap((file) => [
          { file, line: 3, token: "ping" },
          { file, line: 3, token: "Gadget" },
        ]),
        rename: false,
      };
      const edgesTo = (target: string): Edge[] =>
        IMPORTERS.map((from) => ({ from, to: { type: "file", path: `${target}/Gadget.php` }, raw: "Lib\\Gadget" }));
      /** A project whose files were last modified at `STAMP`, as an edit that keeps the manifest's stat restores it. */
      async function stampedProject(): Promise<string> {
        const root = await createProject(FILES, "no git");
        for (const file of Object.keys(FILES)) await fsp.utimes(path.join(root, file), STAMP, STAMP);
        return root;
      }
      const rewrite = (root: string, directory: string) => async () => {
        const manifest = path.join(root, MANIFEST);
        await fsp.writeFile(manifest, composer("Lib", directory));
        await fsp.utimes(manifest, STAMP, STAMP);
      };

      it("says to reload the graph once strict signatures show it, and a later process binds only the new target", async () => {
        // Strict signatures hold the content hash, which shows the edit that keeps the manifest's stat.
        const settings = { ...SETTINGS, cacheStrict: true, languageExtensions: { ".inc": "php" } } as const;
        const root = await stampedProject();
        const caller = await follow(root, settings);
        expect(caller.held()).toEqual(expect.arrayContaining(edgesTo("old")));
        const named = { files: [path.join(root, MANIFEST)] };
        expect(await caller.step(rewrite(root, "../new/"), named)).toStrictEqual({
          changedFiles: [MANIFEST],
          ...RELOAD,
        });
        expect(caller.held()).toEqual(expect.arrayContaining(edgesTo("new")));
        expect(caller.held()).not.toEqual(expect.arrayContaining([edgesTo("old")[0]]));
        const answers = await reopenedAnswers(root, settings, SITES);
        expect(answers.gotos).toEqual(IMPORTERS.flatMap(() => ["new/Gadget.php:3:39", "new/Gadget.php:3:7"]));
        // The old class keeps only its own declarations.
        expect(answers.references.slice(0, 2)).toEqual([
          { coverage: "complete", sites: ["old/Gadget.php:3:39"] },
          { coverage: "complete", sites: ["old/Gadget.php:3:7"] },
        ]);
      });

      it("lists no edges, and keeps the old target, when strict signatures show the named bytes unchanged", async () => {
        const settings = { ...SETTINGS, cacheStrict: true, languageExtensions: { ".inc": "php" } } as const;
        const root = await stampedProject();
        const caller = await follow(root, settings);
        const named = { files: [path.join(root, MANIFEST)] };
        expect(await caller.step(rewrite(root, "../old/"), named)).toStrictEqual({
          changedFiles: [MANIFEST],
          added: [],
          removed: [],
        });
        expect(caller.held()).toEqual(expect.arrayContaining(edgesTo("old")));
        const answers = await reopenedAnswers(root, settings, SITES);
        expect(answers.gotos).toEqual(IMPORTERS.flatMap(() => ["old/Gadget.php:3:39", "old/Gadget.php:3:7"]));
      });
    });

    describe("CLI glob selection", () => {
      const CLI_FILES = {
        "lib/composer.json": composer("Lib", "src/"),
        "lib/src/Thing.php": "<?php\nnamespace Lib;\nclass Thing { static function ping() { return 1; } }\n",
        "lib/read.php": "<?php\nuse Lib\\Thing;\nfunction read() { return Thing::ping(); }\n",
        "outside.php": "<?php\nfunction outside() { return 1; }\n",
      };

      /** Runs `command` against the disk cache in `cacheDir`, with its output and the files it extracted again. */
      async function cli(
        root: string,
        cacheDir: string,
        command: string,
        ...flags: string[]
      ): Promise<{ stdout: string; extracted: string[] }> {
        const prepared = vi.spyOn(buildWorkers, "prepareFileContextForBuild");
        try {
          const args = ["--root", root, "--cache", "disk", "--cache-dir", cacheDir, "--threads", "1", "--json"];
          const result = await captureCli([command, ...args, ...flags]);
          expect(result.exitCode, result.stderr).toBeUndefined();
          const extracted = prepared.mock.calls.map(([file]) => normalizePath(path.relative(root, String(file))));
          return { stdout: result.stdout, extracted: extracted.sort() };
        } finally {
          prepared.mockRestore();
        }
      }

      it("extracts again only what changed in a project without Git", async () => {
        useTypeScriptEngine("file edge collector");
        const root = await createProject(CLI_FILES, "no git");
        const cacheDir = await roots.create("dg-graph-delta-cli-cache-");
        const extracted = async (...flags: string[]): Promise<string[]> =>
          (await cli(root, cacheDir, "graph-delta", ...flags)).extracted;
        await cli(root, cacheDir, "index");
        expect(await extracted()).toEqual([]);
        await writeFiles(root, { "outside.php": "<?php\nfunction outside() { return 42; }\n" });
        expect(await extracted()).toEqual(["outside.php"]);
        // Named through an include glob, the manifest, whose recorded stat did not change, binds nothing again.
        expect(await extracted("--include-glob", "lib/composer.json")).toEqual([]);
      });

      it("lists the edges a remap moves, and says to reload when the run names only the manifest", async () => {
        const importer = (namespace: string): string =>
          `<?php\nnamespace ${namespace};\nuse Lib\\Gadget;\nfunction run() { return Gadget::ping(); }\n`;
        const gadget = (value: number): string =>
          `<?php\nnamespace Lib;\nclass Gadget { static function ping() { return ${value}; } }\n`;
        const FILES = {
          "nested/composer.json": composer("Lib", "../old/"),
          "nested/first.php": importer("First"),
          "nested/second.php": importer("Second"),
          "old/Gadget.php": gadget(1),
          "new/Gadget.php": gadget(2),
          // A decoy whose own composer.json maps the same prefix to its own class.
          "solo/composer.json": composer("Lib", "src/"),
          "solo/src/Gadget.php": gadget(3),
          "solo/view.php": importer("Solo"),
        };
        const edgesTo = (target: string): Edge[] =>
          ["nested/first.php", "nested/second.php"].map((from) => ({
            from,
            to: { type: "file", path: `${target}/Gadget.php` },
            raw: "Lib\\Gadget",
          }));
        const decoyEdge: Edge = {
          from: "solo/view.php",
          to: { type: "file", path: "solo/src/Gadget.php" },
          raw: "Lib\\Gadget",
        };
        const root = await createProject(FILES, "no git");
        const cacheDir = await roots.create("dg-graph-delta-cli-cache-");
        const delta = async (...flags: string[]): Promise<GraphDeltaReport> =>
          JSON.parse((await cli(root, cacheDir, "graph-delta", ...flags)).stdout);
        /** Points the nested manifest at `directory`, with a modification time its recorded stat does not have. */
        const remap = async (directory: string, modified: number): Promise<void> => {
          const manifest = path.join(root, "nested/composer.json");
          await fsp.writeFile(manifest, composer("Lib", directory));
          await fsp.utimes(manifest, modified, modified);
        };
        await cli(root, cacheDir, "index");
        const held = await coldEdges(root);
        expect(held).toEqual(expect.arrayContaining([...edgesTo("old"), decoyEdge]));
        // The unfiltered run lists the changed manifest and both affected importers, not the decoy files.
        await remap("../new/", 1_700_000_060);
        const full = await delta();
        expect(full).toStrictEqual({
          changedFiles: ["nested/composer.json", "nested/first.php", "nested/second.php"],
          added: edgesTo("new"),
          removed: edgesTo("old"),
        });
        expect(applyDelta(held, full)).toEqual(await coldEdges(root));
        // Named alone, the manifest moves edges of files the run does not name, so the caller must load the graph again.
        await remap("../old/", 1_700_000_120);
        expect(await delta("--include-glob", "nested/composer.json")).toStrictEqual({
          changedFiles: ["nested/composer.json"],
          ...RELOAD,
        });
      });
    });

    describe("when the same update deletes a file that the governed importer also imports", () => {
      it.each(["tracked", "no git"] as const)(
        "patches both changed edges after a go.mod edit, %s",
        async (discovery) => {
          const replaced = (keep: string): string =>
            `${goMod("example.com/cmd")}\nrequire example.com/keep v0.0.0\nrequire example.com/drop v0.0.0\n` +
            `replace example.com/keep => ../shared/${keep}\nreplace example.com/drop => ../shared/drop\n`;
          const root = await createProject(
            {
              "cmd/go.mod": replaced("keep"),
              "cmd/main.go":
                'package main\n\nimport (\n  "example.com/keep"\n  "example.com/drop"\n)\n\nfunc main() { keep.Run(); drop.Run() }\n',
              "shared/keep/go.mod": goMod("example.com/keep"),
              "shared/keep/k.go": "package keep\n\nfunc Run() {}\n",
              "shared/alt/go.mod": goMod("example.com/keep"),
              "shared/alt/k.go": "package keep\n\nfunc Run() {}\n",
              "shared/drop/go.mod": goMod("example.com/drop"),
              "shared/drop/d.go": "package drop\n\nfunc Run() {}\n",
            },
            discovery,
          );
          const caller = await follow(root);
          const keepEdge: Edge = {
            from: "cmd/main.go",
            to: { type: "file", path: "shared/keep/k.go" },
            raw: "example.com/keep",
          };
          expect(caller.held()).toContainEqual(keepEdge);

          const both = async () => {
            await writeFiles(root, { "cmd/go.mod": replaced("alt") });
            await fsp.rm(path.join(root, "shared/drop/d.go"));
          };
          const delta = await caller.step(both);
          expect(delta.added).toHaveLength(2);
          expect(delta.removed).toHaveLength(2);
          expect(delta.requiresFullGraph).toBeUndefined();
          expect(caller.held()).toContainEqual({ ...keepEdge, to: { type: "file", path: "shared/alt/k.go" } });
        },
      );

      it.each(["tracked", "no git"] as const)(
        "patches the indirect edge after a composer.json remap, %s",
        async (discovery) => {
          const root = await createProject(
            {
              "lib/composer.json": composer("Shared", "../shared/src/"),
              "lib/example.php":
                "<?php\nnamespace Lib;\nuse Shared\\Thing;\nfunction example() { return new Thing(); }\n",
              "shared/src/Thing.php": "<?php\nnamespace Shared;\nclass Thing {}\n",
              "shared/alternate/Thing.php": "<?php\nnamespace Shared;\nclass Thing {}\n",
            },
            discovery,
          );
          const caller = await follow(root);
          const thingEdge: Edge = {
            from: "lib/example.php",
            to: { type: "file", path: "shared/src/Thing.php" },
            raw: "Shared\\Thing",
          };
          expect(caller.held()).toContainEqual(thingEdge);

          const both = async () => {
            await writeFiles(root, { "lib/composer.json": composer("Shared", "../shared/alternate/") });
            await fsp.rm(path.join(root, "shared/src/Thing.php"));
          };
          const delta = await caller.step(both);
          expect(delta.removed).toEqual([thingEdge]);
          expect(delta.requiresFullGraph).toBeUndefined();
          expect(caller.held()).toContainEqual({
            ...thingEdge,
            to: { type: "file", path: "shared/alternate/Thing.php" },
          });
        },
      );
    });
  });
});
