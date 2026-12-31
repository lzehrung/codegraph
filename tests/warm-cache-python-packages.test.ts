import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { createCodeReviewSession } from "../src/session.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  collectGraph,
  goToDefinition,
  type BuildReport,
  type ImportBinding,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  PYTHON_SRC_CHILD,
  PYTHON_SRC_CHILD_BOUNDARY,
  PYTHON_SRC_CHILD_FILES,
  PYTHON_SRC_CHILD_USES,
  PYTHON_SRC_DECLARATION,
  PYTHON_SRC_DIRECT,
  PYTHON_SRC_FLIT,
  PYTHON_SRC_USE,
  PYTHON_SRC_LAYOUT_FILES,
} from "./helpers/python-src-layout-fixture.js";
import { coldSnapshot, probeAnswers, requestAt, snapshotOf, type ProbeSites } from "./helpers/warm-builds.js";
import { columnOf } from "./languages/callable-consumer-fixtures.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

type WarmBuild = {
  name: string;
  build: (root: string, report: BuildReport) => Promise<ProjectIndex>;
};

/** The builds that reuse cached modules, each through its own invalidation path. */
const WARM_BUILDS: readonly WarmBuild[] = [
  {
    name: "memory update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "memory", report }),
  },
  {
    name: "disk update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report }),
  },
  {
    name: "disk-cache full build",
    build: (root, report) => buildProjectIndex(root, { ...SETTINGS, cache: "disk", report }),
  },
];

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, text, "utf8");
  }
}

function localName(binding: ImportBinding): string {
  if (binding.kind === "namespace") return binding.localNS;
  if (binding.kind === "star") return "*";
  return binding.local;
}

/** Each module's import bindings as `kind local <- from -> target`, with project-relative targets. */
function bindings(index: ProjectIndex, root: string): Record<string, string[]> {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  const byFile: Record<string, string[]> = {};
  for (const mod of index.byFile.values()) {
    byFile[relative(mod.file)] = mod.imports.map((binding) => {
      const target =
        typeof binding.resolved === "string" ? relative(binding.resolved) : `external:${binding.resolved?.external}`;
      return `${binding.kind} ${localName(binding)} <- ${binding.from} -> ${target}`;
    });
  }
  return byFile;
}

function edges(index: Pick<ProjectIndex, "graph">, root: string): string[] {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  return index.graph.edges
    .map((edge) => {
      const target = edge.to.type === "file" ? relative(edge.to.path) : `external:${edge.to.name}`;
      return `${relative(edge.from)} -> ${target}`;
    })
    .sort();
}

type CheckedBuild = { index: ProjectIndex; cold: ProjectIndex; bindings: Record<string, string[]>; extracted: number };

/** One warm build checked against a cold build of the same tree, with the number of files it read again. */
async function warmMatchingCold(warm: WarmBuild, root: string): Promise<CheckedBuild> {
  const report: BuildReport = { timings: {} };
  const index = await warm.build(root, report);
  const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
  expect(bindings(index, root)).toEqual(bindings(cold, root));
  expect(edges(index, root)).toEqual(edges(cold, root));
  const extracted = (report.files?.total ?? 0) - (report.files?.cached ?? 0);
  return { index, cold, bindings: bindings(index, root), extracted };
}

/** The project-relative file `goToDefinition` answers for `token` on `line`, the same in the warm and cold index. */
async function definitionFile(
  checked: CheckedBuild,
  root: string,
  file: string,
  line: number,
  token: string,
): Promise<string | undefined> {
  const lines = (await fsp.readFile(path.join(root, file), "utf8")).split("\n");
  const request = { file: path.join(root, file), line, column: columnOf(lines, line, token) };
  const answer = await goToDefinition(checked.index, request);
  expect(answer).toEqual(await goToDefinition(checked.cold, request));
  return answer.status === "ok" ? normalizePath(path.relative(root, answer.definition.file)) : undefined;
}

