import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getUnresolvedImports } from "../src/graphs/unresolved.js";
import { buildProjectIndex, buildProjectIndexIncremental, collectGraph } from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { PYTHON_SRC_FLIT } from "./helpers/python-src-layout-fixture.js";
import {
  WARM_BUILDS,
  definitionLocation,
  moveFile,
  probeAnswers,
  requestAt,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type CheckedBuild,
  type WarmBuild,
} from "./helpers/warm-builds.js";

const PYTHON_MONOREPO_MANIFEST = '[project]\nname = "PKG"\nversion = "0.0.1"\n';

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());

const FUNCTION = "def render():\n    return 1\n";
const USE = "import palette as colors\n\ndef draw():\n    return colors.render()\n";
const site = { line: 4, token: "render" };

type ImportCase = {
  name: string;
  importer: string;
  source: string;
  files: Record<string, string>;
  specifier: string;
  /** Undefined when no file in the tree can satisfy the import. */
  target: string | undefined;
  decoy: string;
  /** A from-import can keep its package edge even without the named child. */
  packageEdge?: string;
  stdlib?: true;
  /** The line of a name that stays open without the module. A member of a missing module is one of a package. */
  openNameLine?: number;
};

const cases: ImportCase[] = [
  {
    name: "absolute alias in a regular package",
    importer: "pkg/run.py",
    source: USE,
    files: { "pkg/__init__.py": "" },
    specifier: "palette",
    target: "palette.py",
    decoy: "pkg/palette.py",
  },
  {
    name: "absolute import under an uninitialized namespace directory",
    importer: "pkg/namespace/run.py",
    source: USE,
    files: { "pkg/__init__.py": "" },
    specifier: "palette",
    target: "palette.py",
    decoy: "pkg/palette.py",
  },
  {
    name: "absolute import from the project root with an initializer",
    importer: "run.py",
    source: USE,
    files: { "__init__.py": "" },
    specifier: "palette",
    target: "palette.py",
    decoy: "other/palette.py",
  },
  {
    name: "absolute import of the importing file's stdlib namesake",
    importer: "pkg/logging.py",
    source: `${USE.replace("palette", "logging")}${FUNCTION}`,
    files: { "pkg/__init__.py": "" },
    specifier: "logging",
    target: "logging.py",
    decoy: "pkg/logging.py",
    stdlib: true,
  },
  {
    name: "absolute named import in an initialized stub package",
    importer: "pkg/run.pyi",
    source: "from palette import render\n\ndef draw():\n    return render()\n",
    openNameLine: 1,
    files: { "pkg/__init__.pyi": "" },
    specifier: "palette",
    target: "palette.pyi",
    decoy: "pkg/palette.pyi",
  },
  {
    name: "absolute star import in a package initializer",
    importer: "pkg/__init__.py",
    source: "from palette import *\n\ndef draw():\n    return render()\n",
    openNameLine: 4,
    files: {},
    specifier: "palette",
    target: "palette.py",
    decoy: "pkg/palette.py",
  },
  {
    name: "type-only absolute import",
    importer: "pkg/run.py",
    source:
      "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from palette import render\ndef draw(): render()\n",
    openNameLine: 3,
    files: { "pkg/__init__.py": "" },
    specifier: "palette",
    target: "palette.py",
    decoy: "pkg/palette.py",
  },
  {
    name: "sibling of a standalone script",
    importer: "scripts/run.py",
    source: USE,
    files: {},
    specifier: "palette",
    target: "scripts/palette.py",
    decoy: "other/palette.py",
  },
  {
    name: "sibling of a pytest test without an initializer",
    importer: "tests/test_draw.py",
    source: USE,
    files: {},
    specifier: "palette",
    target: "tests/palette.py",
    decoy: "other/palette.py",
  },
  {
    name: "qualified self-import from the declared source root",
    importer: "src/widget/palette.py",
    source: "import widget.palette as colors\n\ndef draw():\n    return colors.render()\n",
    files: { "pyproject.toml": PYTHON_SRC_FLIT, "src/widget/__init__.py": "" },
    specifier: "widget.palette",
    target: "src/widget/palette.py",
    decoy: "src/widget/widget/palette.py",
    packageEdge: "src/widget/palette.py",
  },
  {
    name: "relative import beside a root-level namesake",
    importer: "pkg/run.py",
    source: "from .palette import render\n\ndef draw():\n    return render()\n",
    openNameLine: 1,
    files: { "pkg/__init__.py": "" },
    specifier: ".palette",
    target: "pkg/palette.py",
    decoy: "palette.py",
  },
  {
    name: "absolute import of a stdlib namesake in a monorepo package",
    importer: "packages/a/pkg/run.py",
    source: "import logging\n\ndef draw():\n    return logging.render()\n",
    files: {
      "packages/a/pyproject.toml": PYTHON_MONOREPO_MANIFEST.replace("PKG", "a"),
      "packages/b/pyproject.toml": PYTHON_MONOREPO_MANIFEST.replace("PKG", "b"),
      "packages/a/pkg/__init__.py": "",
    },
    specifier: "logging",
    target: undefined,
    decoy: "packages/a/pkg/logging.py",
    stdlib: true,
  },
];

