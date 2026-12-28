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
import { useTypeScriptEngine } from "./helpers/engine.js";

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
  /** The rename preview stays unsafe: it does not edit the name inside a from-import. */
  unsafeRename?: true;
  /** A same-name import token comes before the call when the module is absent. */
  unboundNameLine?: number;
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
    unboundNameLine: 1,
    files: { "pkg/__init__.pyi": "" },
    specifier: "palette",
    target: "palette.pyi",
    decoy: "pkg/palette.pyi",
    unsafeRename: true,
  },
  {
    name: "absolute star import in a package initializer",
    importer: "pkg/__init__.py",
    source: "from palette import *\n\ndef draw():\n    return render()\n",
    files: {},
    specifier: "palette",
    target: "palette.py",
    decoy: "pkg/palette.py",
    unsafeRename: true,
  },
  {
    name: "type-only absolute import",
    importer: "pkg/run.py",
    source:
      "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from palette import render\ndef draw(): render()\n",
    unboundNameLine: 3,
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
    name: "manifest-rooted import of an initializer's own package",
    importer: "example/widget/__init__.py",
    source: "from widget import views\n\ndef draw():\n    return views.render()\n",
    files: { "example/__init__.py": "", "example/pyproject.toml": PYTHON_SRC_FLIT },
    specifier: "widget",
    target: "example/widget/views.py",
    decoy: "example/widget/widget/views.py",
    packageEdge: "example/widget/__init__.py",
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
    name: "absolute import beside an initializer-chain gap",
    importer: "plugins/namespace/entry/__init__.py",
    source: USE,
    files: { "plugins/__init__.py": "" },
    specifier: "palette",
    target: "palette.py",
    decoy: "plugins/namespace/palette.py",
  },
  {
    name: "relative import beside a root-level namesake",
    importer: "pkg/run.py",
    source: "from .palette import render\n\ndef draw():\n    return render()\n",
    unboundNameLine: 1,
    files: { "pkg/__init__.py": "" },
    specifier: ".palette",
    target: "pkg/palette.py",
    decoy: "palette.py",
    unsafeRename: true,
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

/**
 * A module that imports itself by an absolute alias is left out: its use of the alias resolves for go-to-definition and
 * the call graph, but the declaration's references and rename edits miss it (the same on the base build).
 */
function hasSeparateTarget(row: ImportCase): row is TargetedCase {
  return !!row.target && row.target !== row.importer;
}

describe("Python import roots", () => {
  it.each(cases)("uses only the real target for $name", async (row) => {
    useTypeScriptEngine(
      "a Python list that needs no doubt",
      /absolute alias in a regular package|absolute import under an uninitialized namespace directory|absolute import from the project root with an initializer|absolute import of the importing file\\'s stdlib namesake|sibling of a standalone script|sibling of a pytest test without an initializer|manifest-rooted import of an initializer\\'s own package|qualified self-import from the declared source root|absolute import beside an initializer-chain gap|absolute import of a stdlib namesake in a monorepo package/,
    );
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
      const witnessLine = row.unboundNameLine ?? site.line;
      const witnessColumn = row.source.split("\n")[witnessLine - 1]!.indexOf(site.token) + 1;
      const unaccountedOccurrence = target ? undefined : `${row.importer}:${witnessLine}:${witnessColumn}`;
      expect(answers.references).toEqual([
        {
          coverage: unaccountedOccurrence ? "partial" : "complete",
          sites: [decoySite],
          ...(unaccountedOccurrence ? { unaccountedOccurrence } : {}),
        },
      ]);
      expect(answers.renames).toEqual([{ safe: !!target, sites: [decoySite] }]);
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

  it.each(cases.filter(hasSeparateTarget))(
    "reports the use as a reference, rename edit and call of the real target for $name",
    async (row) => {
      useTypeScriptEngine(
        "the partners of a Python name",
        /absolute named import in an initialized stub package|absolute star import in a package initializer|manifest-rooted import of an initializer\\'s own package|absolute import beside an initializer-chain gap|relative import beside a root-level namesake/,
      );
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
        { safe: !row.unsafeRename, sites: expect.arrayContaining([targetSite, useSite]) },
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
   * `expected` is the module every importer reaches, or undefined when none is reachable. The project root is searched
   * before a package directory, so a root-level module wins over the sibling whether or not the package has an
   * initializer.
   */
  async function walkPackageChanges(
    warm: WarmBuild,
    verify: (result: CheckedBuild, root: string, expected: string | undefined) => Promise<void>,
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
    const check = async (expected: string | undefined) => verify(await warmMatchingCold(warm, root), root, expected);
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
      // A root-level module takes the imports from the sibling, with or without an initializer.
      await writeFiles(root, { [rootPalette]: FUNCTION });
      await check(rootPalette);
      await writeFiles(root, { [initializer]: "" });
      await check(rootPalette);
      await fsp.unlink(path.join(root, rootPalette));
      await check(undefined);
      await writeFiles(root, { [rootPalette]: FUNCTION });
      await check(rootPalette);
      await fsp.unlink(path.join(root, initializer));
      await check(rootPalette);
      await fsp.unlink(path.join(root, rootPalette));
      await check(sibling);
    } finally {
      closeDiskCacheDatabase(root);
    }
  }

  it.each(warmModes)("tracks package and sibling changes in a $name", async (warm) => {
    useTypeScriptEngine("a Python project in another one");
    await walkPackageChanges(warm, async (result, root, expected) => {
      for (const file of importers) {
        expect(await definitionLocation(result, root, { file, ...site })).toBe(expected && `${expected}:1`);
      }
    });
  });

  it.each(warmModes)("moves references, renames and calls with the import root in a $name", async (warm) => {
    useTypeScriptEngine("a Python project in another one");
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
      const useSites = importers.map((file) => `${file}:4:19`);
      const sitesOf = (file: string): string[] =>
        file === expected ? [`${file}:1:5`, ...useSites].sort() : [`${file}:1:5`];
      const unaccountedOccurrence = expected ? undefined : "pkg/namespace/run.py:4:19";
      expect(answers.references).toEqual(
        declarations.map(({ file }) => ({
          coverage: unaccountedOccurrence ? "partial" : "complete",
          sites: sitesOf(file),
          ...(unaccountedOccurrence ? { unaccountedOccurrence } : {}),
        })),
      );
      expect(answers.renames).toEqual(
        declarations.map(({ file }) => ({
          safe: !unaccountedOccurrence,
          sites: sitesOf(file),
          warnings: unaccountedOccurrence ? [`unaccounted_occurrence:${unaccountedOccurrence}`] : [],
        })),
      );
      expect(answers.calls).toEqual(
        expected ? importers.map((file) => `${file}:draw -> ${expected}:render @${file}:4:12`).sort() : [],
      );
    });
  });
});
