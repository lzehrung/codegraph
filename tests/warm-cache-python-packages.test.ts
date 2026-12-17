import fsp from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  goToDefinition,
  type BuildReport,
  type ImportBinding,
  type ProjectIndex,
} from "../src/index.js";
import {
  createProjectSnapshotIdentity,
  projectSnapshotFilesSignature,
  signProjectIndexSnapshot,
} from "../src/indexer/build-cache/project-snapshot.js";
import {
  DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME,
  detailedSymbolGraphSnapshotPath,
  writeDetailedSymbolGraphSnapshot,
} from "../src/indexer/build-cache/detailed-graph-snapshot.js";
import { loadManifest } from "../src/indexer/build-cache/manifest.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, type ProbeSites } from "./helpers/warm-builds.js";
import { columnOf } from "./languages/callable-consumer-fixtures.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

const SETTINGS = { threads: 1, logLevel: "silent" } as const;

type WarmBuild = {
  name: string;
  build: (root: string, report: BuildReport) => Promise<ProjectIndex>;
  /**
   * Files a build extracts after `pkg/__init__.py` gains or loses `cli`: the initializer and the two importers that
   * read it. A disk update also extracts `other.py`, which imports the initializer without reading it, because it
   * extracts every importer of a changed initializer.
   */
  initializerEditExtracts: number;
};