describe("warm Python source root bindings", () => {
  const from = PYTHON_SRC_DECLARATION.file;
  const other = "lib/widget/core.py";
  const finderManifest = (dir: string) =>
    `# ${"a".repeat(4_200)}\n[tool.setuptools.packages.find]\nwhere = ["${dir}"]\n# ${"b".repeat(4_200)}\n`;
  const use = PYTHON_SRC_DIRECT;

  it.each(WARM_BUILDS)("matches cold through manifest and package changes ($name)", async (warm) => {
    const root = await roots.create("cg-py-src-warm-");
    const files: Record<string, string> = {
      ...PYTHON_SRC_LAYOUT_FILES,
      "lib/widget/__init__.py": PYTHON_SRC_LAYOUT_FILES["src/widget/__init__.py"],
      [other]: "def invoke():\n    return 2\n",
    };
    delete files["pyproject.toml"];
    await writeFiles(root, files);
    const probe: ProbeSites = {
      uses: [use],
      declarations: [PYTHON_SRC_DECLARATION, { ...PYTHON_SRC_DECLARATION, file: other }],
      rename: false,
    };
    const options = { ...SETTINGS, cache: "disk" } as const;
    const manifest = path.join(root, "pyproject.toml");

    async function check(expected: string | undefined, calls = expected ? 2 : 0): Promise<void> {
      const checked = await warmMatchingCold(warm, root);
      expect(await definitionFile(checked, root, use.file, use.line, use.token)).toBe(expected);
      const cold = await probeAnswers(root, await snapshotOf(root, checked.cold), probe);
      expect(await probeAnswers(root, await snapshotOf(root, checked.index), probe)).toEqual(cold);
      expect(cold.calls.filter((edge) => edge.startsWith("tests/use.py:exercise -> "))).toHaveLength(calls);
      if (warm.name.startsWith("disk")) {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        const reopened = await warm.build(root, { timings: {} });
        expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(cold);
        closeDiskCacheDatabase(root, options);
      }
    }

    // What Python loads with the roots of the project on its path: the project itself and `src`, or what the manifest adds.
    try {
      await check(from);
      await fsp.writeFile(manifest, finderManifest("src"));
      const fixedTime = 1_735_696_984;
      await fsp.utimes(manifest, fixedTime, fixedTime);
      await check(from);
      const before = await fsp.stat(manifest, { bigint: true });
      await fsp.writeFile(manifest, finderManifest("lib"));
      await fsp.utimes(manifest, fixedTime, fixedTime);
      const after = await fsp.stat(manifest, { bigint: true });
      expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
      // Both `src` and `lib` have the package now, and nothing says which of them comes first.
      await check(undefined);
      await fsp.rm(manifest);
      await check(from);
      await fsp.writeFile(manifest, finderManifest("src"));
      await check(from);

      await writeFiles(root, { "widget.py": "def invoke():\n    return 3\n" });
      await check(undefined);
      await fsp.rm(path.join(root, "widget.py"));
      await check(from);

      const initializer = path.join(root, "src/widget/__init__.py");
      const moved = path.join(root, "src/widget/initializer.py");
      await fsp.rename(initializer, moved);
      // Without its initializer the package still has the module, but no longer the name `invoke`.
      await check(from, 1);
      await fsp.rename(moved, initializer);
      await check(from);

      const boundary = path.join(root, "src/widget/pyproject.toml");
      await fsp.writeFile(boundary, '[project]\nname = "other"\n');
      await check(from);
      await fsp.rm(boundary);
      await check(from);
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });

  it.each(WARM_BUILDS)(
    "opens a package with a manifest of its own, which Python does not read ($name)",
    async (warm) => {
      const root = await roots.create("cg-py-src-deep-boundary-");
      const boundary = path.join(root, "src/widget/feature/pyproject.toml");
      const backup = path.join(root, "src/widget/feature/old.toml");
      const options = { ...SETTINGS, cache: "disk" } as const;
      const probe: ProbeSites = {
        uses: [...PYTHON_SRC_CHILD_USES, PYTHON_SRC_USE],
        declarations: [{ file: PYTHON_SRC_CHILD, line: 1, token: "invoke" }],
        rename: true,
      };
      await writeFiles(root, PYTHON_SRC_CHILD_FILES);
      try {
        async function check(): Promise<void> {
          const checked = await warmMatchingCold(warm, root);
          const cold = await probeAnswers(root, await snapshotOf(root, checked.cold), probe);
          expect(cold.gotos).toEqual([`${PYTHON_SRC_CHILD}:1:5`, `${PYTHON_SRC_CHILD}:1:5`, `${from}:1:5`]);
          expect(await probeAnswers(root, await snapshotOf(root, checked.index), probe)).toEqual(cold);
          if (warm.name.startsWith("disk")) {
            closeDiskCacheDatabase(root, options);
            clearMemoryCache();
            const reopened = await warm.build(root, { timings: {} });
            expect(await probeAnswers(root, await snapshotOf(root, reopened), probe)).toEqual(cold);
          }
        }
        await check();
        await writeFiles(root, PYTHON_SRC_CHILD_BOUNDARY);
        await check();
        await fsp.rename(boundary, backup);
        await check();
        await fsp.rename(backup, boundary);
        await check();
        await fsp.rm(boundary);
        await check();
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    },
  );

  it("does not let an ignored file change the package selected by cold or warm resolution", async () => {
    const root = await roots.create("cg-py-src-ignored-shadow-");
    await writeFiles(root, { ...PYTHON_SRC_LAYOUT_FILES, ".gitignore": "/widget.py\n" });
    const warm = WARM_BUILDS[1]!;
    try {
      await warm.build(root, { timings: {} });
      await writeFiles(root, { "widget.py": "def invoke():\n    return 3\n" });
      closeDiskCacheDatabase(root, { cache: "disk" });
      clearMemoryCache();
      const checked = await warmMatchingCold(warm, root);
      expect(await definitionFile(checked, root, use.file, use.line, use.token)).toBe(from);
      expect(edges(checked.index, root)).toContain("tests/use.py -> src/widget/__init__.py");
    } finally {
      closeDiskCacheDatabase(root, { cache: "disk" });
    }
  });

  it("keeps exact alias edits and graph targets, then refuses to rename either package candidate", async () => {
    const root = await roots.create("cg-py-src-rename-");
    const disk = { ...SETTINGS, cache: "disk" } as const;
    const flat = "widget/core.py";
    const common = {
      ...PYTHON_SRC_LAYOUT_FILES,
      "src/widget/__init__.py": "",
      "tests/use.py":
        "import widget\n\ndef exercise():\n    from widget.core import invoke as direct\n    return direct()\n",
      "tests/plain.py": "def plain():\n    from widget.core import invoke\n    return invoke()\n",
      "tests/alias.py": "def aliased():\n    from widget.core import invoke as direct\n    return direct()\n",
    };
    await writeFiles(root, common);
    const probe: ProbeSites = {
      uses: [
        { file: "tests/plain.py", line: 3, token: "invoke" },
        { file: "tests/alias.py", line: 3, token: "direct" },
      ],
      declarations: [PYTHON_SRC_DECLARATION],
      rename: true,
      detail: true,
    };
    const readAnswers = async (index: ProjectIndex, sites: ProbeSites) =>
      await probeAnswers(root, await snapshotOf(root, index), sites);
    try {
      const first = await buildProjectIndexIncremental(root, disk);
      const exact = await readAnswers(first, probe);
      // The empty package does not pass the name on, so nothing says what the nested project imports.
      expect(exact.renames[0]).toMatchObject({
        safe: false,
        warnings: ["unaccounted_occurrence:examples/tutorial/run.py:1:20"],
      });
      const rename = exact.renames[0];
      if (typeof rename !== "object") throw new Error("Missing packaged rename");
      expect(rename.sites.filter((site) => /tests\/(?:alias|plain)/u.test(site))).toEqual([
        "tests/alias.py:2:29",
        "tests/plain.py:2:29",
        "tests/plain.py:3:12",
      ]);
      const refs = exact.references[0];
      if (typeof refs !== "object") throw new Error("Missing packaged references");
      expect(refs).toMatchObject({
        coverage: "partial",
        unaccountedOccurrence: "examples/tutorial/run.py:1:20",
      });
      expect(refs.sites.filter((site) => /tests\/(?:alias|plain)/u.test(site))).toEqual([
        "tests/alias.py:2:29",
        "tests/alias.py:2:39",
        "tests/alias.py:3:12",
        "tests/plain.py:2:29",
        "tests/plain.py:3:12",
      ]);
      const fileEdges = [
        // The nested project has no such package, so the one of the project around it counts.
        "examples/tutorial/run.py -> src/widget/__init__.py",
        "tests/alias.py -> src/widget/core.py",
        "tests/plain.py -> src/widget/core.py",
        "tests/use.py -> src/widget/__init__.py",
        "tests/use.py -> src/widget/core.py",
      ];
      const standalone = await collectGraph(root, [...first.graph.nodes], SETTINGS);
      expect(edges(first, root)).toEqual(fileEdges);
      expect(edges({ graph: standalone }, root)).toEqual(fileEdges);
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
      expect(await readAnswers(await buildProjectIndexIncremental(root, disk), probe)).toEqual(exact);

      await writeFiles(root, { "widget/__init__.py": "", [flat]: "def invoke():\n    return 3\n" });
      const conflict = { ...probe, declarations: [PYTHON_SRC_DECLARATION, { ...PYTHON_SRC_DECLARATION, file: flat }] };
      const coldIndex = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
      const ambiguous = await readAnswers(coldIndex, conflict);
      expect(ambiguous.gotos).toEqual(["not_found", "not_found"]);
      expect(ambiguous.calls).toEqual([]);
      expect(ambiguous.references).toEqual([
        { coverage: "partial", sites: [`${from}:1:5`], unaccountedOccurrence: "examples/tutorial/run.py:1:20" },
        { coverage: "partial", sites: [`${flat}:1:5`], unaccountedOccurrence: "examples/tutorial/run.py:1:20" },
      ]);
      expect(ambiguous.renames).toEqual([
        expect.objectContaining({ safe: false, sites: [`${from}:1:5`] }),
        expect.objectContaining({ safe: false, sites: [`${flat}:1:5`] }),
      ]);
      expect(edges(coldIndex, root)).toContain("tests/use.py -> external:widget");
      expect(await readAnswers(await buildProjectIndexIncremental(root, disk), conflict)).toEqual(ambiguous);
      closeDiskCacheDatabase(root, disk);
      clearMemoryCache();
      expect(await readAnswers(await buildProjectIndexIncremental(root, disk), conflict)).toEqual(ambiguous);
    } finally {
      closeDiskCacheDatabase(root, disk);
    }
  });

  it("rechecks a same-stat root manifest in agent and review sessions", async () => {
    const root = await roots.create("cg-py-src-session-manifest-");
    const disk = { ...SETTINGS, cache: "disk" } as const;
    const manifest = path.join(root, "pyproject.toml");
    await writeFiles(root, {
      ...PYTHON_SRC_LAYOUT_FILES,
      "lib/widget/__init__.py": "",
      [other]: "def invoke():\n    return 2\n",
      "pyproject.toml": finderManifest("src"),
    });
    const fixedTime = 1_735_696_984;
    await fsp.utimes(manifest, fixedTime, fixedTime);
    const req = await requestAt(root, use);
    const agent = createAgentSession({ root, useConfig: false, buildOptions: disk, freshness: { policy: "auto" } });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const review = await createCodeReviewSession({ root, buildOptions: disk });
      try {
        expect((await review.goToDefinition(req)).status).toBe("ok");
        const initial = await agent.loadProject({ symbolGraph: "skip" });
        expect((await goToDefinition(initial.index, req)).status).toBe("ok");
        const before = await fsp.stat(manifest, { bigint: true });
        await fsp.writeFile(manifest, finderManifest("lib"));
        await fsp.utimes(manifest, fixedTime, fixedTime);
        const after = await fsp.stat(manifest, { bigint: true });
        expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
        vi.setSystemTime(Date.now() + 5_001);
        expect(await agent.checkFreshness?.()).toMatchObject({ state: "refreshed", changedFiles: ["pyproject.toml"] });
        const current = await agent.loadProject({ symbolGraph: "skip" });
        expect((await goToDefinition(current.index, req)).status).toBe("not_found");
        expect((await review.goToDefinition(req)).status).toBe("not_found");
      } finally {
        review.dispose();
      }
    } finally {
      vi.useRealTimers();
      agent.invalidate();
      closeDiskCacheDatabase(root, disk);
    }
  });

  it("looks in the nearest project first, and in the one around it once that is none", async () => {
    const root = await roots.create("cg-py-src-nested-session-");
    const disk = { ...SETTINGS, cache: "disk" } as const;
    const nested = "src/standalone";
    const importer = `${nested}/use.py`;
    const manifest = `${nested}/pyproject.toml`;
    await writeFiles(root, {
      "src/widget/__init__.py": "",
      [from]: "def invoke():\n    return 1\n",
      [`${nested}/src/widget/__init__.py`]: "",
      [`${nested}/src/widget/core.py`]: "def invoke():\n    return 2\n",
      [manifest]: PYTHON_SRC_FLIT,
      [importer]: "from widget.core import invoke\ndef run():\n    return invoke()\n",
    });
    const req = await requestAt(root, { file: importer, line: 3, token: "invoke" });
    const agent = createAgentSession({ root, useConfig: false, buildOptions: disk, freshness: { policy: "auto" } });
    try {
      for (const removed of [false, true]) {
        if (removed) {
          await fsp.rm(path.join(root, manifest));
          agent.markChanged?.();
          await agent.checkFreshness?.();
        }
        const warm = await agent.loadProject({ symbolGraph: "skip" });
        const cold = await buildProjectIndex(root, { ...SETTINGS, cache: "off" });
        for (const index of [cold, warm.index]) {
          const result = await goToDefinition(index, req);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Missing ordinary Python import");
          const nearest = removed ? from : `${nested}/${from}`;
          expect(normalizePath(result.definition.file)).toBe(normalizePath(path.join(root, nearest)));
        }
      }
    } finally {
      agent.invalidate();
      closeDiskCacheDatabase(root, disk);
    }
  });
});

describe("warm builds rebind a Python `from pkg import name` like a cold build", () => {
  it.each(WARM_BUILDS)(
    "binds the package attribute once the submodule is deleted, and the submodule once it returns ($name)",
    async (warm) => {
      const root = await roots.create("cg-py-submodule-delete-");
      const submodules = {
        "pkg/mod.py": "def value():\n    return 1\n",
        "pkg/sub/__init__.py": "def value():\n    return 2\n",
        "ns/mod.py": "def value():\n    return 3\n",
      };
      await writeFiles(root, {
        ...submodules,
        "pkg/__init__.py": "def helper():\n    return 0\n",
        "ns/keep.py": "def keep():\n    return 0\n",
        "user.py": [
          "from pkg import mod",
          "from pkg import sub",
          "from ns import mod as ns_mod",
          "",
          "",
          "def use():",
          "    return mod.value() + sub.value() + ns_mod.value()",
          "",
        ].join("\n"),
        "other.py": "from pkg import helper\nfrom ns import keep\n\n\ndef run():\n    return helper() + keep.keep()\n",
      });
      await warm.build(root, { timings: {} });

      for (const removed of ["pkg/mod.py", "pkg/sub", "ns/mod.py"]) {
        await fsp.rm(path.join(root, removed), { recursive: true });
      }
      const deleted = await warmMatchingCold(warm, root);
      expect(deleted.bindings["user.py"]).toEqual([
        "named mod <- pkg -> pkg/__init__.py",
        "named sub <- pkg -> pkg/__init__.py",
        "named ns_mod <- ns -> ns",
      ]);
      expect(deleted.bindings["other.py"]).toEqual([
        "named helper <- pkg -> pkg/__init__.py",
        "namespace keep <- ns -> ns/keep.py",
      ]);
      // The importer is looked up again, not read again.
      expect(deleted.extracted).toBe(0);
      expect(await definitionFile(deleted, root, "user.py", 7, "value")).not.toBe("pkg/mod.py");

      await writeFiles(root, submodules);
      const restored = await warmMatchingCold(warm, root);
      expect(restored.bindings["user.py"]).toEqual([
        "namespace mod <- pkg -> pkg/mod.py",
        "namespace sub <- pkg -> pkg/sub/__init__.py",
        "namespace ns_mod <- ns -> ns/mod.py",
      ]);
      expect(await definitionFile(restored, root, "user.py", 7, "value")).toBe("pkg/mod.py");
    },
  );

  const namespaceDirectoryCases = WARM_BUILDS.flatMap((warm) =>
    [
      {
        change: "is deleted",
        keepsDataFile: false,
        user: ["named nsp <- . -> pkg/__init__.py", "named thing <- .nsp -> external:.nsp"],
      },
      {
        change: "loses its last Python file",
        keepsDataFile: true,
        // Python still has an empty package here. The index knows a directory only by the source files in it.
        user: ["named nsp <- . -> pkg/__init__.py", "named thing <- .nsp -> external:.nsp"],
      },
    ].map((scenario) => ({ ...scenario, warm, name: warm.name })),
  );

  it.each(namespaceDirectoryCases)(
    "rebinds the importers of a namespace package directory that $change ($name)",
    async ({ warm, keepsDataFile, user }) => {
      const root = await roots.create("cg-py-namespace-delete-");
      const thing = { "pkg/nsp/thing.py": "def helper():\n    return 4\n" };
      await writeFiles(root, {
        ...thing,
        ...(keepsDataFile ? { "pkg/nsp/README.txt": "data\n" } : {}),
        "pkg/__init__.py": "def marker():\n    return 0\n",
        "pkg/user.py": "from . import nsp\nfrom .nsp import thing\n\n\ndef use():\n    return thing.helper()\n",
        "pkg/other.py": "from . import marker\n\n\ndef run():\n    return marker()\n",
      });
      await warm.build(root, { timings: {} });

      await fsp.rm(path.join(root, keepsDataFile ? "pkg/nsp/thing.py" : "pkg/nsp"), { recursive: true });
      const removed = await warmMatchingCold(warm, root);
      expect(removed.bindings["pkg/user.py"]).toEqual(user);
      expect(removed.bindings["pkg/other.py"]).toEqual(["named marker <- . -> pkg/__init__.py"]);
      expect(removed.extracted).toBe(0);

      await writeFiles(root, thing);
      const restored = await warmMatchingCold(warm, root);
      expect(restored.bindings["pkg/user.py"]).toEqual([
        "namespace nsp <- . -> pkg/nsp",
        "namespace thing <- .nsp -> pkg/nsp/thing.py",
      ]);
    },
  );

  it.each(WARM_BUILDS)(
    "follows a package initializer that gains and loses the attribute a submodule competes with ($name)",
    async (warm) => {
      const root = await roots.create("cg-py-initializer-");
      const initializer = "def helper():\n    return 0\n";
      await writeFiles(root, {
        "pkg/__init__.py": initializer,
        "pkg/cli.py": "def main():\n    return 1\n",
        "pkg/app.py": "from . import cli\n\n\ndef run():\n    return cli.main()\n",
        "main.py": "from pkg import cli\n\n\ndef run():\n    return cli.main()\n",
        "alias.py": "import pkg.cli as tool\n\n\ndef run():\n    return tool.main()\n",
        "other.py": "from pkg import helper\n\n\ndef run():\n    return helper()\n",
      });
      await warm.build(root, { timings: {} });

      await writeFiles(root, { "pkg/__init__.py": `${initializer}\n\ncli = None\n` });
      const attribute = await warmMatchingCold(warm, root);
      expect(attribute.bindings["pkg/app.py"]).toEqual(["named cli <- . -> pkg/__init__.py"]);
      expect(attribute.bindings["main.py"]).toEqual(["named cli <- pkg -> pkg/__init__.py"]);
      // `import pkg.cli` and a name no submodule competes for never read the initializer.
      expect(attribute.bindings["alias.py"]).toEqual(["namespace tool <- pkg.cli -> pkg/cli.py"]);
      expect(attribute.bindings["other.py"]).toEqual(["named helper <- pkg -> pkg/__init__.py"]);
      // Where the imports of the other files lead is looked up again, without reading those files.
      expect(attribute.extracted).toBe(1);
      expect(await definitionFile(attribute, root, "main.py", 5, "cli")).toBe("pkg/__init__.py");

      await writeFiles(root, { "pkg/__init__.py": initializer });
      const submodule = await warmMatchingCold(warm, root);
      expect(submodule.bindings["pkg/app.py"]).toEqual(["namespace cli <- . -> pkg/cli.py"]);
      expect(submodule.bindings["main.py"]).toEqual(["namespace cli <- pkg -> pkg/cli.py"]);
      expect(submodule.extracted).toBe(1);
      expect(await definitionFile(submodule, root, "main.py", 5, "main")).toBe("pkg/cli.py");
    },
  );

  it.each(WARM_BUILDS)(
    "binds a module added to a namespace package, and the package attribute once it is deleted ($name)",
    async (warm) => {
      const root = await roots.create("cg-py-namespace-add-");
      await writeFiles(root, {
        "ns/a.py": "x = 1\n",
        "user.py": "from ns import b\n\n\ndef run():\n    return b.f()\n",
      });
      await warm.build(root, { timings: {} });

      await writeFiles(root, { "ns/b.py": "def f():\n    return 1\n" });
      expect((await warmMatchingCold(warm, root)).bindings["user.py"]).toEqual(["namespace b <- ns -> ns/b.py"]);

      await fsp.rm(path.join(root, "ns/b.py"));
      expect((await warmMatchingCold(warm, root)).bindings["user.py"]).toEqual(["named b <- ns -> ns"]);
    },
  );
});

describe("warm builds and a Python module no listing names", () => {
  const FILES = {
    ".gitignore": "pkg/hidden.py\npkg/hiddenpkg/\n",
    "pkg/__init__.py": "from .core import Engine\n",
    "pkg/core.py": "class Engine:\n    pass\n",
    "user.py": [
      "from pkg import hidden",
      "from pkg import hiddenpkg",
      "",
      "",
      "def use():",
      "    return hidden.run() + hiddenpkg.go()",
      "",
    ].join("\n"),
    "other.py": "def other():\n    return 1\n",
  };
  const IGNORED = {
    "pkg/hidden.py": "def run():\n    return 1\n",
    "pkg/hiddenpkg/__init__.py": "def go():\n    return 1\n",
  };
  const ATTRIBUTES = ["named hidden <- pkg -> pkg/__init__.py", "named hiddenpkg <- pkg -> pkg/__init__.py"];
  const SUBMODULES = [
    "namespace hidden <- pkg -> pkg/hidden.py",
    "namespace hiddenpkg <- pkg -> pkg/hiddenpkg/__init__.py",
  ];

  it.each(WARM_BUILDS)("binds no ignored submodule, whatever else changes ($name)", async (warm) => {
    const root = await roots.create("cg-py-ignored-limit-");
    await writeFiles(root, FILES);
    const check = async (extracted: number): Promise<void> => {
      const checked = await warmMatchingCold(warm, root);
      expect(checked.bindings["user.py"]).toEqual(ATTRIBUTES);
      expect(checked.extracted).toBe(extracted);
    };
    await check(Object.keys(FILES).length - 1);
    // Python loads both modules from here on. Discovery leaves them out, so the index knows nothing of them.
    await writeFiles(root, IGNORED);
    await check(0);
    await writeFiles(root, { "user.py": `${FILES["user.py"]}# edited\n` });
    await check(1);
    await writeFiles(root, { "pkg/__init__.py": `${FILES["pkg/__init__.py"]}# edited\n` });
    await check(1);
    await fsp.rm(path.join(root, "pkg", "hidden.py"));
    await fsp.rm(path.join(root, "pkg", "hiddenpkg"), { recursive: true });
    await check(0);
  });

  it.each(WARM_BUILDS)("binds the submodule once its ignore rule goes ($name)", async (warm) => {
    const root = await roots.create("cg-py-ignored-revealed-");
    await writeFiles(root, FILES);
    await warmMatchingCold(warm, root);
    await writeFiles(root, IGNORED);
    await warm.build(root, { timings: {} });

    await writeFiles(root, { ".gitignore": "" });
    const healed = await warmMatchingCold(warm, root);
    expect(healed.bindings["user.py"]).toEqual(SUBMODULES);
  });

  it.each(WARM_BUILDS)("leaves a listed submodule and an unrelated edit alone ($name)", async (warm) => {
    const root = await roots.create("cg-py-listed-submodule-");
    await writeFiles(root, FILES);
    await warmMatchingCold(warm, root);

    await writeFiles(root, { "other.py": "def other():\n    return 2\n" });
    const unrelated = await warmMatchingCold(warm, root);
    expect(unrelated.bindings["user.py"]).toEqual(ATTRIBUTES);
    expect(unrelated.extracted).toBe(1);

    await writeFiles(root, { "pkg/visible.py": "def show():\n    return 1\n" });
    const listed = await warmMatchingCold(warm, root);
    expect(listed.bindings["user.py"]).toEqual(ATTRIBUTES);
  });
});

describe("a disk session and a Python module no listing names", () => {
  // An importer of an ignored module, and of a decoy that declares the same name. Nothing listed is named `hidden`.
  const MODULE_FILES = {
    ".gitignore": "pkg/hidden.py\npkg/hidden.pyi\n",
    "pkg/__init__.py": "",
    "decoy.py": "def run():\n    return 2\n",
    "user.py": "from pkg import hidden\nimport decoy\n\ndef dispatch():\n    return hidden.run() + decoy.run()\n",
  };
  const MODULE_PROBE: ProbeSites = {
    uses: [
      { file: "user.py", line: 5, token: "run", occurrence: 1 },
      { file: "user.py", line: 5, token: "run", occurrence: 2 },
    ],
    declarations: [{ file: "decoy.py", line: 1, token: "run" }],
    rename: false,
  };
  const MODULE_ANSWERS = {
    gotos: ["not_found", "decoy.py:1:5"],
    references: [{ coverage: "complete", sites: ["decoy.py:1:5", "user.py:5:33"] }],
    calls: ["user.py:dispatch -> decoy.py:run @user.py:5:27"],
    renames: [],
  };

  it("answers the same whether the ignored module is there or not", async () => {
    const root = await roots.create("cg-py-ignored-stub-");
    await writeFiles(root, MODULE_FILES);
    const buildOptions = { ...SETTINGS, cache: "disk" } as const;
    const check = async (): Promise<void> => {
      const session = createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
      try {
        const snapshot = await session.loadProject();
        expect(await probeAnswers(root, snapshot, MODULE_PROBE)).toEqual(MODULE_ANSWERS);
        expect(await probeAnswers(root, await coldSnapshot(root), MODULE_PROBE)).toEqual(MODULE_ANSWERS);
        const files = [...snapshot.index.byFile.values()].map((module) => path.basename(module.file));
        expect(files).not.toContain("hidden.pyi");
      } finally {
        session.invalidate();
      }
    };
    await check();
    await writeFiles(root, { "pkg/hidden.pyi": "def run() -> int: ...\n" });
    await check();
    await fsp.rm(path.join(root, "pkg", "hidden.pyi"));
    await check();
  });
});

describe("the project snapshot of a Python project", () => {
  const NAMESPACE_FILES = {
    "ns/sub/mod.py": "def f():\n    return 1\n",
    "pkg/__init__.py": "from .a import thing\n",
    "pkg/a.py": "thing = 1\n",
    "user.py": "import ns.sub\nfrom ns import sub\nfrom ns.sub import mod\nfrom pkg import thing\nfrom pkg import a\n",
  };
  const IGNORED_FILES = {
    ".gitignore": "pkg/hidden.py\n",
    "pkg/__init__.py": "",
    "pkg/hidden.py": "def run():\n    return 1\n",
    "pkg/other.py": "x = 1\n",
    "user.py": "from pkg import hidden\nfrom pkg import other\n",
  };

  const SNAPSHOT_FILE = "project-index-snapshot.json";

  /** Backdates the snapshot file by an hour, so that a later build moves its modification time only by writing it. */
  async function backdateSnapshot(index: ProjectIndex): Promise<void> {
    const past = new Date(Date.now() - 60 * 60_000);
    await fsp.utimes(path.join(index.cacheRootDir ?? "", SNAPSHOT_FILE), past, past);
  }

  async function snapshotRewritten(index: ProjectIndex): Promise<boolean> {
    const { mtimeMs } = await fsp.stat(path.join(index.cacheRootDir ?? "", SNAPSHOT_FILE));
    return mtimeMs > Date.now() - 30 * 60_000;
  }

  it("is reused by an update that changes nothing, with namespace package directories", async () => {
    const root = await roots.create("cg-py-reuse-listed-");
    await writeFiles(root, NAMESPACE_FILES);
    const options = { ...SETTINGS, cache: "disk" } as const;
    const first = await buildProjectIndexIncremental(root, options);
    await backdateSnapshot(first);
    const report: BuildReport = { timings: {} };
    const second = await buildProjectIndexIncremental(root, { ...options, report });
    expect(report.files?.cached).toBe(report.files?.total);
    expect(await snapshotRewritten(second)).toBe(false);
  });

  it("is reused by an update that changes nothing, while an import leads to an ignored file", async () => {
    const root = await roots.create("cg-py-reuse-ignored-");
    await writeFiles(root, IGNORED_FILES);
    const options = { ...SETTINGS, cache: "disk" } as const;
    const first = await buildProjectIndexIncremental(root, options);
    expect(bindings(first, root)["user.py"]?.[0]).toBe("named hidden <- pkg -> pkg/__init__.py");
    await backdateSnapshot(first);
    const second = await buildProjectIndexIncremental(root, options);
    expect(bindings(second, root)["user.py"]?.[0]).toBe("named hidden <- pkg -> pkg/__init__.py");
    expect(await snapshotRewritten(second)).toBe(false);
  });
});
