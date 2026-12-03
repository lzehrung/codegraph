import { afterEach, describe, it, expect, vi } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import { createAgentSession } from "../src/agent/session.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildGraphDelta,
} from "../src/index.js";
import { clearMemoryCache, type IndexManifest } from "../src/indexer/build-cache.js";
import * as buildCache from "../src/indexer/build-cache.js";
import * as buildWorkers from "../src/indexer/build-workers.js";
import { toRelativeEdge } from "../src/indexer/shared.js";
import { normalizePath } from "../src/util/paths.js";
import type { BuildOptions, GraphDeltaReport, IncrementalBuildOptions, ProjectIndex } from "../src/indexer/types.js";
import type { Edge } from "../src/types.js";
import { captureCli } from "./helpers/cli.js";
import { runGit } from "./helpers/git.js";
import { createTempProjectRoot, createTempRootRegistry, mkTmpDir } from "./helpers/filesystem.js";
import { MAPPED_EDITS, MAPPED_EXTENSIONS, writeMappedFile } from "./helpers/mapped-file-edits.js";
import {
  coldSnapshot,
  probeAnswers,
  snapshotOf,
  writeFiles,
  type ProbedAnswers,
  type ProbeSites,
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
  return path.join(root, ".codegraph", "cache", "index-v1", "manifest.json");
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

describe("Graph delta when the update discovers the project again", () => {
  const roots = createTempRootRegistry();
  afterEach(async () => {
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
    const removed = new Set(delta.removed.map((edge) => JSON.stringify(edge)));
    return sorted([...held.filter((edge) => !removed.has(JSON.stringify(edge))), ...delta.added]);
  }

  /** The project-relative paths of the files an index holds. */
  function filesOf(root: string, index: ProjectIndex): string[] {
    return [...index.byFile.values()].map((module) => normalizePath(path.relative(root, module.file))).sort();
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
    let held = edgesOf(root, await buildProjectIndexIncremental(root, { ...settings, ...named }));
    return {
      held: (): Edge[] => held,
      /**
       * Changes the project and takes a delta, the way an update after a restart does. The caller applies a delta, or loads
       * the graph again when the delta says it cannot be applied, and must then hold what a cold build holds.
       */
      async step(
        change: () => Promise<void>,
        options: Pick<IncrementalBuildOptions, "files"> = {},
      ): Promise<GraphDeltaReport> {
        await change();
        clearMemoryCache();
        const delta = await buildGraphDelta(root, { ...settings, ...options });
        if (delta.requiresFullGraph) {
          // The caller loads the graph again, from the disk cache that the delta build left.
          clearMemoryCache();
          held = edgesOf(root, await buildProjectIndexIncremental(root, settings));
        } else {
          held = applyDelta(held, delta);
        }
        expect(held).toEqual(await coldEdges(root, settings));
        return delta;
      },
    };
  }

  describe("an ignore file", () => {
    it("says to reload the graph when an ignore file inside an untracked directory hides a module", async () => {
      const root = await createProject(MODULES, "untracked");
      const caller = await follow(root);
      expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));

      // The ignore file hides its directory and itself, so the configuration hash stays the same: only Git's listing shows
      // that the module is gone, and `main.cpp` resolves to nothing without an edit.
      expect(await caller.step(() => writeFiles(root, { "dynamic/.gitignore": "*\n" }))).toStrictEqual({
        changedFiles: [],
        ...RELOAD,
      });
      expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));

      // The flag belongs to the update that discovered the project again: the next one lists edges as before.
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
        changedFiles: ["dynamic/shapes.cppm", "main.cpp"],
        added: [FILE_EDGE],
        removed: [EXTERNAL_EDGE],
      });
    });

    it("says to reload the graph when a root ignore rule hides a tracked module, when a negation shows it, and when a rule hides nothing", async () => {
      const root = await createProject(MODULES, "tracked");
      const caller = await follow(root);

      // The configuration changed, so every file may resolve differently, whether or not the rule hides a file.
      expect(await caller.step(() => writeFiles(root, { ".gitignore": "unrelated/\n" }))).toStrictEqual({
        changedFiles: [],
        ...RELOAD,
      });
      expect(await caller.step(() => writeFiles(root, { ".gitignore": "dynamic/shapes.cppm\n" }))).toStrictEqual({
        changedFiles: [],
        ...RELOAD,
      });
      expect(caller.held()).toEqual(sorted([EXTERNAL_EDGE, NEIGHBOR_EDGE]));
      expect(
        await caller.step(() => writeFiles(root, { ".gitignore": "dynamic/shapes.cppm\n!dynamic/shapes.cppm\n" })),
      ).toMatchObject(RELOAD);
      expect(caller.held()).toEqual(sorted([FILE_EDGE, NEIGHBOR_EDGE]));
    });
  });

  describe("edges that no manifest records", () => {
    const WORKSPACE = {
      "package.json": '{"name":"example-workspace","private":true,"workspaces":["packages/*"]}\n',
      "packages/app/package.json": '{"name":"app","dependencies":{"lib":"1.0.0"}}\n',
      "packages/lib/package.json": '{"name":"lib","version":"1.0.0"}\n',
      ".gitignore": "/packages/app/\n",
    };
    const PACKAGE_EDGE: Edge = {
      from: "packages/app/package.json",
      to: { type: "file", path: "packages/lib/package.json" },
      raw: "lib",
    };

    it("says to reload the graph when a rule shows a workspace package and when it hides it again", async () => {
      const root = await createProject(WORKSPACE, "no git");
      const caller = await follow(root);
      expect(caller.held()).toEqual([]);

      // The graph holds the dependency of one package on another; the manifest records no edge for either.
      expect(await caller.step(() => fsp.rm(path.join(root, ".gitignore")))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual([PACKAGE_EDGE]);
      expect(await caller.step(() => writeFiles(root, { ".gitignore": "/packages/app/\n" }))).toMatchObject(RELOAD);
      expect(caller.held()).toEqual([]);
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

    it("says to reload the graph when an import target is deleted in an update that also changes an ignore file", async () => {
      const root = await createProject(ANGULAR, "tracked");
      const caller = await follow(root);
      // The import, and the controller, the service and the template that the AngularJS directive names.
      expect(caller.held()).toHaveLength(4);

      const delta = await caller.step(async () => {
        await fsp.rm(path.join(root, `${ANGULAR_DIRECTORY}types.ts`));
        await writeFiles(root, { ".gitignore": "generated/\n" });
      });
      expect(delta).toStrictEqual({ changedFiles: [`${ANGULAR_DIRECTORY}types.ts`], ...RELOAD });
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

    it("reads the manifest as often as a delta that edits a file does", async () => {
      const root = await createProject(
        { "main.ts": 'import { lib } from "./lib";\nexport const main = lib;\n', "lib.ts": "export const lib = 1;\n" },
        "tracked",
      );
      await buildProjectIndexIncremental(root, SETTINGS);
      const manifestReads = async (change: () => Promise<void>): Promise<number> => {
        await change();
        clearMemoryCache();
        const reads = vi.spyOn(buildCache, "loadManifest");
        try {
          await buildGraphDelta(root, SETTINGS);
          return reads.mock.calls.length;
        } finally {
          reads.mockRestore();
        }
      };

      // An added file costs the delta the same manifest reads as an edit. A further read, to compare the edges of every
      // file, would grow with the project and not with the files the delta names.
      const edit = await manifestReads(() => writeFiles(root, { "lib.ts": "export const lib = 2;\n" }));
      const add = await manifestReads(() => writeFiles(root, { "extra.ts": "export const extra = 1;\n" }));
      expect(edit).toBeGreaterThan(0);
      expect(add).toBe(edit);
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

    it("says to reload the graph when an update that names nothing drops the file", async () => {
      const root = await hiddenProject();
      const caller = await follow(root, HIDING, naming(root));
      expect(caller.held()).toContainEqual(NAMED_EDGE);

      // The rule still hides the file and no caller names it now: the update drops it, and the edges it and its importer held.
      expect(await caller.step(async () => {})).toStrictEqual({ changedFiles: [], ...RELOAD });
      expect(caller.held()).not.toContainEqual(NAMED_EDGE);

      // The flag belongs to the update that dropped the file: the next one lists edges as before.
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

    it("says to reload the graph when no update names the file whose import changed", async () => {
      const root = await hiddenProject();
      await buildProjectIndexIncremental(root, { ...HIDING, ...naming(root) });
      await writeFiles(root, { "named.ts": 'import { other } from "./other";\nexport const named = other;\n' });

      // Nothing names the file now: the update drops it, and no edge of it can be listed.
      clearMemoryCache();
      expect(await buildGraphDelta(root, HIDING)).toMatchObject(RELOAD);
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

    it("says to reload the graph when a rule hides the caller, and lists its edge again when the rule goes", async () => {
      const root = await createProject(FILES, "tracked");
      const caller = await follow(root, MAPPED);
      await caller.step(() => writeFiles(root, NEW_FILES));

      expect(await caller.step(() => writeFiles(root, { "dynamic/.gitignore": "*\n" }))).toStrictEqual({
        changedFiles: [],
        ...RELOAD,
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
          "neighbor.ts:neighbor -> decoy.ts:area @neighbor.ts:2:37",
        ],
        renames: [
          "not_found",
          { safe: true, sites: ["api.ts:1:17", "dynamic/stable.custom:1:10"] },
          { safe: true, sites: ["decoy.ts:1:17", "neighbor.ts:1:10", "neighbor.ts:2:37"] },
        ],
      };

      it("keeps both importer sites and the same-named controls with a cold build's answers when the file leaves, and when the rule goes", async () => {
        const root = await createProject(TRANSIENT_PROJECT, "untracked");
        const named = { additionalFiles: [path.join(root, TARGET)] };
        await buildProjectIndexIncremental(root, { ...MAPPED, ...named });

        // The rule still hides the file and no update names it now: it leaves the project, and the delta says to reload.
        clearMemoryCache();
        expect(await buildGraphDelta(root, MAPPED)).toStrictEqual({ changedFiles: [], ...RELOAD });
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
      "asks the file system twice for the existence and twice for the stat of an indexed untracked caller (%s)",
      async (extension) => {
        const root = await createProject({ "main.ts": "export const main = 1;\n" }, "tracked");
        const caller = `known${extension}`;
        await writeFiles(root, { [caller]: "export function area() { return 1; }\n" });
        await buildProjectIndexIncremental(root, MAPPED);
        clearMemoryCache();
        const access = vi.spyOn(fsp, "access");
        const stat = vi.spyOn(fsp, "stat");
        const askedAbout = (calls: ReadonlyArray<readonly unknown[]>): number =>
          calls.filter(([file]) => String(file).endsWith(caller)).length;

        try {
          expect(await buildGraphDelta(root, MAPPED)).toStrictEqual({ changedFiles: [], added: [], removed: [] });

          // The delta and the build that it runs each check that the manifest member exists, and each read its stat once.
          // The build's one stat for an untracked file is the request that a mapped caller costs more than on main. A third
          // existence check, for a candidate that the delta's own partition found already, would cost every update one
          // request more for each such file.
          expect(askedAbout(access.mock.calls)).toBe(2);
          expect(askedAbout(stat.mock.calls)).toBe(2);
        } finally {
          access.mockRestore();
          stat.mockRestore();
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
      /** The answers while the project keeps the retained file only: the importer of the dropped one resolves to nothing. */
      const ONE_KEPT: ProbedAnswers = {
        gotos: ["hidden/retained.custom:1:17", "not_found", "decoy.ts:1:17", "decoy.ts:1:17"],
        references: [
          {
            coverage: "complete",
            sites: ["hidden/retained.custom:1:17", "retained.ts:1:10", "retained.ts:1:18", "retained.ts:2:37"],
          },
          "not_found",
          { coverage: "complete", sites: ["api.ts:1:17"] },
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
          "dynamic/caller.custom:dynamic -> decoy.ts:area @dynamic/caller.custom:2:36",
          "near.ts:near -> decoy.ts:area @near.ts:2:33",
          "retained.ts:retained -> hidden/retained.custom:area @retained.ts:2:37",
        ],
        renames: [
          { safe: true, sites: ["hidden/retained.custom:1:17", "retained.ts:1:10"] },
          "not_found",
          { safe: true, sites: ["api.ts:1:17"] },
          { safe: true, sites: ["decoy.ts:1:17", "dynamic/caller.custom:1:10", "near.ts:1:10", "near.ts:2:33"] },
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
        expect(await buildGraphDelta(root, request)).toStrictEqual({ changedFiles: [LIVE, RETAINED], ...RELOAD });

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
        const request = { ...MAPPED, files: [RETAINED, DROPPED].map((file) => path.join(root, file)) };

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
    const unchanged = (): Promise<void> => Promise.resolve();

    it.each(["tracked", "untracked", "no git"] as const)(
      "says to reload the graph when a nested composer.json is deleted, restored, or edited, %s",
      async (discovery) => {
        const root = await createProject(COMPOSER_FILES, discovery);
        const caller = await follow(root);
        expect(caller.held()).toContainEqual(LIB_EDGE);

        // `lib/main.php` resolves through the mapping without an edit of its own, so no list of edges can follow it.
        expect(await caller.step(() => fsp.rm(path.join(root, "lib/composer.json")))).toStrictEqual({
          changedFiles: ["lib/composer.json"],
          ...RELOAD,
        });
        expect(caller.held()).not.toContainEqual(LIB_EDGE);
        const restore = () => writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
        expect(await caller.step(restore)).toMatchObject(RELOAD);
        expect(caller.held()).toContainEqual(LIB_EDGE);
        const remap = () => writeFiles(root, { "lib/composer.json": composer("Lib", "other/") });
        expect(await caller.step(remap)).toMatchObject(RELOAD);
        expect(caller.held()).not.toContainEqual(LIB_EDGE);

        // An edit of a file below it names that file's edges again.
        const edit = await caller.step(() => writeFiles(root, { "lib/main.php": "<?php\nuse Lib\\Other;\n" }));
        expect(edit.requiresFullGraph).toBeUndefined();
        expect(edit.changedFiles).toEqual(["lib/main.php"]);
      },
    );

    it("lists the exact edges of a Maven build file edit, which moves none, and says to reload when the file goes or comes", async () => {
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
      expect(await caller.step(() => fsp.rm(path.join(root, "mod-a/pom.xml")))).toMatchObject(RELOAD);
      expect(await caller.step(() => writeFiles(root, { "mod-a/pom.xml": "<project/>\n" }))).toMatchObject(RELOAD);
    });

    it("says to reload the graph when a nested go.mod renames its module, and lists the edges of an edit elsewhere", async () => {
      const root = await createProject(GO_FILES, "tracked");
      const caller = await follow(root);

      expect(await caller.step(() => writeFiles(root, { "tools/go.mod": goMod("example.com/kit") }))).toMatchObject(
        RELOAD,
      );
      expect(await caller.step(() => writeFiles(root, { "tools/go.mod": goMod("example.com/tools") }))).toMatchObject(
        RELOAD,
      );
      const edit = await caller.step(() =>
        writeFiles(root, { "util/a.go": "package util\n\nfunc Run() {}\n\nfunc B() {}\n" }),
      );
      expect(edit).toStrictEqual({ changedFiles: ["util/a.go"], added: [], removed: [] });
    });

    it("says to reload the graph when a nested composer.json governs an untracked file with a mapped extension", async () => {
      const mapped = { ...SETTINGS, languageExtensions: { ".inc": "php" } } as const satisfies BuildOptions;
      const root = await createProject(COMPOSER_FILES, "tracked");
      await writeFiles(root, { "lib/helper.inc": "<?php\nuse Lib\\Util;\n$h = new Util();\n" });
      const helperEdge: Edge = { ...LIB_EDGE, from: "lib/helper.inc" };
      const caller = await follow(root, mapped);
      expect(caller.held()).toContainEqual(helperEdge);

      const remap = () => writeFiles(root, { "lib/composer.json": composer("Lib", "other/") });
      expect(await caller.step(remap)).toMatchObject(RELOAD);
      expect(caller.held()).not.toContainEqual(helperEdge);
      const restore = () => writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
      expect(await caller.step(restore)).toMatchObject(RELOAD);
      expect(caller.held()).toContainEqual(helperEdge);
    });

    it("says to reload the graph when one update changes a nested composer.json and an ignore file", async () => {
      const root = await createProject(COMPOSER_FILES, "tracked");
      const caller = await follow(root);

      const both = () =>
        writeFiles(root, { "lib/composer.json": composer("Lib", "other/"), ".gitignore": "src/Models/\n" });
      expect(await caller.step(both)).toMatchObject(RELOAD);
      expect(caller.held()).not.toContainEqual(LIB_EDGE);
      const undo = async () => {
        await writeFiles(root, { "lib/composer.json": composer("Lib", "classes/") });
        await fsp.rm(path.join(root, ".gitignore"));
      };
      expect(await caller.step(undo)).toMatchObject(RELOAD);
      expect(caller.held()).toContainEqual(LIB_EDGE);
    });

    it("says to reload the graph when any go.mod below a go.work changes, whether or not the go.work uses it", async () => {
      const root = await createProject({ ...GO_FILES, "go.work": "go 1.21\n\nuse .\n" }, "tracked");
      const caller = await follow(root);
      const rename = (module: string) => () => writeFiles(root, { "tools/go.mod": goMod(module) });

      // The workspace uses only the root module, yet its files extract again: a reload that costs time, never an answer.
      expect(await caller.step(rename("example.com/kit"))).toStrictEqual({ changedFiles: ["tools/go.mod"], ...RELOAD });
      expect(await caller.step(rename("example.com/tools"))).toMatchObject(RELOAD);
      const useBoth = () => writeFiles(root, { "go.work": "go 1.21\n\nuse (\n\t.\n\t./tools\n)\n" });
      expect(await caller.step(useBoth)).toMatchObject(RELOAD);
      expect(await caller.step(rename("example.com/kit"))).toMatchObject(RELOAD);
      expect(await caller.step(rename("example.com/tools"))).toMatchObject(RELOAD);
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
      // Both importers move to the other target, outside the manifest's directory. A delta lists their edges only when
      // the update names both of them, by path or by an edit of their own.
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
        const changedFiles = ["ws/composer.json", ...named];
        if (count === Object.keys(IMPORTERS).length) {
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

    describe("the CLI, which passes the files it discovered", () => {
      // A list that restates the project scopes the update rather than naming its changes: an unchanged composer.json in
      // it binds nothing again, and the delta of a remap lists the moved edges of the importers the list holds.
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
        // The run names every file it discovered, the importers included, so the delta lists their moved edges.
        await remap("../new/", 1_700_000_060);
        const full = await delta();
        expect(full).toStrictEqual({
          changedFiles: Object.keys(FILES).sort(),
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
      // The deletion queues the importer for extraction, but no change of its own names it, so its moved edge is in no
      // list a delta can give.
      it.each(["tracked", "no git"] as const)("says to reload the graph after a go.mod edit, %s", async (discovery) => {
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
        expect(await caller.step(both)).toMatchObject(RELOAD);
        expect(caller.held()).toContainEqual({ ...keepEdge, to: { type: "file", path: "shared/alt/k.go" } });
      });

      it.each(["tracked", "no git"] as const)(
        "says to reload the graph after a composer.json remap, %s",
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
          expect(await caller.step(both)).toMatchObject(RELOAD);
          expect(caller.held()).toContainEqual({
            ...thingEdge,
            to: { type: "file", path: "shared/alternate/Thing.php" },
          });
        },
      );
    });
  });
});