/** The builds that reuse cached modules, each through its own invalidation path. */
const WARM_BUILDS: readonly WarmBuild[] = [
  {
    name: "memory update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "memory", report }),
    initializerEditExtracts: 3,
  },
  {
    name: "disk update",
    build: (root, report) => buildProjectIndexIncremental(root, { ...SETTINGS, cache: "disk", report }),
    initializerEditExtracts: 4,
  },
  {
    name: "disk-cache full build",
    build: (root, report) => buildProjectIndex(root, { ...SETTINGS, cache: "disk", report }),
    initializerEditExtracts: 3,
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

function edges(index: ProjectIndex, root: string): string[] {
  const relative = (file: string): string => normalizePath(path.relative(root, file));
  return index.graph.edges
    .map((edge) => {
      const target = edge.to.type === "file" ? relative(edge.to.path) : `external:${edge.to.name}`;
      return `${relative(edge.from)} -> ${target}`;
    })
    .sort();
}

type CheckedBuild = { index: ProjectIndex; cold: ProjectIndex; bindings: Record<string, string[]>; extracted: number };

/** One warm build checked against a cold build of the same tree, with the number of files it extracted again. */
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
      // Only the importer of the deleted modules extracts again.
      expect(deleted.extracted).toBe(1);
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
        user: ["namespace nsp <- . -> pkg/nsp", "named thing <- .nsp -> external:.nsp"],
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
      expect(removed.extracted).toBe(1);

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
      expect(attribute.extracted).toBe(warm.initializerEditExtracts);
      expect(await definitionFile(attribute, root, "main.py", 5, "cli")).toBe("pkg/__init__.py");

      await writeFiles(root, { "pkg/__init__.py": initializer });
      const submodule = await warmMatchingCold(warm, root);
      expect(submodule.bindings["pkg/app.py"]).toEqual(["namespace cli <- . -> pkg/cli.py"]);
      expect(submodule.bindings["main.py"]).toEqual(["namespace cli <- pkg -> pkg/cli.py"]);
      expect(submodule.extracted).toBe(warm.initializerEditExtracts);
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

  /** The importer's bindings in a cold build of the tree as it is. */
  async function coldBindings(root: string): Promise<string[] | undefined> {
    return bindings(await buildProjectIndex(root, { ...SETTINGS, cache: "off" }), root)["user.py"];
  }

  it.each(WARM_BUILDS)(
    "keeps its bindings when an ignored submodule appears or goes: a documented limit ($name)",
    async (warm) => {
      const root = await roots.create("cg-py-ignored-limit-");
      await writeFiles(root, FILES);
      const primed = await warmMatchingCold(warm, root);
      expect(primed.bindings["user.py"]).toEqual(ATTRIBUTES);

      await writeFiles(root, IGNORED);
      const report: BuildReport = { timings: {} };
      const appeared = await warm.build(root, report);
      expect(bindings(appeared, root)["user.py"]).toEqual(ATTRIBUTES);
      expect(report.files?.cached).toBe(report.files?.total);
      expect(await coldBindings(root)).toEqual(SUBMODULES);

      await fsp.rm(path.join(root, "pkg", "hidden.py"));
      await fsp.rm(path.join(root, "pkg", "hiddenpkg"), { recursive: true });
      const gone = await warm.build(root, { timings: {} });
      expect(bindings(gone, root)["user.py"]).toEqual(ATTRIBUTES);
      expect(await coldBindings(root)).toEqual(ATTRIBUTES);
    },
  );

  it.each(WARM_BUILDS)("binds the ignored submodule once the importer changes ($name)", async (warm) => {
    const root = await roots.create("cg-py-ignored-importer-");
    await writeFiles(root, FILES);
    await warmMatchingCold(warm, root);
    await writeFiles(root, IGNORED);
    await warm.build(root, { timings: {} });

    await writeFiles(root, { "user.py": `${FILES["user.py"]}# edited\n` });
    const healed = await warmMatchingCold(warm, root);
    expect(healed.bindings["user.py"]).toEqual(SUBMODULES);
    expect(healed.extracted).toBe(1);
  });

  it.each(WARM_BUILDS)("binds the ignored submodule once the package initializer changes ($name)", async (warm) => {
    const root = await roots.create("cg-py-ignored-initializer-");
    await writeFiles(root, FILES);
    await warmMatchingCold(warm, root);
    await writeFiles(root, IGNORED);
    await warm.build(root, { timings: {} });

    await writeFiles(root, { "pkg/__init__.py": `${FILES["pkg/__init__.py"]}# edited\n` });
    const healed = await warmMatchingCold(warm, root);
    expect(healed.bindings["user.py"]).toEqual(SUBMODULES);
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

describe("the detailed graph a disk session serves for a Python module no listing names", () => {
  const IMPORTER = [
    "from pkg import hidden",
    "from pkg import hiddenpkg",
    "",
    "",
    "def use():",
    "    return hidden.run() + hiddenpkg.go()",
    "",
  ].join("\n");

  /** The import nodes of `user.py` as `name:kind`, the kinds the detailed graph serves. */
  function importNodes(snapshot: AgentProjectSnapshot): string[] {
    return [...snapshot.symbolGraph.nodes.values()]
      .filter((node) => node.file.endsWith("user.py") && (node.kind === "import" || node.kind === "namespaceImport"))
      .map((node) => `${node.name}:${node.kind}`)
      .sort();
  }

  it("is not the earlier graph after the cache is rebuilt from scratch with an ignored submodule bound", async () => {
    const root = await roots.create("cg-py-ignored-session-");
    await writeFiles(root, {
      ".gitignore": "pkg/hidden.py\npkg/hiddenpkg/\n",
      "pkg/__init__.py": "from .core import Engine\n",
      "pkg/core.py": "class Engine:\n    pass\n",
      "user.py": IMPORTER,
    });
    const buildOptions = { ...SETTINGS, cache: "disk" } as const;
    const first = createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    const initial = await first.loadProject();
    first.invalidate();
    expect(importNodes(initial)).toEqual(["hidden:import", "hiddenpkg:import"]);

    await writeFiles(root, {
      "pkg/hidden.py": "def run():\n    return 1\n",
      "pkg/hiddenpkg/__init__.py": "def go():\n    return 1\n",
    });
    // The graph snapshot stays; the index it was built from goes, so the next build extracts every file again.
    const cacheDir = initial.index.cacheRootDir ?? "";
    for (const entry of await fsp.readdir(cacheDir)) {
      if (entry === DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME) continue;
      await fsp.rm(path.join(cacheDir, entry), { recursive: true, force: true, maxRetries: 5 });
    }

    const second = createAgentSession({ root, buildOptions, freshness: { policy: "manual" } });
    try {
      const rebuilt = await second.loadProject();
      expect(importNodes(rebuilt)).toEqual(["hidden:namespaceImport", "hiddenpkg:namespaceImport"]);
      expect(importNodes(rebuilt)).toEqual(importNodes(await coldSnapshot(root)));
    } finally {
      second.invalidate();
    }
  });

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
  // The ignored module stays unlisted, so its call stays unresolved, and the decoy keeps its own call.
  const MODULE_ANSWERS = {
    gotos: ["not_found", "decoy.py:1:5"],
    references: [{ coverage: "complete", sites: ["decoy.py:1:5", "user.py:5:33"] }],
    calls: ["user.py:dispatch -> decoy.py:run @user.py:5:27"],
    renames: [],
  };
  const MODULE_OPTIONS = { ...SETTINGS, cache: "disk" } as const;
  const PROJECT_SNAPSHOT_FILE = "project-index-snapshot.json";
  const LONG_AGO = new Date("2000-01-01T00:00:00Z");

  /** One session over `root` that loads the project, with its graph snapshot, and ends. */
  async function loadOnce(root: string): Promise<AgentProjectSnapshot> {
    const session = createAgentSession({ root, buildOptions: MODULE_OPTIONS, freshness: { policy: "manual" } });
    try {
      return await session.loadProject();
    } finally {
      session.invalidate();
    }
  }

  /** The kind of the `hidden` import node in `user.py`. */
  function hiddenKind(snapshot: AgentProjectSnapshot): string[] {
    return importNodes(snapshot).filter((node) => node.startsWith("hidden:"));
  }

  /** Drops every cached artifact of the project except the graph snapshot, so that the next build extracts again. */
  async function dropIndexKeepingGraphSnapshot(snapshot: AgentProjectSnapshot): Promise<void> {
    const cacheDir = snapshot.index.cacheRootDir ?? "";
    for (const entry of await fsp.readdir(cacheDir)) {
      if (entry === DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME) continue;
      await fsp.rm(path.join(cacheDir, entry), { recursive: true, force: true, maxRetries: 5 });
    }
  }

  it("follows an ignored stub that appears and goes, from the graph snapshot that the state before it wrote", async () => {
    const root = await roots.create("cg-py-ignored-stub-");
    await writeFiles(root, MODULE_FILES);
    const graphSnapshot = detailedSymbolGraphSnapshotPath(root, MODULE_OPTIONS);
    const initial = await loadOnce(root);
    expect(hiddenKind(initial)).toEqual(["hidden:import"]);
    expect(await probeAnswers(root, initial, MODULE_PROBE)).toEqual(MODULE_ANSWERS);

    const follow = async (change: () => Promise<void>, kind: "import" | "namespaceImport"): Promise<void> => {
      // The graph snapshot of the earlier state stays; the index it was built from goes.
      await fsp.utimes(graphSnapshot, LONG_AGO, LONG_AGO);
      await dropIndexKeepingGraphSnapshot(initial);
      await change();
      const rebuilt = await loadOnce(root);
      expect(hiddenKind(rebuilt)).toEqual([`hidden:${kind}`]);
      expect(hiddenKind(rebuilt)).toEqual(hiddenKind(await coldSnapshot(root)));
      expect(await probeAnswers(root, rebuilt, MODULE_PROBE)).toEqual(MODULE_ANSWERS);
      expect([...rebuilt.index.byFile.values()].map((module) => path.basename(module.file))).not.toContain(
        "hidden.pyi",
      );
      // The graph snapshot was written again, and a reload that changes nothing serves it.
      expect((await fsp.stat(graphSnapshot)).mtime.getTime()).toBeGreaterThan(LONG_AGO.getTime());
      await fsp.utimes(graphSnapshot, LONG_AGO, LONG_AGO);
      expect(hiddenKind(await loadOnce(root))).toEqual([`hidden:${kind}`]);
      expect((await fsp.stat(graphSnapshot)).mtime.getTime()).toBe(LONG_AGO.getTime());
    };
    await follow(() => writeFiles(root, { "pkg/hidden.pyi": "def run() -> int: ...\n" }), "namespaceImport");
    await follow(() => fsp.rm(path.join(root, "pkg", "hidden.pyi")), "import");
  });

  /** Rewrites the project snapshot as a build wrote it before the unlisted Python bindings were signed. */
  async function rewriteAsOlderBuild(root: string, index: ProjectIndex): Promise<void> {
    const snapshotFile = path.join(index.cacheRootDir ?? "", PROJECT_SNAPSHOT_FILE);
    const payload = JSON.parse(brotliDecompressSync(await fsp.readFile(snapshotFile)).toString("utf8")) as {
      filesSignature: string;
      unlistedPythonBindings?: string | null;
    };
    const manifest = await loadManifest(root, MODULE_OPTIONS);
    payload.filesSignature = projectSnapshotFilesSignature(new Map(Object.entries(manifest?.files ?? {})), root);
    delete payload.unlistedPythonBindings;
    await fsp.writeFile(snapshotFile, brotliCompressSync(JSON.stringify(payload)));
  }

  it("is not read as proof that no unlisted module is bound when an older build wrote it", async () => {
    const root = await roots.create("cg-py-older-snapshot-");
    await writeFiles(root, MODULE_FILES);
    const graphSnapshot = detailedSymbolGraphSnapshotPath(root, MODULE_OPTIONS);
    const initial = await loadOnce(root);
    expect(hiddenKind(initial)).toEqual(["hidden:import"]);
    const earlierGraph = await fsp.readFile(graphSnapshot);

    // The ignored module appears and the index is built again. An older build left no digest for its binding, and its
    // signature is the one that the earlier graph snapshot carries.
    await writeFiles(root, { "pkg/hidden.py": "def run():\n    return 1\n" });
    await dropIndexKeepingGraphSnapshot(initial);
    const built = await buildProjectIndexIncremental(root, MODULE_OPTIONS);
    expect(bindings(built, root)["user.py"]?.[0]).toBe("namespace hidden <- pkg -> pkg/hidden.py");
    await rewriteAsOlderBuild(root, built);

    const reopened = await loadOnce(root);
    expect(hiddenKind(reopened)).toEqual(["hidden:namespaceImport"]);
    expect(hiddenKind(reopened)).toEqual(hiddenKind(await coldSnapshot(root)));
    expect((await fsp.readFile(graphSnapshot)).equals(earlierGraph)).toBe(false);
  });

  it.each([
    { name: "an ignored module that is still there", hidden: "kept", sidecar: true, kind: "namespaceImport" },
    { name: "an ignored module that was deleted", hidden: "deleted", sidecar: true, kind: "import" },
    { name: "an ignored module that was never there", hidden: "never", sidecar: true, kind: "import" },
    { name: "a missing detailed graph", hidden: "deleted", sidecar: false, kind: "import" },
  ] as const)(
    "binds what a cold build binds when an older build wrote the snapshot: $name",
    async ({ hidden, kind, sidecar }) => {
      const root = await roots.create("cg-py-older-snapshot-bound-");
      await writeFiles(root, MODULE_FILES);
      if (hidden !== "never") await writeFiles(root, { "pkg/hidden.py": "def run():\n    return 1\n" });
      const written = await loadOnce(root);
      expect(hiddenKind(written)).toEqual([hidden === "never" ? "hidden:import" : "hidden:namespaceImport"]);
      await rewriteAsOlderBuild(root, written.index);

      // Both artifacts came from the same old binding and use the same unsigned identity.
      const manifest = await loadManifest(root, MODULE_OPTIONS);
      if (!manifest) throw new Error("Missing manifest for legacy snapshot");
      const unsigned = projectSnapshotFilesSignature(new Map(Object.entries(manifest.files)), root);
      await writeDetailedSymbolGraphSnapshot(
        root,
        MODULE_OPTIONS,
        { ...written.index, projectSnapshotIdentity: createProjectSnapshotIdentity(unsigned, MODULE_OPTIONS) },
        written.symbolGraph,
      );
      if (!sidecar) await fsp.rm(detailedSymbolGraphSnapshotPath(root, MODULE_OPTIONS));
      if (hidden === "deleted") await fsp.rm(path.join(root, "pkg", "hidden.py"));

      const cold = await coldSnapshot(root);
      expect(hiddenKind(cold)).toEqual([`hidden:${kind}`]);
      // The first session extracts the importer again where it must; the second opens what the first one wrote.
      for (const opening of ["first", "second"]) {
        const reopened = await loadOnce(root);
        expect(hiddenKind(reopened), opening).toEqual(hiddenKind(cold));
        expect(bindings(reopened.index, root)["user.py"], opening).toEqual(bindings(cold.index, root)["user.py"]);
        expect(await probeAnswers(root, reopened, MODULE_PROBE), opening).toEqual(MODULE_ANSWERS);
      }
    },
  );

  it("is written again once by the build that does not trust it, and reused after that", async () => {
    const root = await roots.create("cg-py-older-snapshot-resigned-");
    await writeFiles(root, MODULE_FILES);
    const first = await buildProjectIndexIncremental(root, MODULE_OPTIONS);
    const snapshotFile = path.join(first.cacheRootDir ?? "", PROJECT_SNAPSHOT_FILE);
    const rewritten = async (): Promise<boolean> => (await fsp.stat(snapshotFile)).mtime.getTime() > LONG_AGO.getTime();

    // Nothing unlisted is bound, so the older snapshot says nothing wrong, but it does not say that either.
    await rewriteAsOlderBuild(root, first);
    await fsp.utimes(snapshotFile, LONG_AGO, LONG_AGO);
    await buildProjectIndexIncremental(root, MODULE_OPTIONS);
    expect(await rewritten()).toBe(true);

    await fsp.utimes(snapshotFile, LONG_AGO, LONG_AGO);
    const report: BuildReport = { timings: {} };
    await buildProjectIndexIncremental(root, { ...MODULE_OPTIONS, report });
    expect(report.files?.cached).toBe(report.files?.total);
    expect(await rewritten()).toBe(false);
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

  it("signs that no unlisted files are bound through imports", async () => {
    const root = await roots.create("cg-py-signing-listed-");
    await writeFiles(root, NAMESPACE_FILES);
    const index = await buildProjectIndex(root, { ...SETTINGS, cache: "memory" });
    const entries = index.manifestEntries ?? new Map();
    expect(entries.size).toBe(Object.keys(NAMESPACE_FILES).length);
    const signed = signProjectIndexSnapshot(index, entries, root, undefined);
    expect(signed.unlistedPythonBindings).toBeNull();
    expect(signed.filesSignature).not.toBe(projectSnapshotFilesSignature(entries, root));
  });

  it("is signed by the ignored Python file an import binds", async () => {
    const root = await roots.create("cg-py-signing-ignored-");
    await writeFiles(root, IGNORED_FILES);
    const index = await buildProjectIndex(root, { ...SETTINGS, cache: "memory" });
    const entries = index.manifestEntries ?? new Map();
    expect(bindings(index, root)["user.py"]).toEqual([
      "namespace hidden <- pkg -> pkg/hidden.py",
      "namespace other <- pkg -> pkg/other.py",
    ]);
    const signed = signProjectIndexSnapshot(index, entries, root, undefined);
    expect(signed.unlistedPythonBindings).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.filesSignature).not.toBe(projectSnapshotFilesSignature(entries, root));
  });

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

  it("is reused by an update that changes nothing, while an import binds an ignored file", async () => {
    const root = await roots.create("cg-py-reuse-ignored-");
    await writeFiles(root, IGNORED_FILES);
    const options = { ...SETTINGS, cache: "disk" } as const;
    const first = await buildProjectIndexIncremental(root, options);
    expect(bindings(first, root)["user.py"]?.[0]).toBe("namespace hidden <- pkg -> pkg/hidden.py");
    await backdateSnapshot(first);
    const second = await buildProjectIndexIncremental(root, options);
    expect(bindings(second, root)["user.py"]?.[0]).toBe("namespace hidden <- pkg -> pkg/hidden.py");
    expect(await snapshotRewritten(second)).toBe(false);
  });
});