type TargetedCase = ImportCase & { target: string };

function hasTarget(row: ImportCase): row is TargetedCase {
  return !!row.target;
}

describe("Python import roots", () => {
  it.each(cases)("uses only the real target for $name", async (row) => {
    const root = await roots.create("cg-python-absolute-");
    const files = { ...row.files, [row.decoy]: FUNCTION, [row.importer]: row.source };
    await writeFiles(root, files);
    for (const withTarget of row.target ? [false, true] : [false]) {
      const target = withTarget ? row.target : undefined;
      if (target) {
        await writeFiles(root, { [target]: target === row.importer ? row.source + FUNCTION : FUNCTION });
      }
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const declarations = [{ file: row.decoy, line: row.decoy === row.importer ? 5 : 1, token: "render" }];
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file: row.importer, ...site }],
        declarations,
        rename: true,
      });
      const targetLine = row.target === row.importer ? 5 : 1;
      expect(answers.gotos).toEqual([target ? `${target}:${targetLine}:5` : "not_found"]);
      const decoySite = `${row.decoy}:${declarations[0]!.line}:5`;
      const openLine = target ? undefined : row.openNameLine;
      const openColumn = openLine && row.source.split("\n")[openLine - 1]!.indexOf(site.token) + 1;
      const unaccountedOccurrence = openLine && `${row.importer}:${openLine}:${openColumn}`;
      expect(answers.references).toEqual([
        {
          coverage: unaccountedOccurrence ? "partial" : "complete",
          sites: [decoySite],
          ...(unaccountedOccurrence ? { unaccountedOccurrence } : {}),
        },
      ]);
      expect(answers.renames).toEqual([{ safe: !unaccountedOccurrence, sites: [decoySite] }]);
      expect(answers.calls.some((call) => call.startsWith(`${row.importer}:draw -> ${row.decoy}:render`))).toBe(false);
      const filesOnDisk = [...Object.keys(files), ...(target ? [target] : [])];
      const standalone = await collectGraph(
        root,
        [...new Set(filesOnDisk)].map((file) => path.join(root, file)),
      );
      const expected = row.packageEdge ?? target ?? `external:${row.specifier}`;
      for (const graph of [index.graph, standalone]) {
        const relative = (file: string): string => normalizePath(path.relative(root, file));
        const targets = graph.edges
          .filter((edge) => relative(edge.from) === row.importer && edge.raw === row.specifier)
          .map((edge) => (edge.to.type === "file" ? relative(edge.to.path) : `external:${edge.to.name}`));
        expect(targets).toEqual([expected]);
        const unresolved = getUnresolvedImports(graph, { projectRoot: root }).find(
          ({ name }) => name === row.specifier,
        );
        const reportsMissing = !target && !row.packageEdge && !row.stdlib;
        expect(unresolved?.importers.map(({ file }) => relative(file)) ?? []).toEqual(
          reportsMissing ? [row.importer] : [],
        );
      }
    }
  });

  it.each(cases.filter(hasTarget))(
    "reports the use as a reference, rename edit and call of the real target for $name",
    async (row) => {
      const root = await roots.create("cg-python-absolute-");
      const { target } = row;
      await writeFiles(root, {
        ...row.files,
        [row.decoy]: FUNCTION,
        [row.importer]: row.source,
        [target]: target === row.importer ? row.source + FUNCTION : FUNCTION,
      });
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const targetLine = target === row.importer ? 5 : 1;
      const decoyLine = row.decoy === row.importer ? 5 : 1;
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file: row.importer, ...site }],
        declarations: [
          { file: target, line: targetLine, token: "render" },
          { file: row.decoy, line: decoyLine, token: "render" },
        ],
        rename: true,
      });
      const use = await requestAt(root, { file: row.importer, ...site });
      const useSite = `${row.importer}:${use.line}:${use.column}`;
      const targetSite = `${target}:${targetLine}:5`;
      const decoySite = `${row.decoy}:${decoyLine}:5`;
      expect(answers.references).toEqual([
        { coverage: "complete", sites: expect.arrayContaining([targetSite, useSite]) },
        { coverage: "complete", sites: [decoySite] },
      ]);
      expect(answers.renames).toEqual([
        { safe: true, sites: expect.arrayContaining([targetSite, useSite]) },
        { safe: true, sites: [decoySite] },
      ]);
      const callsAtUse = (callee: string): string[] =>
        answers.calls.filter((call) => call.includes(` -> ${callee}:render @${row.importer}:${use.line}:`));
      const toTarget = callsAtUse(target);
      expect(toTarget).toHaveLength(1);
      expect(toTarget[0]!.startsWith(`${row.importer}:`)).toBe(true);
      expect(callsAtUse(row.decoy)).toEqual([]);
    },
  );

  it("does not find a package through the manifest of a folder that is a package itself", async () => {
    const root = await roots.create("cg-python-absolute-");
    const importer = "example/widget/__init__.py";
    const views = ["example/widget/views.py", "example/widget/widget/views.py"];
    await writeFiles(root, {
      "example/__init__.py": "",
      "example/pyproject.toml": PYTHON_SRC_FLIT,
      [importer]: "from widget import views\n\ndef draw():\n    return views.render()\n",
      ...Object.fromEntries(views.map((file) => [file, FUNCTION])),
    });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
    const answers = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [{ file: importer, ...site }],
      declarations: views.map((file) => ({ file, line: 1, token: "render" })),
      rename: true,
    });
    expect(answers.gotos).toEqual(["not_found"]);
    expect(answers.references).toEqual(views.map((file) => ({ coverage: "complete", sites: [`${file}:1:5`] })));
    const targets = index.graph.edges.filter(({ raw }) => raw === "widget").map(({ to }) => to);
    expect(targets).toEqual([{ type: "external", name: "widget" }]);
  });

  it("looks beside the outermost package before it looks in the project", async () => {
    const root = await roots.create("cg-python-absolute-");
    // `plugins/namespace` has no initializer, so `entry` is a package by itself.
    const importer = "plugins/namespace/entry/__init__.py";
    await writeFiles(root, { "plugins/__init__.py": "", "palette.py": FUNCTION, [importer]: USE });
    for (const target of ["palette.py", "plugins/namespace/palette.py"]) {
      await writeFiles(root, { [target]: FUNCTION });
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file: importer, ...site }],
        declarations: [{ file: target, line: 1, token: "render" }],
        rename: true,
      });
      const sites = [`${target}:1:5`, `${importer}:4:19`].sort();
      expect(answers.gotos).toEqual([`${target}:1:5`]);
      expect(answers.references).toEqual([{ coverage: "complete", sites }]);
      expect(answers.renames).toEqual([{ safe: true, sites }]);
      expect(answers.calls).toEqual([expect.stringContaining(`${importer}:draw -> ${target}:render`)]);
    }
  });

  const reopened: WarmBuild = {
    name: "reopened disk update",
    build: (root, report) => {
      closeDiskCacheDatabase(root);
      return buildProjectIndexIncremental(root, { cache: "disk", threads: 1, logLevel: "silent", report });
    },
  };
  const warmModes = [...WARM_BUILDS, reopened];

  const sibling = "pkg/palette.py";
  const rootPalette = "palette.py";
  const importers = ["pkg/run.py", "pkg/sub/run.py", "pkg/namespace/run.py"];
  const initializer = "pkg/__init__.py";

  /**
   * Walks the package, sibling and root-level module changes that move the three importers between the sibling, the
   * root-level module and no module, and runs `verify` on a warm build checked against a cold build at each step.
   * `expected` gives the module that an importer reaches, if any. A file looks beside its outermost package first and then
   * in the project. So while `pkg` is no package, the sibling serves `pkg/run.py` and the package `pkg/sub`, and never the
   * plain folder `pkg/namespace`.
   */
  async function walkPackageChanges(
    warm: WarmBuild,
    verify: (result: CheckedBuild, root: string, expected: (importer: string) => string | undefined) => Promise<void>,
  ): Promise<void> {
    const root = await roots.create("cg-python-absolute-cache-");
    const held = "pkg/held.py";
    await writeFiles(root, {
      [importers[0]!]: USE,
      [importers[1]!]: USE,
      [importers[2]!]: USE,
      [sibling]: FUNCTION,
      "pkg/sub/__init__.py": "",
    });
    const check = async (near: string | undefined, far = near === sibling ? undefined : near) =>
      verify(await warmMatchingCold(warm, root), root, (importer) => (importer === importers[2] ? far : near));
    const stubInitializer = `${initializer}i`;
    try {
      await check(sibling);
      await writeFiles(root, { [initializer]: "" });
      await check(undefined);
      await moveFile(root, initializer, held);
      await check(sibling);
      await moveFile(root, held, initializer);
      await check(undefined);
      await fsp.unlink(path.join(root, initializer));
      await check(sibling);
      await writeFiles(root, { [stubInitializer]: "" });
      await check(undefined);
      await fsp.unlink(path.join(root, stubInitializer));
      await check(sibling);
      await fsp.unlink(path.join(root, sibling));
      await check(undefined);
      await writeFiles(root, { [sibling]: FUNCTION });
      await check(sibling);
      // With an initializer `pkg` is the outermost package, and only the root-level module is left.
      await writeFiles(root, { [rootPalette]: FUNCTION });
      await check(sibling, rootPalette);
      await writeFiles(root, { [initializer]: "" });
      await check(rootPalette);
      await fsp.unlink(path.join(root, rootPalette));
      await check(undefined);
      await writeFiles(root, { [rootPalette]: FUNCTION });
      await check(rootPalette);
      await fsp.unlink(path.join(root, initializer));
      await check(sibling, rootPalette);
      await fsp.unlink(path.join(root, rootPalette));
      await check(sibling);
    } finally {
      closeDiskCacheDatabase(root);
    }
  }

  it.each(warmModes)("tracks package and sibling changes in a $name", async (warm) => {
    await walkPackageChanges(warm, async (result, root, expected) => {
      for (const file of importers) {
        const target = expected(file);
        expect(await definitionLocation(result, root, { file, ...site })).toBe(target && `${target}:1`);
      }
    });
  });

  it.each(warmModes)("moves references, renames and calls with the import root in a $name", async (warm) => {
    await walkPackageChanges(warm, async (result, root, expected) => {
      const exists = (file: string): Promise<boolean> =>
        fsp.access(path.join(root, file)).then(
          () => true,
          () => false,
        );
      const declarations = [];
      for (const file of [sibling, rootPalette]) {
        if (await exists(file)) declarations.push({ file, line: 1, token: "render" });
      }
      const probe = { uses: importers.map((file) => ({ file, ...site })), declarations, rename: true, detail: true };
      const answers = await probeAnswers(root, await snapshotOf(root, result.index), probe);
      expect(answers).toEqual(await probeAnswers(root, await snapshotOf(root, result.cold), probe));
      const sitesOf = (file: string): string[] => {
        const users = importers.filter((importer) => expected(importer) === file);
        return [`${file}:1:5`, ...users.map((importer) => `${importer}:4:19`)].sort();
      };
      expect(answers.references).toEqual(
        declarations.map(({ file }) => ({ coverage: "complete", sites: sitesOf(file) })),
      );
      expect(answers.renames).toEqual(
        declarations.map(({ file }) => ({ safe: true, sites: sitesOf(file), warnings: [] })),
      );
      const reached = importers.filter((file) => expected(file));
      expect(answers.calls).toEqual(
        reached.map((file) => `${file}:draw -> ${expected(file)}:render @${file}:4:12`).sort(),
      );
    });
  });
});
