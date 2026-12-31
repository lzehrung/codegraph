import os from "node:os";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import path from "node:path";
import fsp from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import {
  buildProjectIndex,
  collectImportsForFile,
  collectLocalsAndExportsFromSource,
  parseFile,
  findReferencesById,
  symbolId,
  SymbolKind,
} from "../../src/indexer.js";
import { expectFileInIndex, findSymbolsByName } from "../test-utils.js";
import { buildSymbolGraphDetailed, collectGraph, findReferences, goToDefinition } from "../../src/index.js";
import { PY_SUPPORT } from "../../src/languages.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { getUnresolvedImports } from "../../src/graphs/unresolved.js";
import { collectModuleSpecifiersFromSource } from "../../src/graphs.js";
import { exportedNameOf } from "../helpers/narrow.js";
import { PYTHON_DOTTED_IMPORT_FILES, expectPythonDottedImports } from "../helpers/python-dotted-import-fixture.js";
import { writeFixtureFiles } from "./callable-consumer-fixtures.js";
import {
  PYTHON_SRC_DIRECT,
  PYTHON_SRC_FLIT,
  PYTHON_SRC_INSIDE_FILES,
  PYTHON_SRC_INSIDE_USES,
  PYTHON_SRC_LAYOUT_FILES,
  PYTHON_SRC_USE,
} from "../helpers/python-src-layout-fixture.js";
import { probeAnswers, requestAt, snapshotOf } from "../helpers/warm-builds.js";
import { expectPythonSignatureRenameAndCalls, PYTHON_SIGNATURE_SOURCES } from "../helpers/python-signature-fixture.js";
import { expectPythonAttributeConsumers, PYTHON_ATTRIBUTE_SOURCES } from "../helpers/python-attribute-fixture.js";
import { expectGoto, expectReferences, placeOf, withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import {
  expectPythonDecoratedCalls,
  PYTHON_DECORATED_CASES,
  PYTHON_DECORATED_EXPORT_SOURCES,
  PYTHON_DECORATED_SOURCES,
} from "../helpers/python-decorated-definition-fixture.js";
import {
  expectPythonModuleExports,
  PYTHON_MODULE_EXPORT_SOURCES,
  PYTHON_MODULE_REBIND_SOURCES,
  pythonModuleRebindSites,
} from "../helpers/python-module-export-fixture.js";
import {
  EARLY_CALLS,
  expectPythonForwardClosure,
  PYTHON_FORWARD_DECLARATION,
  PYTHON_FORWARD_REFERENCES,
  PYTHON_FORWARD_SOURCES,
} from "../helpers/python-forward-closure-fixture.js";
import {
  expectPythonConditionalClosure,
  pythonConditionalClosure,
  PYTHON_CONDITIONAL_CLOSURES,
} from "../helpers/python-conditional-closure-fixture.js";
import {
  expectPythonReboundClosure,
  pythonReboundClosure,
  PYTHON_REBOUND_CLOSURES,
} from "../helpers/python-rebound-closure-fixture.js";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { markedSource } from "../helpers/marked-source.js";
import { placeKeys } from "../helpers/rename-edits.js";
import {
  expectKeywordArgumentConsumers,
  KEYWORD_ARGUMENT_FIXTURES,
  withKeywordArgumentProject,
} from "../helpers/keyword-argument-fixture.js";

const definition: LanguageTestDefinition = {
  id: "python",
  samples: [
    {
      name: "chunks Python with docstrings",
      sourceFile: "python.sample.py",
      exactChunks: [
        { type: "docstring", kind: "comment", startLine: 1, endLine: 2 },
        { type: "imports", kind: "import", startLine: 3, endLine: 3 },
        { type: "imports", kind: "import", startLine: 4, endLine: 5 },
        { type: "module_var", kind: "variable", name: "CONFIG_PATH", startLine: 6, endLine: 7 },
        { type: "class", kind: "class", name: "Foo", startLine: 8, endLine: 17 },
        // A function defined in a class is a method; one at module level stays a function.
        { type: "function", kind: "method", name: "method", startLine: 11, endLine: 17 },
        { type: "function", kind: "function", name: "top_level", startLine: 18, endLine: 22 },
      ],
    },
  ],
  parity: {
    sampleDir: "python",
    exact: {
      dependencyGraph: [
        {
          from: "relative-imports.py",
          to: { type: "file", path: "helpers.py" },
        },
        {
          from: "relative-imports.py",
          to: { type: "file", path: "utils.py" },
        },
        {
          from: "utils.py",
          to: { type: "file", path: "helpers.py" },
        },
        {
          from: "package_exports/__init__.py",
          to: { type: "file", path: "package_exports/values.py" },
        },
        {
          from: "package_consumer.py",
          to: { type: "file", path: "package_exports/__init__.py" },
        },
      ],
      references: [
        {
          name: "finds package __all__ alias references",
          file: "package_exports/values.py",
          line: 1,
          column: 5,
          references: [
            { file: "package_exports/values.py", line: 1 },
            { file: "package_exports/__init__.py", line: 1 },
            { file: "package_consumer.py", line: 1 },
            { file: "package_consumer.py", line: 3 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves a match keyword-pattern bound variable from its usage site",
        file: "match_patterns.py",
        line: 10,
        column: 20,
        expectedDefinition: { file: "match_patterns.py", line: 9 },
      },
      {
        name: "go to definition resolves an __all__ package alias from a consumer",
        file: "package_consumer.py",
        line: 3,
        column: 10,
        expectedDefinition: { file: "package_exports/values.py", line: 1 },
      },
    ],
  },
};

runLanguageTests(definition);

it("keeps Python keyword labels out of local rename edits, including beside dictionary and unpacked values", async () => {
  const fixture = KEYWORD_ARGUMENT_FIXTURES.python;
  await withKeywordArgumentProject(fixture, async (root) => {
    await expectKeywordArgumentConsumers(root, await buildProjectIndex(root, { cache: "off" }), fixture);
  });
});

it("links calls to decorated Python declarations, not same-named variables", async () => {
  await withBatch3Fixture("cg-python-decorated-calls-", PYTHON_DECORATED_SOURCES, async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off" });
    expectPythonDecoratedCalls(fixture, index, await buildSymbolGraphDetailed(index));
  });
});

it("resolves calls to a later sibling def from nested Python functions", async () => {
  await withBatch3Fixture("cg-python-forward-closure-", PYTHON_FORWARD_SOURCES, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    await expectPythonForwardClosure(root, await snapshotOf(root, index));
  });
});

it.each(PYTHON_CONDITIONAL_CLOSURES)("keeps a nested Python read out of its $shape decoy", async (example) => {
  const fixture = pythonConditionalClosure(example);
  await withBatch3Fixture("cg-python-conditional-closure-", fixture.sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    await expectPythonConditionalClosure(root, await snapshotOf(root, index), fixture);
  });
});

it.each(PYTHON_REBOUND_CLOSURES)("resolves a Python closure case with $shape", async ({ rebind, method, reader }) => {
  const fixture = pythonReboundClosure(rebind, method, { ...(reader && { reader }) });
  await withBatch3Fixture("cg-python-rebound-closure-", fixture.sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    await expectPythonReboundClosure(root, await snapshotOf(root, index), fixture);
  });
});

it("renames neither of the two bindings that a deferred Python read can mean, and the outer import alone", async () => {
  const source = markedSource("closures.py", [
    "from fallback import helper  # outer import",
    "def factory(flag):",
    "    def reader():",
    "        return helper  # deferred use",
    "    try:",
    "        if flag:",
    "            raise ValueError()",
    "        def helper():  # enclosing def",
    "            return 1",
    "    except ValueError:",
    "        from alternate import helper  # except binding",
    "    return reader",
    "def other():",
    "    from unrelated import helper  # unrelated import",
    "    return helper  # unrelated use",
    '__all__ = ["factory", "other"]',
    "",
  ]);
  const sources = {
    [source.name]: source.text,
    "fallback.py": "def helper():\n    return 0\n",
    "alternate.py": "def helper():\n    return 2\n",
    "unrelated.py": "def helper():\n    return 3\n",
  };
  await withBatch3Fixture("cg-python-except-import-closure-", sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const use = source.site("helper", "# deferred use");
    const declarations = [
      { file: "fallback.py", line: 1, token: "helper" },
      source.site("helper", "# enclosing def"),
      { file: "alternate.py", line: 1, token: "helper" },
      { file: "unrelated.py", line: 1, token: "helper" },
    ];
    const expectedSites = [
      [declarations[0]!, source.at("helper", "# outer import")],
      [declarations[1]!, use],
      [declarations[2]!, source.at("helper", "# except binding"), use],
    ].map((sites) => placeKeys(sources, sites));
    const answers = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [use],
      declarations,
      rename: true,
      detail: true,
    });
    expect(answers.gotos).toEqual(["closures.py:8:13"]);
    expect(answers.references.slice(0, 3)).toEqual(expectedSites.map((sites) => ({ coverage: "complete", sites })));
    const blocked = placeKeys(sources, [use])[0]!;
    // The read stands for the function and for the import that replaces it, so neither takes a new name alone.
    expect(answers.renames.slice(0, 3)).toEqual([
      { safe: true, sites: expectedSites[0], warnings: [] },
      { safe: false, sites: expectedSites[1], warnings: [`unsupported_syntax:${blocked}`] },
      { safe: false, sites: expectedSites[2], warnings: [`unsupported_syntax:${blocked}`] },
    ]);
    const unrelatedSites = placeKeys(sources, [
      declarations[3]!,
      source.at("helper", "# unrelated import"),
      source.at("helper", "# unrelated use"),
    ]);
    expect(answers.references[3]).toEqual({ coverage: "complete", sites: unrelatedSites });
    expect(answers.renames[3]).toEqual({ safe: true, sites: unrelatedSites, warnings: [] });
    expect(answers.uses?.filter((edge) => edge.endsWith(` @${blocked}`))).toEqual([]);
  });
});

it("keeps defaults, globals, parameters, and locals out of a Python conditional closure", async () => {
  const source = markedSource("closures.py", [
    "from fallback import helper",
    "def factory(flag, callback=lambda: helper()):  # default lambda",
    "    def parent():",
    "        def reader():",
    "            return helper()  # deeper read",
    "        return reader",
    "    def from_global():",
    "        global helper",
    "        return helper()  # global read",
    "    def from_param(helper):  # parameter",
    "        return helper()  # parameter read",
    "    def from_local():",
    "        helper = int  # local",
    "        return helper()  # local read",
    "    if flag:",
    "        def helper():  # conditional def",
    "            return 1",
    "    return parent, from_global, from_param, from_local",
    '__all__ = ["factory"]',
    "",
  ]);
  const sources = { [source.name]: source.text, "fallback.py": "def helper():\n    return 0\n" };
  await withBatch3Fixture("cg-python-closure-boundaries-", sources, async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off" });
    const moduleBinding = { file: "fallback.py", line: 1, token: "helper" };
    await expectGoto(fixture, index, source.at("helper", "# deeper read"), source.at("helper", "# conditional def"));
    await expectGoto(fixture, index, source.at("helper", "# default lambda"), moduleBinding);
    await expectGoto(fixture, index, source.at("helper", "# global read"), moduleBinding);
    await expectGoto(fixture, index, source.at("helper", "# parameter read"), source.at("helper", "# parameter"));
    await expectGoto(fixture, index, source.at("helper", "# local read"), source.at("helper", "# local"));
  });
});

it("keeps an unrelated Python star import out of forward closure references", async () => {
  const { "factory.py": factory, "fallback.py": fallback } = PYTHON_FORWARD_SOURCES;
  const sources = {
    "factory.py": factory!.replace("from fallback import later", "from fallback import *"),
    "fallback/__init__.py": fallback!,
  };
  await withBatch3Fixture("cg-python-star-forward-", sources, async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off" });
    await expectReferences(fixture, index, PYTHON_FORWARD_DECLARATION, PYTHON_FORWARD_REFERENCES, "complete");
    await expectGoto(fixture, index, EARLY_CALLS.at("later", "# import use"), {
      file: "fallback/__init__.py",
      token: "later",
      line: 1,
    });
  });
});

it("leads a Python forward closure call to the def that is bound last", async () => {
  const sources = {
    "closures.py": [
      "from fallback import later",
      "",
      "def factory():",
      "    def first():",
      "        return later()",
      "    def later():",
      "        return 1",
      "    def later():",
      "        return 2",
      "    return first",
      "",
    ].join("\n"),
    "fallback.py": "def later():\n    return -1\n",
  };
  await withBatch3Fixture("cg-python-ambiguous-forward-", sources, async (fixture) => {
    const { root, files } = fixture;
    const use = { file: "closures.py", line: 5, token: "later" };
    const index = await buildProjectIndex(root, { cache: "off" });
    await expectGoto(fixture, index, use, { file: "closures.py", line: 8, token: "later" });
    const fallback = { file: "fallback.py", line: 1, token: "later" };
    await expectReferences(
      fixture,
      index,
      fallback,
      [fallback, { file: "closures.py", line: 1, token: "later" }],
      "partial",
    );
    const snapshot = await snapshotOf(root, index);
    let last = "";
    for (const line of [6, 8]) {
      const declaration = { file: "closures.py", line, token: "later" };
      const isLast = line === 8;
      const sites = isLast ? [use, declaration] : [declaration];
      await expectReferences(fixture, index, declaration, sites, isLast ? "complete" : "partial");
      const handle = await goToDefinition(index, { file: files["closures.py"]!, ...placeOf(sources, declaration) });
      if (handle.status !== "ok") throw new Error(`Missing declaration on line ${line}`);
      last = defNodeId(handle.definition);
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(handle.definition),
        newName: "renamed_later",
      });
      expect(rename.safe).toBe(false);
      expect(rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort()).toEqual(
        placeKeys(sources, sites),
      );
    }
    const calls = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
    expect(calls.map(({ to, site }) => [to, site?.range.start.line])).toEqual([[last, 5]]);
  });
});

it("leads eager Python reads to the later declaration that makes their name a local one", async () => {
  const source = markedSource("eager.py", [
    "from fallback import later",
    "def factory():",
    "    direct = later()  # immediate",
    "    eager = [x for x in later()]  # first iterable",
    "    @later  # decorator",
    "    def reader(value=later):  # default",
    "        return value",
    "    class Namespace:",
    "        value = later()  # class body",
    "    def later():  # declaration",
    "        return 1",
    "    return later  # bound",
  ]);
  const sources = { [source.name]: source.text, "fallback.py": PYTHON_FORWARD_SOURCES["fallback.py"]! };
  await withBatch3Fixture("cg-python-eager-closure-", sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const uses = [
      source.site("later", "# immediate"),
      source.site("later", "# first iterable"),
      { file: source.name, line: 5, token: "later" },
      source.site("later", "# default"),
      source.site("later", "# class body"),
    ];
    const markers = ["# immediate", "# first iterable", "# default", "# class body", "# declaration", "# bound"];
    const places = placeKeys(
      sources,
      markers.map((marker) => source.at("later", marker)),
    );
    const wanted = [...places, "eager.py:5:6"].sort();
    const answers = await probeAnswers(root, await snapshotOf(root, index), {
      uses,
      declarations: [source.site("later", "# declaration")],
      rename: true,
    });
    // A function that binds a name anywhere has it as its own, so none of the reads can mean the import.
    expect(answers.gotos).toEqual(Array(5).fill("eager.py:10:9"));
    expect(answers.references).toEqual([{ coverage: "complete", sites: wanted }]);
    expect(answers.renames).toEqual([{ safe: true, sites: wanted }]);
    expect(answers.calls.filter((edge) => edge.includes("-> eager.py:later @"))).toEqual([
      "eager.py:factory -> eager.py:later @eager.py:3:14",
      "eager.py:factory -> eager.py:later @eager.py:4:25",
      "eager.py:factory -> eager.py:later @eager.py:9:17",
    ]);
  });
});

it.each([
  {
    kind: "assignment",
    prelude: ["def wrap(f):", "    return f"],
    rebind: "    later = wrap(later)  # rebound",
    definitionSites: ["competitor.py:6:9", "competitor.py:8:18"],
    otherSites: ["competitor.py:5:16", "competitor.py:8:5"],
    targets: ["competitor.py:8:5"],
  },
  {
    kind: "import",
    prelude: ["# No module-level binding", ""],
    rebind: "    from fallback import later  # rebound",
    definitionSites: ["competitor.py:6:9"],
    otherSites: ["competitor.py:5:16", "competitor.py:8:26", "fallback.py:1:5"],
    targets: ["fallback.py:1:5"],
  },
  {
    kind: "conditional def",
    prelude: ["# No module-level binding", ""],
    rebind: "    if flag:\n        def later():  # rebound\n            return 2",
    definitionSites: ["competitor.py:5:16", "competitor.py:6:9"],
    otherSites: ["competitor.py:5:16", "competitor.py:9:13"],
    targets: ["competitor.py:6:9", "competitor.py:9:13"],
  },
])("keeps both sides of a Python closure $kind rebinding unsafe to rename", async (example) => {
  const source = markedSource("competitor.py", [
    ...example.prelude,
    "def factory(flag=False):",
    "    def first():",
    "        return later()  # forward",
    "    def later():  # declaration",
    "        return 1",
    ...example.rebind.split("\n"),
    "    return first",
  ]);
  const sources = { [source.name]: source.text, "fallback.py": PYTHON_FORWARD_SOURCES["fallback.py"]! };
  await withBatch3Fixture("cg-python-competing-closure-", sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const other =
      example.kind === "import" ? { file: "fallback.py", line: 1, token: "later" } : source.site("later", "# rebound");
    const snapshot = await snapshotOf(root, index);
    const use = source.site("later", "# forward");
    const answers = await probeAnswers(root, snapshot, {
      uses: [use],
      declarations: [source.site("later", "# declaration"), other],
      rename: true,
      detail: true,
    });
    expect(answers.gotos).toEqual(example.targets.slice(0, 1));
    const read = placeKeys(sources, [use])[0]!;
    const wanted = [example.definitionSites, example.otherSites];
    // A replaced declaration does not list the read, which could still mean it as long as nobody has run the rest.
    const isOpen = !example.definitionSites.includes(read);
    expect(answers.references).toEqual([
      {
        sites: wanted[0],
        ...(isOpen ? { coverage: "partial", unaccountedOccurrence: read } : { coverage: "complete" }),
      },
      { sites: wanted[1], coverage: "complete" },
    ]);
    const shared = `unsupported_syntax:${read}`;
    expect(answers.renames).toEqual([
      { safe: false, sites: wanted[0], warnings: [isOpen ? `unaccounted_occurrence:${read}` : shared] },
      { safe: false, sites: wanted[1], warnings: [shared] },
    ]);
    expect(answers.calls.filter((edge) => edge.endsWith(` @${read}`))).toEqual(
      example.targets.map((target) => `competitor.py:first -> ${target.split(":")[0]}:later @${read}`),
    );
  });
});

it("imports Python module declarations instead of same-named nested bindings", async () => {
  await withBatch3Fixture("cg-python-decorated-exports-", PYTHON_DECORATED_EXPORT_SOURCES, async (fixture) => {
    const { root, sources } = fixture;
    const index = await buildProjectIndex(root, { cache: "off" });
    const snapshot = await snapshotOf(root, index);
    for (const { declaration, uses } of PYTHON_DECORATED_CASES) {
      for (const use of uses) await expectGoto(fixture, index, use, declaration);
      const wanted = [declaration, ...uses];
      await expectReferences(fixture, index, declaration, wanted, "complete");
      const definition = await goToDefinition(index, {
        file: fixture.files[declaration.file]!,
        ...placeOf(sources, declaration),
      });
      if (definition.status !== "ok") throw new Error(`Missing declaration for ${declaration.token}`);
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(definition.definition),
        newName: `renamed_${declaration.token}`,
      });
      expect(
        rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
        declaration.token,
      ).toEqual(
        wanted
          .map((site) => {
            const { line, column } = placeOf(sources, site);
            return `${site.file}:${line}:${column}`;
          })
          .sort(),
      );
    }
    expectPythonDecoratedCalls(fixture, index, snapshot.symbolGraph);

    // An earlier export list must not keep the nested binding after the decorated declaration is seen.
    const api = sources["api.py"]!.replace("\n\n", '\n__all__ = ["Card", "render"]\n');
    await fsp.writeFile(fixture.files["api.py"]!, api);
    const listed = await buildProjectIndex(root, { cache: "off" });
    for (const { declaration, uses } of PYTHON_DECORATED_CASES) {
      for (const use of uses) {
        if (use.file === "use.py") await expectGoto(fixture, listed, use, declaration);
      }
    }
  });
  await withBatch3Fixture("cg-python-module-exports-", PYTHON_MODULE_EXPORT_SOURCES, async (fixture) => {
    await expectPythonModuleExports(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
  });
});

it("keeps a module rebinding linked to explicit global writes and imported uses", async () => {
  const { declaration, loop, globalWrite, importedRead, sites } = pythonModuleRebindSites();
  await withBatch3Fixture("cg-python-module-rebind-language-", PYTHON_MODULE_REBIND_SOURCES, async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off" });
    await expectGoto(fixture, index, globalWrite, declaration);
    await expectGoto(fixture, index, importedRead, declaration);
    await expectReferences(fixture, index, loop, sites, "complete");
  });
});

describe("Python package __all__ alias import tokens", () => {
  it("returns imported and local declaration tokens for the re-exported alias", async () => {
    const root = path.resolve(process.cwd(), "tests", "samples", "python");
    const valuesFile = path.join(root, "package_exports", "values.py").replace(/\\/g, "/");
    const initFile = path.join(root, "package_exports", "__init__.py").replace(/\\/g, "/");
    const consumerFile = path.join(root, "package_consumer.py").replace(/\\/g, "/");
    const index = await buildProjectIndex(root, { cache: "off" });
    const result = await findReferences(index, { file: valuesFile, line: 1, column: 5 });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    const initSource = await fsp.readFile(initFile, "utf8");
    const consumerSource = await fsp.readFile(consumerFile, "utf8");
    const sameFile = (left: string, right: string) => fileIdentityKey(left) === fileIdentityKey(right);
    const tokenAt = (source: string, token: string, occurrence = 0) => {
      let from = 0;
      for (let index = 0; index <= occurrence; index += 1) {
        const found = source.indexOf(token, from);
        if (found < 0) throw new Error(`token not found: ${token}`);
        if (index === occurrence) {
          return {
            column: found - (source.lastIndexOf("\n", found - 1) + 1) + 1,
            index: found,
            text: token,
          };
        }
        from = found + 1;
      }
      throw new Error(`token not found: ${token}`);
    };

    const importedInit = result.references.find(
      (reference) => sameFile(reference.file, initFile) && reference.via?.importBinding === "imported",
    );
    const localInit = result.references.find(
      (reference) => sameFile(reference.file, initFile) && reference.via?.importBinding === "local",
    );
    const importedConsumer = result.references.find(
      (reference) => sameFile(reference.file, consumerFile) && reference.via?.importBinding === "imported",
    );
    const localConsumer = result.references.find(
      (reference) => sameFile(reference.file, consumerFile) && reference.via?.importBinding === "local",
    );
    const usage = result.references.find(
      (reference) =>
        sameFile(reference.file, consumerFile) &&
        reference.range.start.line === 3 &&
        reference.via?.importBinding === undefined,
    );
    const definition = result.references.find(
      (reference) =>
        sameFile(reference.file, valuesFile) &&
        reference.range.start.line === 1 &&
        reference.via?.importBinding === undefined,
    );

    const expectedImportedInit = tokenAt(initSource, "source_value");
    const expectedLocalInit = tokenAt(initSource, "public_value");
    const expectedImportedConsumer = tokenAt(consumerSource, "public_value");
    const expectedLocalConsumer = tokenAt(consumerSource, "selected_value");
    const expectedUsage = tokenAt(consumerSource, "selected_value", 1);

    expect(importedInit?.range.start.column).toBe(expectedImportedInit.column);
    expect(initSource.slice(importedInit!.range.start.index!, importedInit!.range.end.index!)).toBe("source_value");
    expect(localInit?.range.start.column).toBe(expectedLocalInit.column);
    expect(initSource.slice(localInit!.range.start.index!, localInit!.range.end.index!)).toBe("public_value");
    expect(importedConsumer?.range.start.column).toBe(expectedImportedConsumer.column);
    expect(consumerSource.slice(importedConsumer!.range.start.index!, importedConsumer!.range.end.index!)).toBe(
      "public_value",
    );
    expect(localConsumer?.range.start.column).toBe(expectedLocalConsumer.column);
    expect(consumerSource.slice(localConsumer!.range.start.index!, localConsumer!.range.end.index!)).toBe(
      "selected_value",
    );
    expect(usage?.range.start.column).toBe(expectedUsage.column);
    expect(definition).toBeDefined();
    expect(localInit?.range.start.column).not.toBe(importedInit?.range.start.column);
    expect(localConsumer?.range.start.column).not.toBe(importedConsumer?.range.start.column);

    const uniqueSites = new Set(
      result.references.map(
        (reference) =>
          `${fileIdentityKey(reference.file)}:${reference.range.start.line}:${reference.range.start.column}:${reference.range.end.column}`,
      ),
    );
    expect(uniqueSites.size).toBe(result.references.length);
  });
});

describe("Python stub discovery", () => {
  it("discovers and indexes .pyi declarations", async () => {
    const fixturePath = path.resolve(process.cwd(), "tests", "samples", "language-regressions", "python");
    const stubFile = path.join(fixturePath, "stubs.pyi");
    const index = await buildProjectIndex(fixturePath, { cache: "off" });

    expectFileInIndex(index, stubFile);
    expect(findSymbolsByName(index, "StubType", stubFile)).toHaveLength(1);
    expect(findSymbolsByName(index, "stub_function", stubFile)).toHaveLength(1);
  });

  it("classifies a standard-library import in a .pyi stub as resolved, and an unknown one as unresolved", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-stub-stdlib-"));
    try {
      const stub = path.join(root, "typings.pyi");
      await fsp.writeFile(stub, "import os\nimport definitely_not_a_package\n", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root }).map((entry) => entry.name);

      expect(unresolved).not.toContain("os");
      expect(unresolved).toContain("definitely_not_a_package");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python match bindings", () => {
  it("resolves tuple and as-pattern captures as local symbols", async () => {
    const fixturePath = path.resolve(process.cwd(), "tests", "samples", "language-regressions", "python");
    const file = path.join(fixturePath, "match_bindings.py");
    const index = await buildProjectIndex(fixturePath, { cache: "off" });

    expect(findSymbolsByName(index, "x", file)).toHaveLength(1);
    expect(findSymbolsByName(index, "y", file)).toHaveLength(1);
    expect(findSymbolsByName(index, "w", file)).toHaveLength(1);

    const tupleUsage = await goToDefinition(index, { file, line: 4, column: 20 });
    expect(tupleUsage.status).toBe("ok");
    if (tupleUsage.status === "ok") expect(tupleUsage.definition.range.start.line).toBe(3);

    const aliasUsage = await goToDefinition(index, { file, line: 6, column: 20 });
    expect(aliasUsage.status).toBe("ok");
    if (aliasUsage.status === "ok") expect(aliasUsage.definition.range.start.line).toBe(5);

    const tupleReferences = await findReferences(index, { file, line: 3, column: 15 });
    expect(tupleReferences.status).toBe("ok");
    if (tupleReferences.status === "ok") expect(tupleReferences.references).toHaveLength(2);

    const aliasReferences = await findReferences(index, { file, line: 5, column: 19 });
    expect(aliasReferences.status).toBe("ok");
    if (aliasReferences.status === "ok") expect(aliasReferences.references).toHaveLength(2);
  });
});

describe("Python case pattern qualified values", () => {
  it("does not create locals for a qualified case pattern value like module.CONST", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-case-qualified-"));
    try {
      const moduleFile = path.join(root, "module.py").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
      await fsp.writeFile(moduleFile, "CONST = 1\n", "utf8");
      await fsp.writeFile(
        mainFile,
        [
          "import module",
          "",
          "class Point:",
          "    def __init__(self, x, y):",
          "        self.x = x",
          "        self.y = y",
          "",
          "def handle(value):",
          "    match value:",
          "        case module.CONST:",
          "            return 1",
          "        case Point(x=module.CONST):",
          "            return 2",
          "        case bare_name:",
          "            return bare_name",
          "        case Point(x=px, y=py):",
          "            return px + py",
          "",
        ].join("\n"),
        "utf8",
      );
      const index = await buildProjectIndex(root, { cache: "off" });

      // A qualified value pattern must not create phantom locals for either segment.
      expect(findSymbolsByName(index, "module", mainFile)).toHaveLength(0);
      expect(findSymbolsByName(index, "CONST", mainFile)).toHaveLength(0);
      // The unaffected bare-name and keyword-pattern bindings keep working.
      expect(findSymbolsByName(index, "bare_name", mainFile)).toHaveLength(1);
      expect(findSymbolsByName(index, "px", mainFile)).toHaveLength(1);
      expect(findSymbolsByName(index, "py", mainFile)).toHaveLength(1);

      // "module" in `case module.CONST:` (line 10, col 14) still resolves to the import.
      const gotoModule = await goToDefinition(index, { file: mainFile, line: 10, column: 14 });
      expect(gotoModule.status).toBe("ok");
      if (gotoModule.status === "ok") expect(gotoModule.definition.file).toBe(moduleFile);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python packaged source root policy", () => {
  const variants = [
    ["Flit module", PYTHON_SRC_FLIT],
    ["setuptools finder", '[tool.setuptools.packages.find]\nwhere = ["src"]\n'],
    ["setuptools explicit packages", '[tool.setuptools]\npackage-dir = {"" = "src"}\npackages = ["widget"]\n'],
    [
      "Hatch wheel",
      '[build-system]\nbuild-backend = "hatchling.build"\n[tool.hatch.build.targets.wheel]\npackages = ["src/widget"]\n',
    ],
    [
      "Poetry package",
      '[build-system]\nbuild-backend = "poetry.core.masonry.api"\n' +
        '[tool.poetry]\npackages = [{include = "widget", from = "src"}]\n',
    ],
    [
      "PDM package-dir",
      '[build-system]\nbuild-backend = "pdm.backend"\n[tool.pdm.build]\npackage-dir = "src"\nincludes = ["src/widget"]\n',
    ],
  ] as const;
  const neighbor = "src/widget_extra/core.py";
  const neighborUse = { file: "tests/neighbor.py", line: 3, token: "invoke" };

  it.each(variants)("navigates explicitly packaged imports using %s", async (_backend, manifest) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-py-src-policy-"));
    try {
      await writeFixtureFiles(root, {
        ...PYTHON_SRC_LAYOUT_FILES,
        ...PYTHON_SRC_INSIDE_FILES,
        "pyproject.toml": manifest,
        "src/widget_extra/__init__.py": "",
        [neighbor]: "def invoke():\n    return 3\n",
        [neighborUse.file]: "from widget_extra.core import invoke\ndef other():\n    return invoke()\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const site of [PYTHON_SRC_USE, PYTHON_SRC_DIRECT, ...PYTHON_SRC_INSIDE_USES]) {
        const result = await goToDefinition(index, await requestAt(root, site));
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`No declaration for ${site.token}`);
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(path.join(root, "src/widget/core.py")));
      }
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [neighborUse],
        declarations: [{ file: neighbor, line: 1, token: "invoke" }],
        rename: false,
      });
      // What the manifest packages says nothing about the rest of the source root, which is on the path as well.
      expect(answers.gotos).toEqual([`${neighbor}:1:5`]);
      expect(answers.references).toEqual([
        { coverage: "complete", sites: [`${neighbor}:1:5`, "tests/neighbor.py:1:31", "tests/neighbor.py:3:12"] },
      ]);
      expect(answers.calls).toContain(`tests/neighbor.py:other -> ${neighbor}:invoke @tests/neighbor.py:3:12`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("binds a single-file Flit module and the module beside it, each to its own use", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-flit-module-"));
    try {
      await writeFixtureFiles(root, {
        "pyproject.toml": PYTHON_SRC_FLIT,
        "src/widget.py": "def invoke():\n    return 1\n",
        "src/neighbor.py": "def invoke():\n    return 2\n",
        "use.py":
          "from widget import invoke\nfrom neighbor import invoke as other\n\ndef run():\n    return invoke() + other()\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: ["invoke", "other"].map((token) => ({ file: "use.py", line: 5, token })),
        declarations: [{ file: "src/widget.py", line: 1, token: "invoke" }],
        rename: false,
      });
      expect(answers.gotos).toEqual(["src/widget.py:1:5", "src/neighbor.py:1:5"]);
      expect(answers.calls).toEqual([
        "use.py:run -> src/neighbor.py:invoke @use.py:5:23",
        "use.py:run -> src/widget.py:invoke @use.py:5:12",
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("follows the relative and the absolute import of a namespace package", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-relative-namespace-"));
    const target = "src/widget/support/impl.py";
    const internal = "src/widget/internal.py";
    try {
      await writeFixtureFiles(root, {
        "pyproject.toml": PYTHON_SRC_FLIT,
        "src/widget/__init__.py": "",
        [target]: "def invoke():\n    return 1\n",
        [internal]: "from .support.impl import invoke\ndef internal():\n    return invoke()\n",
        "outside.py": "from widget.support.impl import invoke\ndef outside():\n    return invoke()\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [internal, "outside.py"].map((file) => ({ file, line: 3, token: "invoke" })),
        declarations: [{ file: target, line: 1, token: "invoke" }],
        rename: false,
      });
      expect(answers.gotos).toEqual([`${target}:1:5`, `${target}:1:5`]);
      const outside = ["outside.py:1:33", "outside.py:3:12"];
      expect(answers.references).toEqual([
        { coverage: "complete", sites: [...outside, `${internal}:1:27`, `${internal}:3:12`, `${target}:1:5`] },
      ]);
      expect(answers.calls).toEqual([
        `outside.py:outside -> ${target}:invoke @outside.py:3:12`,
        `${internal}:internal -> ${target}:invoke @${internal}:3:12`,
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["flat module", { "widget.py": "def invoke():\n    return 0\n" }],
    [
      "unlisted setuptools package",
      { "pyproject.toml": '[tool.setuptools]\npackage-dir = {"" = "src"}\npackages = ["widget_extra"]\n' },
    ],
    [
      "setuptools package-dir without a package list",
      { "pyproject.toml": '[tool.setuptools]\npackage-dir = {"" = "src"}\n' },
    ],
    [
      "setuptools finder with a namespace override",
      { "pyproject.toml": '[tool.setuptools.packages.find]\nwhere = ["src"]\nnamespaces = false\n' },
    ],
    [
      "setuptools finder with an exclude override",
      { "pyproject.toml": '[tool.setuptools.packages.find]\nwhere = ["src"]\nexclude = ["widget"]\n' },
    ],
    ["legacy setup alongside the source layout", { "setup.cfg": "[options]\npackages = widget_extra\n" }],
    [
      "Poetry group dependency collision",
      {
        "pyproject.toml": `${variants[4][1]}[tool.poetry.group.test.dependencies]\nWidget = "^1"\n`,
      },
    ],
    ["stdlib name", { "pyproject.toml": PYTHON_SRC_FLIT.replace('"widget"', '"json"') }],
    [
      "declared dependency collision",
      {
        "pyproject.toml": PYTHON_SRC_FLIT.replace(
          'version = "1.0.0"',
          'version = "1.0.0"\ndependencies = ["Widget>=1"]',
        ),
      },
    ],
    ["distribution name only", { "pyproject.toml": '[project]\nname = "widget"\n[tool.ruff]\nsrc = ["src"]\n' }],
    ["namespace package", { "src/widget/__init__.py": null }],
    ["separately configured source package", { "src/widget/pyproject.toml": '[project]\nname = "other"\n' }],
  ] as const)(
    "looks for a package in the source root unless something comes before it: %s",
    async (scenario, changes) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-py-src-conflict-"));
      try {
        const files = Object.fromEntries(
          Object.entries({ ...PYTHON_SRC_LAYOUT_FILES, ...changes }).filter(
            (entry): entry is [string, string] => entry[1] !== null,
          ),
        );
        if (scenario === "stdlib name") {
          files["tests/use.py"] = PYTHON_SRC_LAYOUT_FILES["tests/use.py"].replaceAll("widget", "json");
          files["src/json/__init__.py"] = PYTHON_SRC_LAYOUT_FILES["src/widget/__init__.py"];
          files["src/json/core.py"] = PYTHON_SRC_LAYOUT_FILES["src/widget/core.py"];
        }
        await writeFixtureFiles(root, files);
        const index = await buildProjectIndex(root, { cache: "off" });
        // A module at the top of the project and one of the standard library are found first, and have no such function.
        const isHidden = ["flat module", "stdlib name"].includes(scenario);
        // Without an initializer, nothing gives the package itself the function.
        const sites = scenario === "namespace package" ? [PYTHON_SRC_DIRECT] : [PYTHON_SRC_USE, PYTHON_SRC_DIRECT];
        for (const site of sites) {
          const result = await goToDefinition(index, await requestAt(root, site));
          expect(result.status).toBe(isHidden ? "not_found" : "ok");
          if (result.status === "ok") expect(normalizePath(result.definition.file)).toContain("/src/widget/core.py");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});

it("reaches a packaged sibling from a separate project under the source root", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-py-src-nested-boundary-"));
  try {
    const nested = "src/standalone/run.py";
    await writeFixtureFiles(root, {
      ...PYTHON_SRC_LAYOUT_FILES,
      "src/standalone/pyproject.toml": '[project]\nname = "standalone"\ndependencies = ["widget"]\n',
      [nested]: PYTHON_SRC_LAYOUT_FILES["examples/tutorial/run.py"],
    });
    const index = await buildProjectIndex(root, { cache: "off" });
    expect((await goToDefinition(index, await requestAt(root, PYTHON_SRC_DIRECT))).status).toBe("ok");
    const site = { file: nested, line: 3, token: "invoke" };
    expect((await goToDefinition(index, await requestAt(root, site))).status).toBe("ok");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

describe("Python local imports", () => {
  it("does not expose a function-local import to consumers", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-local-import-"));
    const packageDir = path.join(root, "sample");
    const sourceFile = path.join(packageDir, "source.py");
    const barrelFile = path.join(packageDir, "barrel.py");
    const consumerFile = path.join(root, "consumer.py");
    await fsp.mkdir(packageDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(path.join(packageDir, "__init__.py"), "", "utf8"),
      fsp.writeFile(sourceFile, "def hidden():\n    return 1\n", "utf8"),
      fsp.writeFile(barrelFile, "def use_hidden():\n    from .source import hidden\n    return hidden()\n", "utf8"),
      fsp.writeFile(consumerFile, "from sample.barrel import hidden\nhidden()\n", "utf8"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const barrel = index.byFile.get(fileIdentityKey(barrelFile));
      const result = await goToDefinition(index, { file: consumerFile, line: 2, column: 1 });

      expect(barrel?.exports.some((entry) => exportedNameOf(entry) === "hidden")).toBe(false);
      expect(result.status).not.toBe("ok");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python namespace reexports", () => {
  it("exposes a module-level package namespace import", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-namespace-reexport-"));
    const packageDir = path.join(root, "sample");
    const barrelFile = path.join(packageDir, "__init__.py");
    const valuesFile = path.join(packageDir, "values.py");
    await fsp.mkdir(packageDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(barrelFile, "import sample.values as values\n", "utf8"),
      fsp.writeFile(valuesFile, "value = 1\n", "utf8"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const barrel = index.byFile.get(fileIdentityKey(barrelFile));

      expect(barrel?.exports).toContainEqual({
        type: "namespaceReexport",
        exportedAs: "values",
        fromModule: valuesFile.replace(/\\/g, "/"),
        moduleSpecifier: "sample.values",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python __all__ exports", () => {
  async function collectModule(source: string) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-all-"));
    const file = path.join(root, "test.py");
    await fsp.writeFile(file, source, "utf8");
    try {
      const parsed = await parseFile(file);
      return collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }

  it("extracts exports from __all__ tuple assignment", async () => {
    const source = `
def foo(): pass
def bar(): pass

__all__ = (
    "foo",
    "bar",
)
`;
    const mod = await collectModule(source);

    const exportedNames = mod.exports.map((e) => exportedNameOf(e)).sort();
    expect(exportedNames).toEqual(["bar", "foo"]);
  });

  it("ignores strings outside the explicit export list", async () => {
    const source = `
def foo(): pass
def private_func(): pass

__all__ = ["foo"]

# "private_func" is mentioned in a string nearby, but not in __all__
description = "This module uses private_func internally"
`;
    const mod = await collectModule(source);

    const exportedNames = mod.exports.map((e) => exportedNameOf(e)).sort();
    // It should NOT contain private_func
    expect(exportedNames).toEqual(["foo"]);
  });

  it("keeps module-level __all__ concatenation, extend, append, and augmented assignment", async () => {
    const mod = await collectModule(`
def foo(): pass
def bar(): pass
def extra(): pass
def appended(): pass
def leftover(): pass

__all__ = ["foo"] + ["bar"]
__all__ += ["extra"]
__all__.extend(["appended"])
__all__.append("leftover")
`);
    expect(mod.exports.map((entry) => exportedNameOf(entry)).sort()).toEqual([
      "appended",
      "bar",
      "extra",
      "foo",
      "leftover",
    ]);
  });

  it("retains every static list item without reading comment strings", async () => {
    const mod = await collectModule(
      'def a(): pass\ndef b(): pass\ndef hidden(): pass\n__all__ = ["a", # "hidden"\n "b"]\n',
    );
    expect(mod.exports.map((entry) => exportedNameOf(entry)).sort()).toEqual(["a", "b"]);
  });

  it("keeps an empty explicit export list empty", async () => {
    const mod = await collectModule("def hidden(): pass\n__all__ = []\n");
    expect(mod.exports).toEqual([]);
  });

  it("does not let function-local __all__ assignment, extend, append, or += filter module exports", async () => {
    const mod = await collectModule(`
VISIBLE = 1

def public_fn():
    return VISIBLE

def mutate():
    __all__ = ["HIDDEN"]
    __all__ += ["nope"]
    __all__.extend(["also"])
    __all__.append("no")
`);
    expect(mod.exports.map((entry) => exportedNameOf(entry)).sort()).toEqual(["VISIBLE", "mutate", "public_fn"]);
  });

  it("resolves a public module export through a consumer when a function-local __all__ is present", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-local-all-"));
    const packageDir = path.join(root, "sample");
    const sourceFile = path.join(packageDir, "mod.py");
    const consumerFile = path.join(root, "consumer.py");
    await fsp.mkdir(packageDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(path.join(packageDir, "__init__.py"), "", "utf8"),
      fsp.writeFile(
        sourceFile,
        [
          "VISIBLE = 1",
          "",
          "def public_fn():",
          "    return VISIBLE",
          "",
          "def mutate():",
          '    __all__ = ["HIDDEN"]',
          '    __all__ += ["nope"]',
          '    __all__.extend(["also"])',
          '    __all__.append("no")',
          "",
        ].join("\n"),
        "utf8",
      ),
      fsp.writeFile(consumerFile, "from sample.mod import public_fn\n\npublic_fn()\n", "utf8"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const source = index.byFile.get(fileIdentityKey(sourceFile));
      const result = await goToDefinition(index, { file: consumerFile, line: 3, column: 1 });

      expect(source?.exports.map((entry) => exportedNameOf(entry)).sort()).toEqual(["VISIBLE", "mutate", "public_fn"]);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(sourceFile));
        expect(result.definition.range.start.line).toBe(3);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python dynamic imports", () => {
  it("maps supported static forms, preserves precise edges, and rejects unsafe guesses", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-dynamic-import-"));
    const packageDir = path.join(root, "pkg");
    const sourceFile = path.join(packageDir, "loader.py");
    const dynamicTargetNames = [
      "direct.py",
      "alias.py",
      "function.py",
      "builtin.py",
      "canonical.py",
      "escaped.py",
      "joined.py",
      "relative.py",
      "triple.py",
      "créer.py",
    ];
    const ignoredNames = [
      "string_only.py",
      "comment_only.py",
      "computed.py",
      "computed_expression.py",
      "2invalid.py",
      "builtin_relative.py",
    ];
    await fsp.mkdir(packageDir, { recursive: true });
    const source = [
      "import importlib, importlib as module_loader",
      "import pkg.precise",
      "from importlib import (",
      "    import_module,",
      "    import_module as load_module,",
      ")",
      "",
      'module_loader.import_module("pkg.direct")',
      'load_module(name="pkg.alias")',
      'import_module("pkg.function")',
      '__import__(r"pkg.builtin")',
      'importlib.import_module(f"pkg.canonical")',
      'importlib.import_module("pkg.\\u0065scaped")',
      'importlib.import_module("pkg." "joined")',
      'importlib.import_module(".relative", package="pkg")',
      'importlib.import_module("""pkg.triple""")',
      'importlib.import_module("pkg.créer")',
      'importlib.import_module("pkg.precise")',
      '__import__(".builtin_relative")',
      'description = """module_loader.import_module("pkg.string_only")"""',
      '# __import__("pkg.comment_only")',
      'module_name = "pkg.computed"',
      "module_loader.import_module(module_name)",
      'suffix = ""',
      'module_loader.import_module("pkg.computed_expression" + suffix)',
      'module_loader.import_module("pkg.2invalid")',
      '__import__("optional_plugin")',
      "",
    ].join("\n");
    const files = [
      path.join(packageDir, "__init__.py"),
      sourceFile,
      path.join(packageDir, "precise.py"),
      ...[...dynamicTargetNames, ...ignoredNames].map((name) => path.join(packageDir, name)),
    ];
    await Promise.all(files.map((file) => fsp.writeFile(file, file === sourceFile ? source : "", "utf8")));

    try {
      const normalizedSource = sourceFile.replace(/\\/g, "/");
      const disabled = await collectGraph(root, files);
      const disabledLocalNames = disabled.edges
        .filter((edge) => edge.from === normalizedSource && edge.to.type === "file")
        .map((edge) => (edge.to.type === "file" ? path.basename(edge.to.path) : ""));
      // `import pkg.precise` runs the package first.
      expect(disabledLocalNames.sort()).toEqual(["__init__.py", "precise.py"]);

      const enabled = await collectGraph(root, files, { dynamicImportHeuristics: true });
      const localEdges = enabled.edges.filter((edge) => edge.from === normalizedSource && edge.to.type === "file");
      const heuristicLocalNames = localEdges
        .filter((edge) => edge.resolved === "heuristic" && edge.confidence === 0.7)
        .map((edge) => (edge.to.type === "file" ? path.basename(edge.to.path) : ""))
        .sort();
      expect(heuristicLocalNames).toEqual([...dynamicTargetNames].sort());

      const preciseEdge = localEdges.find(
        (edge) => edge.to.type === "file" && path.basename(edge.to.path) === "precise.py",
      );
      expect(preciseEdge).toMatchObject({ raw: "pkg.precise" });
      expect(preciseEdge?.resolved).toBeUndefined();
      expect(preciseEdge?.confidence).toBeUndefined();

      expect(enabled.edges).toContainEqual({
        from: normalizedSource,
        to: { type: "external", name: "optional_plugin" },
        raw: "optional_plugin",
        resolved: "heuristic",
        confidence: 0.7,
      });
      const localNames = new Set(
        localEdges.map((edge) => (edge.to.type === "file" ? path.basename(edge.to.path) : "")),
      );
      for (const ignoredName of ignoredNames) {
        expect(localNames.has(ignoredName)).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python query-driven declarations", () => {
  async function collectModule(source: string) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-decls-"));
    const file = path.join(root, "test.py");
    await fsp.writeFile(file, source, "utf8");
    try {
      const parsed = await parseFile(file);
      return collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }

  it("binds except/with as-pattern aliases, not the exception class", async () => {
    const mod = await collectModule(`
def uses_bindings():
    with open(__file__) as handle:
        try:
            1 / 0
        except ValueError as err:
            return handle, err
`);
    const localNames = mod.locals.map((entry) => entry.localName);
    expect(localNames).toEqual(expect.arrayContaining(["handle", "err"]));
    expect(localNames).not.toContain("ValueError");
  });

  it("indexes walrus, unpacking, and PEP 695 type-alias locals", async () => {
    const mod = await collectModule(`
a, b = (1, 2)
(c, d) = (3, 4)
type Pair = tuple[int, int]
type PairGeneric[T] = tuple[T, T]

def uses_walrus(value):
    if (walrus := value):
        return walrus
    return None
`);
    const byName = new Map(mod.locals.map((entry) => [entry.localName, entry]));
    for (const name of ["a", "b", "c", "d", "walrus", "Pair", "PairGeneric"]) {
      expect(byName.has(name), name).toBe(true);
    }
    expect(byName.get("Pair")?.kind).toBe(SymbolKind.TypeAlias);
    expect(byName.get("PairGeneric")?.kind).toBe(SymbolKind.TypeAlias);
  });

  it("indexes keyword-pattern binding names, not the matched attributes", async () => {
    const mod = await collectModule(`
def describe(p):
    match p:
        case Point(x=px, y=py):
            return px + py
`);
    const localNames = mod.locals.map((entry) => entry.localName);
    expect(localNames).toEqual(expect.arrayContaining(["px", "py"]));
    expect(localNames.filter((name) => name === "x" || name === "y")).toEqual([]);
  });

  it("does not export function-body locals while keeping module and class members", async () => {
    const mod = await collectModule(`
MODULE_CONST = 1

class Holder:
    CLASS_ATTR = 8
    def method(self):
        method_local = 11
        def nested():
            return method_local
        return nested()

def outer(arg):
    secret_tmp = arg + 1
    def nested():
        inner_var = secret_tmp
        return inner_var
    return nested()
`);
    const exportedNames = mod.exports.map((entry) => exportedNameOf(entry)).sort();
    const localNames = mod.locals.map((entry) => entry.localName);
    expect(exportedNames).toEqual(["Holder", "MODULE_CONST", "outer"]);
    expect(localNames).toEqual(expect.arrayContaining(["secret_tmp", "nested", "inner_var", "method_local"]));
  });

  it("does not export members of a function-local class", async () => {
    const mod = await collectModule(`
def outer():
    class Hidden:
        def member(self): pass

def keep(): pass
`);
    const exportedNames = mod.exports.map((entry) => exportedNameOf(entry));
    const localNames = mod.locals.map((entry) => entry.localName);
    expect(localNames).toEqual(expect.arrayContaining(["outer", "Hidden", "member", "keep"]));
    expect(exportedNames).toEqual(expect.arrayContaining(["outer", "keep"]));
    expect(exportedNames).not.toContain("member");
    expect(exportedNames).not.toContain("Hidden");
  });
});

describe("Python declaration-name field identity", () => {
  it("finds a reference to an imported symbol used as a bare assignment initializer", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-decl-init-"));
    const aFile = path.join(root, "a.py");
    const bFile = path.join(root, "b.py");
    await fsp.writeFile(aFile, "def helper():\n    return 1\n", "utf8");
    await fsp.writeFile(bFile, "from a import helper as helper_alias\n\nresult = helper_alias\n", "utf8");
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const references = await findReferences(index, { file: bFile, line: 1, column: 25 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.references.map((entry) => entry.range.start.line)).toContain(3);
      }
      // Regression: the assignment target itself must still be a legitimate declaration.
      const module = index.byFile.get(fileIdentityKey(bFile));
      expect(module?.locals.map((entry) => entry.localName)).toContain("result");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python native import bindings", () => {
  it.each([
    ["LF", "\n"],
    ["CR", "\r"],
  ])("marks only imports inside TYPE_CHECKING suites as type-only (%s)", async (_label, newline) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-type-checking-"));
    const consumer = path.join(root, "consumer.py");
    const source = [
      "from typing import TYPE_CHECKING",
      "import typing",
      "if TYPE_CHECKING:",
      "    from .models import User",
      "    if condition:",
      "        import nested_type",
      "else:",
      "    import runtime_else",
      "if typing.TYPE_CHECKING:",
      "    import qualified_type",
      "if not TYPE_CHECKING:",
      "    import runtime_negated",
      "if OTHER:",
      "    import runtime_other",
      "if TYPE_CHECKING: import inline_type; import inline_second",
      "if TYPE_CHECKING:",
      "    value = call(",
      ")",
      "    import after_continuation",
      "import runtime_plain; import runtime_second",
      "if TYPE_CHECKING: import list_first, list_second as second",
      // tree-sitter-python drops a nested one-line suite in a lone-CR file.
      ...(newline === "\n"
        ? [
            "if TYPE_CHECKING:",
            "    if enabled: import inline_nested",
            "    match mode:",
            "        case 1: import case_guarded",
            "if enabled: import runtime_inline",
          ]
        : []),
      "import runtime_list_a, runtime_list_b",
      "",
    ].join(newline);
    // The grammar ends a suite early in a file with lone carriage returns, and misreads what follows in it.
    const lost = newline === "\r" ? ["nested_type", "after_continuation"] : [];
    const typeSpecs = [
      ".models",
      "nested_type",
      "qualified_type",
      "inline_type",
      "inline_second",
      "after_continuation",
      "list_first",
      "list_second",
      ...(newline === "\n" ? ["inline_nested", "case_guarded"] : []),
    ].filter((spec) => !lost.includes(spec));
    const runtimeSpecs = [
      "typing",
      "runtime_else",
      "runtime_negated",
      "runtime_other",
      "runtime_plain",
      "runtime_second",
      "runtime_list_a",
      "runtime_list_b",
      ...(newline === "\n" ? ["runtime_inline"] : []),
    ];
    await Promise.all([
      fsp.writeFile(consumer, source),
      ...["models", ...typeSpecs.slice(1), ...runtimeSpecs.slice(1)].map((name) =>
        fsp.writeFile(path.join(root, `${name}.py`), "value = 1\n"),
      ),
    ]);
    try {
      const imports = await collectImportsForFile(consumer, root, { source });
      const specs = collectModuleSpecifiersFromSource(PY_SUPPORT, source);
      for (const spec of typeSpecs) {
        expect(imports.find((binding) => binding.from === spec)?.typeOnly).toBe(true);
        expect(specs.find((entry) => entry.spec === spec)?.typeOnly).toBe(true);
      }
      for (const spec of runtimeSpecs) {
        expect(imports.find((binding) => binding.from === spec)).toBeDefined();
        expect(imports.find((binding) => binding.from === spec)?.typeOnly).not.toBe(true);
        expect(specs.find((entry) => entry.spec === spec)).toBeDefined();
        expect(specs.find((entry) => entry.spec === spec)?.typeOnly).not.toBe(true);
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const fromConsumer = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(consumer));
      for (const spec of typeSpecs) {
        expect(fromConsumer.find((edge) => edge.raw === spec)?.typeOnly).toBe(true);
      }
      for (const spec of runtimeSpecs) {
        const edge = fromConsumer.find((candidate) => candidate.raw === spec);
        expect(edge).toBeDefined();
        expect(edge?.typeOnly).not.toBe(true);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("binds multiline, comma-separated, continued, relative, star, and future imports", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-native-imports-"));
    const packageDir = path.join(root, "pkg");
    const consumerFile = path.join(packageDir, "consumer.py").replace(/\\/g, "/");
    const alphaFile = path.join(packageDir, "alpha.py").replace(/\\/g, "/");
    await fsp.mkdir(packageDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(path.join(packageDir, "__init__.py"), "", "utf8"),
      fsp.writeFile(alphaFile, "one = 1\ntwo = 2\n", "utf8"),
      fsp.writeFile(path.join(packageDir, "beta.py"), "three = 3\nfour = 4\n", "utf8"),
      fsp.writeFile(path.join(packageDir, "local.py"), "value = 5\n", "utf8"),
      fsp.writeFile(path.join(packageDir, "star_left.py"), "def target():\n    return 1\n", "utf8"),
      fsp.writeFile(path.join(packageDir, "star_right.py"), "def target():\n    return 2\n", "utf8"),
      fsp.writeFile(
        path.join(packageDir, "star_inner.py"),
        "from .star_left import *\nfrom .star_right import *\n",
        "utf8",
      ),
      fsp.writeFile(
        path.join(packageDir, "star_outer.py"),
        "from .star_inner import *\nfrom .star_right import *\n",
        "utf8",
      ),
      fsp.writeFile(path.join(packageDir, "star_consumer.py"), "from .star_outer import target\nresult = target()\n"),
      fsp.writeFile(
        consumerFile,
        [
          "from .alpha import (",
          "    one,",
          "    two,",
          ")",
          "import os, sys",
          "from .beta import three, \\",
          "    four as renamed",
          "from .local import *",
          "from __future__ import annotations",
          "if True:",
          "    from .local import value as nested",
          "one",
          "",
        ].join("\n"),
        "utf8",
      ),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      expect(await collectImportsForFile(consumerFile, root)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "named",
            from: ".alpha",
            imported: "one",
            local: "one",
            mechanism: "python",
          }),
          expect.objectContaining({
            kind: "named",
            from: ".alpha",
            imported: "two",
            local: "two",
            mechanism: "python",
          }),
          expect.objectContaining({ kind: "namespace", from: "os", localNS: "os", mechanism: "python" }),
          expect.objectContaining({ kind: "namespace", from: "sys", localNS: "sys", mechanism: "python" }),
          expect.objectContaining({
            kind: "named",
            from: ".beta",
            imported: "four",
            local: "renamed",
            mechanism: "python",
          }),
          expect.objectContaining({ kind: "star", from: ".local", mechanism: "python" }),
          expect.objectContaining({ kind: "named", from: "__future__", imported: "annotations", mechanism: "python" }),
          expect.objectContaining({
            kind: "named",
            from: ".local",
            imported: "value",
            local: "nested",
            moduleLevel: false,
          }),
        ]),
      );
      const references = await findReferences(index, { file: alphaFile, line: 1, column: 1 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(
          references.references.some(
            (reference) => reference.file === consumerFile && reference.range.start.line === 12,
          ),
        ).toBe(true);
      }
      const starConsumer = path.join(packageDir, "star_consumer.py").replace(/\\/g, "/");
      const starRight = path.join(packageDir, "star_right.py").replace(/\\/g, "/");
      const starLeft = path.join(packageDir, "star_left.py").replace(/\\/g, "/");
      const starGoto = await goToDefinition(index, { file: starConsumer, line: 2, column: 10 });
      expect(starGoto.status).toBe("ok");
      if (starGoto.status === "ok") expect(starGoto.definition.file).toBe(starRight);
      for (const [file, expected] of [
        [starRight, [1, 2]],
        [starLeft, []],
      ] as const) {
        const result = await findReferences(index, { file, line: 1, column: 5 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Expected references for ${file}`);
        expect(
          result.references
            .filter((reference) => reference.file === starConsumer)
            .map((reference) => reference.range.start.line)
            .sort(),
        ).toEqual(expected);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps multiline import bindings after comments", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-commented-import-"));
    const dependency = path.join(root, "dependency.py").replace(/\\/g, "/");
    const consumer = path.join(root, "consumer.py").replace(/\\/g, "/");
    const source = [
      "from dependency import (",
      "    first,",
      "    # the next binding must remain visible",
      "    second as second,",
      ")",
      "second",
      "",
    ].join("\n");
    await Promise.all([
      fsp.writeFile(dependency, "first = 1\nsecond = 2\n", "utf8"),
      fsp.writeFile(consumer, source, "utf8"),
    ]);
    try {
      const imports = await collectImportsForFile(consumer, root, { source });
      const binding = imports.find(
        (entry) => entry.kind === "named" && entry.imported === "second" && entry.local === "second",
      );
      expect(binding).toEqual(
        expect.objectContaining({
          kind: "named",
          localRange: expect.objectContaining({
            start: expect.objectContaining({ line: 4, column: 15 }),
          }),
        }),
      );
      const index = await buildProjectIndex(root, { cache: "off" });
      const references = await findReferences(index, { file: dependency, line: 2, column: 1 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected references to resolve");
      expect(
        references.references.map((reference) => [
          path.basename(reference.file),
          reference.range.start.line,
          reference.range.start.column,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["consumer.py", 4, 5],
          ["consumer.py", 4, 15],
          ["consumer.py", 6, 1],
        ]),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("exports what a module imports, also under a condition, and nothing that a function imports", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-simple-suite-"));
    const consumer = path.join(root, "consumer.py");
    await Promise.all(
      ["feature", "hidden", "first", "second", "assigned", "called", "annotated"].map((name) =>
        fsp.writeFile(path.join(root, `${name}.py`), "value = 1\n"),
      ),
    );
    await fsp.writeFile(
      consumer,
      [
        "if enabled: import feature",
        "def load(): import hidden",
        "import first; import second",
        "x = 1; import assigned",
        "print('if ignored: ; )'); import called",
        "match: dict[str, int] = {'key': 1}; import annotated",
      ].join("\n"),
    );
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const module = index.byFile.get(fileIdentityKey(consumer));
      expect(await collectImportsForFile(consumer, root)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: "feature", moduleLevel: false }),
          expect.objectContaining({ from: "hidden", moduleLevel: false }),
          expect.objectContaining({ from: "second", moduleLevel: true }),
          expect.objectContaining({ from: "assigned", moduleLevel: true }),
          expect.objectContaining({ from: "called", moduleLevel: true }),
          expect.objectContaining({ from: "annotated", moduleLevel: true }),
        ]),
      );
      const exported = module?.exports.flatMap((entry) => (entry.type === "exportStar" ? [] : [entry.exportedAs]));
      expect(exported).toContain("feature");
      expect(exported).not.toContain("hidden");
      expect(exported).toContain("second");
      expect(exported).toEqual(expect.arrayContaining(["assigned", "called", "annotated"]));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("marks a multi-line conditional import, which the module still exports", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-multiline-cond-"));
    const consumer = path.join(root, "consumer.py");
    await Promise.all([
      fsp.writeFile(path.join(root, "feature.py"), "value = 1\n"),
      fsp.writeFile(path.join(root, "kept.py"), "value = 2\n"),
      fsp.writeFile(consumer, ["if (", "    enabled", "): import feature", "import kept"].join("\n")),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const module = index.byFile.get(fileIdentityKey(consumer));
      expect(await collectImportsForFile(consumer, root)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: "feature", moduleLevel: false }),
          expect.objectContaining({ from: "kept", moduleLevel: true }),
        ]),
      );
      const exported = module?.exports.flatMap((entry) => (entry.type === "exportStar" ? [] : [entry.exportedAs]));
      expect(exported).toContain("feature");
      expect(exported).toContain("kept");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a top-level import after a multi-line parenthesized simple statement module-level", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-multiline-simple-"));
    const consumer = path.join(root, "consumer.py");
    await Promise.all([
      fsp.writeFile(path.join(root, "pkg.py"), "value = 1\n"),
      fsp.writeFile(consumer, "value = (\n    1\n); import pkg\n"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const module = index.byFile.get(fileIdentityKey(consumer));
      expect(await collectImportsForFile(consumer, root)).toEqual(
        expect.arrayContaining([expect.objectContaining({ from: "pkg", moduleLevel: true })]),
      );
      const exported = module?.exports.flatMap((entry) => (entry.type === "exportStar" ? [] : [entry.exportedAs]));
      expect(exported).toContain("pkg");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps module-level and conditional imports distinct in compound suites", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-mode-agreement-"));
    const consumer = path.join(root, "consumer.py");
    const source = [
      "value = (",
      "    1",
      "); import pkg",
      "if enabled: import feature",
      "if enabled: from models import User",
      "match value:",
      "    case 1: import case_first; import case_second",
      "import kept",
    ].join("\n");
    await Promise.all([
      fsp.writeFile(path.join(root, "pkg.py"), "value = 1\n"),
      fsp.writeFile(path.join(root, "feature.py"), "value = 1\n"),
      fsp.writeFile(path.join(root, "kept.py"), "value = 1\n"),
      fsp.writeFile(path.join(root, "models.py"), "class User: pass\n"),
      fsp.writeFile(path.join(root, "case_first.py"), "value = 1\n"),
      fsp.writeFile(path.join(root, "case_second.py"), "value = 1\n"),
      fsp.writeFile(consumer, source),
    ]);
    try {
      const imports = await collectImportsForFile(consumer, root, { source });
      expect(imports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: "pkg", moduleLevel: true }),
          expect.objectContaining({ from: "kept", moduleLevel: true }),
          expect.objectContaining({ from: "feature", moduleLevel: false }),
          expect.objectContaining({ kind: "named", from: "models", imported: "User", moduleLevel: false }),
          expect.objectContaining({ from: "case_first", moduleLevel: false }),
          expect.objectContaining({ from: "case_second", moduleLevel: false }),
        ]),
      );
      const mod = collectLocalsAndExportsFromSource(consumer, source, PY_SUPPORT, imports);
      const importExports = mod.exports
        .filter((entry) => entry.type === "reexport" || entry.type === "namespaceReexport")
        .map((entry) => entry.exportedAs);
      expect(importExports).toEqual(expect.arrayContaining(["pkg", "kept"]));
      expect(importExports).not.toContain("feature");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps names after inline comments in native Python import statements", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-native-import-comments-"));
    const packageDir = path.join(root, "pkg");
    const consumerFile = path.join(packageDir, "consumer.py").replace(/\\/g, "/");
    await fsp.mkdir(packageDir, { recursive: true });
    await Promise.all([
      fsp.writeFile(path.join(packageDir, "__init__.py"), "", "utf8"),
      fsp.writeFile(path.join(packageDir, "alpha.py"), "one = 1\ntwo = 2\n", "utf8"),
      fsp.writeFile(path.join(packageDir, "local.py"), "value = 5\n", "utf8"),
      fsp.writeFile(
        consumerFile,
        [
          "from .alpha import (",
          "    one,  # kept",
          "    two,",
          ")",
          "import os, sys  # stdlib",
          "from .local import *  # noqa",
          "from .local import value  # trailing",
          "",
        ].join("\n"),
        "utf8",
      ),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const imports = index.byFile.get(fileIdentityKey(consumerFile))?.imports ?? [];
      expect(imports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "named", from: ".alpha", imported: "one", local: "one" }),
          expect.objectContaining({ kind: "named", from: ".alpha", imported: "two", local: "two" }),
          expect.objectContaining({ kind: "namespace", from: "os", localNS: "os" }),
          expect.objectContaining({ kind: "namespace", from: "sys", localNS: "sys" }),
          expect.objectContaining({ kind: "star", from: ".local" }),
          expect.objectContaining({ kind: "named", from: ".local", imported: "value", local: "value" }),
        ]),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a function-body call to a later module-level import and excludes the earlier local helper", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-runtime-import-rebinding-"));
    const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
    const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
    const mainLines = [
      "def helper():",
      "    return 1",
      "def run():",
      "    return helper()",
      "from other import helper",
      "",
    ];
    await Promise.all([
      fsp.writeFile(mainFile, mainLines.join("\n"), "utf8"),
      fsp.writeFile(otherFile, "def helper():\n    return 2\n", "utf8"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const callColumn = mainLines[3]!.indexOf("helper") + 1;
      const goto = await goToDefinition(index, { file: mainFile, line: 4, column: callColumn });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected goto to resolve");
      expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(otherFile));
      expect(goto.definition.range.start.line).toBe(1);

      const importedRefs = await findReferences(index, { file: otherFile, line: 1, column: 5 });
      expect(importedRefs.status).toBe("ok");
      if (importedRefs.status !== "ok") throw new Error("Expected imported helper references");
      expect(
        importedRefs.references.some(
          (reference) =>
            fileIdentityKey(reference.file) === fileIdentityKey(mainFile) && reference.range.start.line === 4,
        ),
      ).toBe(true);

      const localRefs = await findReferences(index, { file: mainFile, line: 1, column: 5 });
      expect(localRefs.status).toBe("ok");
      if (localRefs.status !== "ok") throw new Error("Expected local helper references");
      expect(localRefs.references.map((reference) => reference.range.start.line)).toEqual([1]);

      const graph = await buildSymbolGraphDetailed(index);
      const callTargets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
        .map((edge) => fileIdentityKey(graph.nodes.get(edge.to)?.file ?? ""));
      expect(callTargets).toEqual([fileIdentityKey(otherFile)]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a module-level call to the import a later local declaration replaces", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-later-local-rebinding-"));
    const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
    const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
    const mainLines = [
      "from other import helper",
      "print(helper())",
      "def run():",
      "    return helper()",
      "def helper():",
      "    return 3",
      "",
    ];
    await Promise.all([
      fsp.writeFile(mainFile, mainLines.join("\n"), "utf8"),
      fsp.writeFile(otherFile, "def helper():\n    return 2\n", "utf8"),
    ]);
    try {
      const index = await buildProjectIndex(root, { cache: "off" });

      const immediate = await goToDefinition(index, {
        file: mainFile,
        line: 2,
        column: mainLines[1]!.indexOf("helper") + 1,
      });
      expect(immediate.status).toBe("ok");
      if (immediate.status !== "ok") throw new Error("Expected the module-level call to resolve");
      expect(fileIdentityKey(immediate.definition.file)).toBe(fileIdentityKey(otherFile));
      expect(immediate.definition.range.start.line).toBe(1);

      const deferred = await goToDefinition(index, {
        file: mainFile,
        line: 4,
        column: mainLines[3]!.indexOf("helper") + 1,
      });
      expect(deferred.status).toBe("ok");
      if (deferred.status !== "ok") throw new Error("Expected the deferred call to resolve");
      expect(fileIdentityKey(deferred.definition.file)).toBe(fileIdentityKey(mainFile));
      expect(deferred.definition.range.start.line).toBe(5);

      const importedRefs = await findReferences(index, { file: otherFile, line: 1, column: 5 });
      expect(importedRefs.status).toBe("ok");
      if (importedRefs.status !== "ok") throw new Error("Expected imported helper references");
      expect(importedRefs.referenceCoverage.state).toBe("partial");
      expect(importedRefs.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 1]);

      const localRefs = await findReferences(index, { file: mainFile, line: 5, column: 5 });
      expect(localRefs.status).toBe("ok");
      if (localRefs.status !== "ok") throw new Error("Expected local helper references");
      expect(localRefs.referenceCoverage.state).toBe("complete");
      expect(localRefs.references.map((reference) => reference.range.start.line)).toEqual([4, 5]);

      const graph = await buildSymbolGraphDetailed(index);
      const runEdges = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
        .map((edge) => fileIdentityKey(graph.nodes.get(edge.to)?.file ?? ""));
      expect(runEdges).toEqual([fileIdentityKey(mainFile)]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python receiver member declarations", () => {
  async function collectModule(source: string) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-receiver-decls-"));
    const file = path.join(root, "test.py");
    await fsp.writeFile(file, source, "utf8");
    try {
      const parsed = await parseFile(file);
      return collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }

  it("indexes self and cls attributes assigned in methods as class members, not exports", async () => {
    const mod = await collectModule(`
class Holder:
    def __init__(self, value):
        self.value = value
        hidden = 1

    @classmethod
    def mark(cls):
        cls.tagged = True
`);
    const members = mod.locals.filter((entry) => entry.isMember);
    const memberNames = members.map((entry) => entry.localName).sort();
    expect(memberNames).toEqual(expect.arrayContaining(["__init__", "mark", "value", "tagged"]));
    expect(members.some((entry) => entry.localName === "value")).toBe(true);
    expect(members.some((entry) => entry.localName === "tagged")).toBe(true);
    expect(mod.locals.some((entry) => entry.localName === "hidden" && entry.isMember)).toBe(false);
    const exportedNames = mod.exports.map((entry) => exportedNameOf(entry));
    expect(exportedNames).toContain("Holder");
    expect(exportedNames).not.toContain("value");
    expect(exportedNames).not.toContain("tagged");
    expect(exportedNames).not.toContain("hidden");
  });
});

/** What `save` is in `run`: a method of one of the two classes, of something else, or what nobody can tell. */
type SaveMeaning = "repo" | "decoy" | "other" | "open" | "guess";

/** Checks every consumer for the calls of `save` in `svc.py`: the one in `run`, and one in `valid` that is of `repo.py`. */
async function expectSaveCalls(own: Readonly<Record<string, string>>, meaning: SaveMeaning): Promise<void> {
  const sources = { ...PYTHON_ATTRIBUTE_SOURCES, ...own };
  const calls = sources["svc.py"]!.split("\n").flatMap((text, index) => {
    const caller = /def (run|valid)\(/.exec(text)?.[1];
    return caller ? [{ caller, at: `svc.py:${index + 1}:${text.indexOf("save") + 1}`, line: index + 1 }] : [];
  });
  await withBatch3Fixture("cg-python-attribute-meaning-", sources, async ({ root }) => {
    const index = await buildProjectIndex(root, { cache: "off" });
    const answers = await probeAnswers(root, await snapshotOf(root, index), {
      uses: calls.map(({ line }) => ({ file: "svc.py", line, token: "save" })),
      declarations: ["repo.py", "decoy.py"].map((file) => ({ file, line: 3, token: "save" })),
      rename: true,
    });
    const meaningOf = (caller: string): SaveMeaning => (caller === "run" ? meaning : "repo");
    // A guess opens the likely method, and says nothing in lists and in the graph.
    const opened: Readonly<Record<SaveMeaning, string>> = {
      repo: "repo.py:3:9",
      decoy: "decoy.py:3:9",
      guess: "repo.py:3:9",
      other: "not_found",
      open: "not_found",
    };
    expect(answers.gotos).toEqual(calls.map(({ caller }) => opened[meaningOf(caller)]));
    const proven = (owner: SaveMeaning) => calls.filter(({ caller }) => meaningOf(caller) === owner);
    expect(answers.calls).toEqual(
      calls.flatMap(({ caller, at }) => {
        const owner = meaningOf(caller);
        return owner === "repo" || owner === "decoy" ? [`svc.py:${caller} -> ${owner}.py:save @${at}`] : [];
      }),
    );
    const unknown = calls.find(({ caller }) => ["open", "guess"].includes(meaningOf(caller)));
    const coverage = unknown ? { coverage: "partial", unaccountedOccurrence: unknown.at } : { coverage: "complete" };
    const sites = (["repo", "decoy"] as const).map((owner) => [
      `${owner}.py:3:9`,
      ...proven(owner).map(({ at }) => at),
    ]);
    expect(answers.references).toEqual(sites.map((each) => ({ ...coverage, sites: each })));
    expect(answers.renames).toEqual(sites.map((each) => ({ safe: !unknown, sites: each })));
  });
}

describe("Python receiver member navigation", () => {
  it("agrees on Python attribute receivers across navigation, references, rename and graph", async () => {
    await expectPythonAttributeConsumers();
  });

  it("lists the writes of a derived class with those of its base, and renames both together", async () => {
    const files = {
      "reader.py":
        "class Reader:\n    def __init__(self): self.stream = 0\n    def current(self): return self.stream\n",
      "child.py":
        "from reader import Reader as Base\nclass FileReader(Base):\n    def __init__(self): self.stream = 1\n    def fetch(self): return self.stream\n",
      "decoy.py": "class Other:\n    def __init__(self): self.stream = 2\n    def value(self): return self.stream\n",
    };
    await withBatch3Fixture("cg-python-related-attributes-", files, async ({ root }) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [
          { file: "reader.py", line: 3, token: "stream" },
          { file: "child.py", line: 4, token: "stream" },
          { file: "decoy.py", line: 3, token: "stream" },
        ],
        declarations: [
          { file: "reader.py", line: 2, token: "stream" },
          { file: "child.py", line: 3, token: "stream" },
          { file: "decoy.py", line: 2, token: "stream" },
        ],
        rename: true,
        detail: true,
      });
      expect(answers.gotos).toEqual(["reader.py:2:30", "child.py:3:30", "decoy.py:2:30"]);
      expect(answers.references).toEqual([
        { coverage: "complete", sites: ["child.py:3:30", "child.py:4:34", "reader.py:2:30", "reader.py:3:36"] },
        { coverage: "complete", sites: ["child.py:3:30", "child.py:4:34"] },
        { coverage: "complete", sites: ["decoy.py:2:30", "decoy.py:3:34"] },
      ]);
      expect(answers.renames).toEqual([
        {
          safe: true,
          sites: ["child.py:3:30", "child.py:4:34", "reader.py:2:30", "reader.py:3:36"],
          warnings: [],
        },
        { safe: true, sites: ["child.py:3:30", "child.py:4:34", "reader.py:2:30", "reader.py:3:36"], warnings: [] },
        { safe: true, sites: ["decoy.py:2:30", "decoy.py:3:34"], warnings: [] },
      ]);
    });
  });

  it("renames a member together with that of a class whose base is outside the star export list", async () => {
    const files = {
      "events.py":
        '__all__ = ["other"]\nclass Policy:\n    factory = 0\n    def make(self): return self.factory\ndef other(): pass\n',
      "unix.py": "import events\nclass UnixPolicy(events.Policy):\n    factory = 1\n    def make(self): return 2\n",
    };
    await withBatch3Fixture("cg-python-unlisted-partner-", files, async ({ root }) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file: "unix.py", line: 2, token: "Policy", occurrence: 2 }],
        declarations: [
          { file: "events.py", line: 3, token: "factory" },
          { file: "events.py", line: 4, token: "make" },
        ],
        rename: true,
        detail: true,
      });
      expect(answers.gotos).toEqual(["events.py:2:7"]);
      expect(answers.references[0]).toEqual({ coverage: "complete", sites: ["events.py:3:5", "events.py:4:33"] });
      expect(answers.renames).toMatchObject([
        { safe: true, sites: ["events.py:3:5", "events.py:4:33", "unix.py:3:5"], warnings: [] },
        { safe: true, sites: ["events.py:4:9", "unix.py:4:9"], warnings: [] },
      ]);
    });
  });

  it("follows chained reads and writes of a slot that several classes write", async () => {
    const files = {
      "owners.py": [
        "class Parent:",
        "    def __init__(self): self.limit = 0",
        "    def reset(self): self.limit = 2",
        "class Repo(Parent):",
        "    state = 0",
        "    count: int = 1",
        "    def __init__(self):",
        "        self.limit = 1",
        "        self.state = 1",
        "",
      ].join("\n"),
      "decoy.py": "class Other:\n    limit = 0\n    state = 0\n    count = 0\n",
      "use.py": [
        "from owners import Repo",
        "class Use:",
        "    repo: Repo",
        "    def update(self):",
        "        self.repo.limit = 2",
        "        state = self.repo.state",
        "        return self.repo.count",
        "",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-python-shared-instance-slot-", files, async ({ root }) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const uses = [
        { file: "use.py", line: 5, token: "limit" },
        { file: "use.py", line: 6, token: "state", occurrence: 2 },
        { file: "use.py", line: 7, token: "count" },
      ];
      const declarations = (
        [
          [2, "limit"],
          [3, "limit"],
          [8, "limit"],
          [5, "state"],
          [9, "state"],
        ] as const
      ).map(([line, token]) => ({ file: "owners.py", line, token }));
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses,
        declarations,
        rename: true,
        detail: true,
      });
      expect(answers.gotos).toEqual(["owners.py:8:14", "owners.py:5:5", "owners.py:6:5"]);
      expect(answers.references.map((result) => (typeof result === "string" ? result : result.coverage))).toEqual([
        "complete",
        "complete",
        "complete",
        "complete",
        "complete",
      ]);
      expect(answers.renames.map((result) => (typeof result === "string" ? result : result.safe))).toEqual([
        true,
        true,
        true,
        true,
        true,
      ]);
      expect(answers.uses?.filter((edge) => edge.includes("use.py:update ->"))).toContain(
        "use.py:update -> owners.py:count @use.py:7:26",
      );
      expect(answers.uses?.filter((edge) => /use\.py:update -> .*:(?:limit|state) @/.test(edge))).toEqual([
        "use.py:update -> owners.py:limit @use.py:5:19",
        "use.py:update -> owners.py:limit @use.py:5:19",
        "use.py:update -> owners.py:state @use.py:6:27",
      ]);
    });
  });

  it("does not advertise a safe rename that would leave a Python slot string unchanged", async () => {
    const sources = {
      "models.py": "class Slotted:\n    __slots__ = ('item',)\n    def __init__(self): self.item = 1\n",
      "decoy.py": "class Other:\n    item = 2\n",
      "use.py":
        "from models import Slotted\nclass Caller:\n    repo: Slotted\n    def read(self): return self.repo.item\n",
    };
    await withBatch3Fixture("cg-python-slot-rename-", sources, async ({ root }) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [{ file: "use.py", line: 4, token: "item" }],
        declarations: [
          { file: "models.py", line: 3, token: "item" },
          { file: "decoy.py", line: 2, token: "item" },
        ],
        rename: true,
      });
      expect(answers.gotos).toEqual(["models.py:3:30"]);
      expect(answers.references).toEqual([
        { coverage: "complete", sites: ["models.py:3:30", "use.py:4:38"] },
        { coverage: "complete", sites: ["decoy.py:2:5"] },
      ]);
      expect(answers.renames).toMatchObject([
        { safe: false, sites: ["models.py:3:30", "use.py:4:38"] },
        // The slot string of the other class could name this member too.
        { safe: false, sites: ["decoy.py:2:5"] },
      ]);
    });
  });

  it.each([
    ["qualified", "    edge: model.Repo", "", "repo"],
    ["quoted name", "    edge: 'Repo'", "", "repo"],
    ["quoted dotted name", "    edge: 'model.Repo'", "", "repo"],
    ["union with None", "    edge: Repo | None", "", "repo"],
    ["None before class", "    edge: None | Repo", "", "repo"],
    ["optional", "    edge: Optional[Repo]", "", "repo"],
    ["final", "    edge: typing.Final[Repo]", "", "repo"],
    ["annotated", "    edge: Annotated[Repo, 'known']", "", "repo"],
    ["class variable", "    edge: ClassVar[Repo] = Repo()", "", "repo"],
    ["annotated instance write", "", "    def init(self, value): self.edge: Repo = value", "repo"],
    ["plain writes after annotation", "    edge: Repo", "    def change(self, value): self.edge = value", "repo"],
    [
      "direct constructors",
      "",
      "    def init(self): self.edge = model.Repo()\n    def reset(self): self.edge = Repo()",
      "repo",
    ],
    [
      "typed parameter and default",
      "",
      "    def init(self, r: Repo): self.edge = r\n    def reset(self): self.edge = None",
      "repo",
    ],
    ["untyped parameter", "", "    def init(self, r): self.edge = r", "open"],
    ["mutated parameter", "", "    def init(self, r: Repo):\n        r = Other()\n        self.edge = r", "open"],
    ["disagreeing annotations", "    edge: Repo", "    def change(self, value): self.edge: Other = value", "repo"],
    ["other union", "    edge: Repo | Other", "", "open"],
    ["container type", "    edge: list[Repo]", "", "other"],
    ["class object", "    edge: type[Repo]", "", "repo"],
    ["non-nominal alias", "    edge: Many", "", "other"],
    ["shadowed wrapper", "    Optional = list\n    edge: Optional[Repo]", "", "repo"],
    [
      "local rebinding shadows the class annotation",
      "",
      "    def init(self, value):\n        Repo = Other\n        self.edge: Repo = value",
      "decoy",
    ],
    [
      "competing constructor",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): self.edge = Other()",
      "open",
    ],
    [
      "tuple target",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): self.edge, x = Other(), 0",
      "open",
    ],
    ["delete", "", "    def init(self): self.edge = Repo()\n    def reset(self): del self.edge", "open"],
    [
      "grouped delete",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): del (self.edge, self.other)",
      "open",
    ],
    [
      "augmented assignment",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): self.edge += Other()",
      "open",
    ],
    [
      "computed setattr",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self, k): setattr(self, k, Other())",
      "open",
    ],
    [
      "literal setattr",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): setattr(self, 'edge', Repo())",
      "guess",
    ],
    [
      "second default",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self): self.edge = None; self.edge = None",
      "repo",
    ],
    [
      "external receiver write",
      "",
      "    def init(self): self.edge = Repo()\n    def reset(self, x): x.edge = Other()",
      "guess",
    ],
    ["unresolved callback", "", "    def init(self): self.edge = make()", "other"],
    [
      "property wins",
      "    @property\n    def edge(self): return Other()",
      "    def init(self): self.edge: Repo = Repo()",
      "open",
    ],
  ] as const)("says what an attribute holds: %s", async (_name, attribute, methods, meaning) => {
    const lines = [
      "import repo as model",
      "from repo import Repo",
      "from decoy import Repo as Other",
      "import typing",
      "from typing import Optional, Annotated, ClassVar",
      "Many = list[Repo]",
      "edge = Other()",
      "class Host:",
      "    good: Repo",
      attribute,
      methods,
      "    def run(self): self.edge.save()",
      "    def valid(self): self.good.save()",
      "",
    ].join("\n");
    await expectSaveCalls({ "svc.py": lines }, meaning);
  });

  it.each([
    {
      scenario: "a subclass write",
      meaning: "open",
      base: "",
      baseImport: "",
      writer:
        "from svc import Host\nfrom decoy import Repo as Other\nclass Child(Host):\n    def reset(self): self.repo = Other()\n",
    },
    {
      scenario: "a module write",
      meaning: "guess",
      base: "",
      baseImport: "",
      writer: "from svc import Host\nfrom decoy import Repo as Other\ndef patch(p: Host): p.repo = Other()\n",
    },
    {
      scenario: "a base-class write",
      meaning: "open",
      base: "(Parent)",
      baseImport: "from writer import Parent\n",
      writer: "from decoy import Repo as Other\nclass Parent:\n    def reset(self): self.repo = Other()\n",
    },
  ] as const)(
    "does not claim what an attribute holds beside $scenario",
    async ({ meaning, base, baseImport, writer }) => {
      const service = [
        `${baseImport}from repo import Repo`,
        `class Host${base}:`,
        "    def init(self): self.repo = Repo()",
        "    def run(self): self.repo.save()",
        "",
      ].join("\n");
      await expectSaveCalls({ "writer.py": writer, "svc.py": service }, meaning);
    },
  );

  it.each([
    ["outer", "    repo: Repo", "    def init(self): self.holder = Holder()"],
    ["inner", "    def init(self): self.repo = Repo()", "    holder: Holder"],
  ])("follows a chain of attributes with an inferred %s hop", async (_hop, repo, holder) => {
    const service = [
      "from repo import Repo",
      "class Holder:",
      repo,
      "class Host:",
      holder,
      "    def run(self): self.holder.repo.save()",
      "",
    ].join("\n");
    await expectSaveCalls({ "svc.py": service }, "repo");
  });

  it("renames enclosing types without renaming parameters and keeps the annotated function's static call", async () => {
    await withBatch3Fixture("cg-python-signature-consumers-", PYTHON_SIGNATURE_SOURCES, async (fixture) => {
      await expectPythonSignatureRenameAndCalls(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
    });
  });

  it("resolves self, cls, inherited, and constructor-assigned members, and keeps unproven receivers unresolved", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-receiver-lang-"));
    const file = path.join(root, "models.py").replace(/\\/g, "/");
    const source = [
      "class Base:",
      "    def base_method(self):",
      "        return 1",
      "",
      "class Service(Base):",
      '    kind = "svc"',
      "    def __init__(self, name):",
      "        self.name = name",
      "    def run(self):",
      "        return self.name",
      "    def call_self(self):",
      "        run = 0",
      "        return self.run()",
      "    def use_inherited(self):",
      "        return self.base_method()",
      "    @classmethod",
      "    def from_kind(cls):",
      "        return cls.kind",
      "",
      "class Other:",
      "    def run(self):",
      "        return 2",
      "",
      "def run():",
      "    return 0",
      "",
      "def make_service():",
      '    return Service("x")',
      "",
      "def via_constructor():",
      "    svc = Service()",
      "    return svc.run()",
      "",
      "def via_annotated():",
      "    svc: Service = Service()",
      "    return svc.run()",
      "",
      "def via_factory():",
      "    svc = make_service()",
      "    return svc.run()",
      "",
      "def via_param(svc):",
      "    return svc.run()",
      "",
      "def via_other():",
      "    other = Other()",
      "    return other.run()",
      "",
      "def via_typed_parameter(svc: Service):",
      "    return svc.run()",
      "",
    ].join("\n");
    await fsp.writeFile(file, source, "utf8");
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const columnOf = (line: number, token: string): number => {
        const indexOf = lines[line - 1]!.indexOf(token);
        if (indexOf < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
        return indexOf + 1;
      };

      const selfRun = await goToDefinition(index, { file, line: 13, column: columnOf(13, "run") });
      expect(selfRun.status).toBe("ok");
      if (selfRun.status === "ok") expect(selfRun.definition.range.start.line).toBe(9);

      const selfName = await goToDefinition(index, { file, line: 10, column: columnOf(10, "name") });
      expect(selfName.status).toBe("ok");
      if (selfName.status === "ok") expect(selfName.definition.range.start.line).toBe(8);

      const clsKind = await goToDefinition(index, { file, line: 18, column: columnOf(18, "kind") });
      expect(clsKind.status).toBe("ok");
      if (clsKind.status === "ok") expect(clsKind.definition.range.start.line).toBe(6);

      const inherited = await goToDefinition(index, { file, line: 15, column: columnOf(15, "base_method") });
      expect(inherited.status).toBe("ok");
      if (inherited.status === "ok") expect(inherited.definition.range.start.line).toBe(2);

      const constructed = await goToDefinition(index, { file, line: 32, column: columnOf(32, "run") });
      expect(constructed.status).toBe("ok");
      if (constructed.status === "ok") expect(constructed.definition.range.start.line).toBe(9);

      const annotated = await goToDefinition(index, { file, line: 36, column: columnOf(36, "run") });
      expect(annotated.status).toBe("ok");
      if (annotated.status === "ok") expect(annotated.definition.range.start.line).toBe(9);
      const typedParam = await goToDefinition(index, { file, line: 50, column: columnOf(50, "run") });
      expect(typedParam.status).toBe("ok");
      if (typedParam.status === "ok") expect(typedParam.definition.range.start.line).toBe(9);

      const factory = await goToDefinition(index, { file, line: 40, column: columnOf(40, "run") });
      expect(factory.status).toBe("not_found");

      const param = await goToDefinition(index, { file, line: 43, column: columnOf(43, "run") });
      expect(param.status).toBe("not_found");

      const unrelated = await goToDefinition(index, { file, line: 47, column: columnOf(47, "run") });
      expect(unrelated.status).toBe("ok");
      if (unrelated.status === "ok") expect(unrelated.definition.range.start.line).toBe(21);

      const methodRefs = await findReferences(index, { file, line: 9, column: columnOf(9, "run") });
      expect(methodRefs.status).toBe("ok");
      if (methodRefs.status === "ok") {
        const linesHit = methodRefs.references.map((reference) => reference.range.start.line);
        expect(linesHit).toEqual(expect.arrayContaining([9, 13, 32, 36, 50]));
        expect(linesHit).not.toContain(25);
        expect(linesHit).not.toContain(40);
        expect(linesHit).not.toContain(43);
        expect(linesHit).not.toContain(21);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("takes the writes of an attribute in a class and through self for one name", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-shadowed-attribute-"));
    const file = path.join(root, "models.py").replace(/\\/g, "/");
    const source = [
      "class Counter:",
      "    count = 0",
      "    def assign_before_init(self):",
      "        self.count = -1",
      "    def __init__(self):",
      "        self.count = 0",
      "    def add(self, amount):",
      "        Counter.count += amount",
      "        self.count += amount",
      "        return self.count",
      "",
      "class ClassOnly:",
      "    count = 0",
      "    def read(self):",
      "        return self.count",
      "",
      "class FirstWrite:",
      "    count = 0",
      "    def set_first(self):",
      "        self.count = 1",
      "    def set_later(self):",
      "        self.count = 2",
      "    def read(self):",
      "        return self.count",
      "",
      "class AnnotatedOnly:",
      "    count = 7",
      "    def __init__(self):",
      "        self.count: int",
      "    def read(self):",
      "        return self.count",
      "",
      "def read_counter():",
      "    counter = Counter()",
      "    return counter.count",
      "",
      "class DecoratedProperty:",
      "    @property",
      "    def count(self):",
      "        return self._count",
      "    @count.setter",
      "    def count(self, value):",
      "        self._count = value",
      "    def write(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
      "",
      "class AssignedProperty:",
      "    def get_count(self):",
      "        return self._count",
      "    def set_count(self, value):",
      "        self._count = value",
      "    count = property(get_count, set_count)",
      "    def write(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");
    await fsp.writeFile(file, source, "utf8");
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const columnOf = (line: number, token: string): number => {
        const indexOf = lines[line - 1]!.indexOf(token);
        if (indexOf < 0) throw new Error("Expected token " + token + " on fixture line " + line);
        return indexOf + 1;
      };

      for (const line of [9, 10]) {
        const result = await goToDefinition(index, { file, line, column: columnOf(line, "count") });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.range.start.line).toBe(2);
      }

      const classAttribute = await goToDefinition(index, { file, line: 8, column: columnOf(8, "count") });
      expect(classAttribute.status).toBe("ok");
      if (classAttribute.status === "ok") expect(classAttribute.definition.range.start.line).toBe(2);

      const classOnly = await goToDefinition(index, { file, line: 15, column: columnOf(15, "count") });
      expect(classOnly.status).toBe("ok");
      if (classOnly.status === "ok") expect(classOnly.definition.range.start.line).toBe(13);

      const firstWrite = await goToDefinition(index, { file, line: 24, column: columnOf(24, "count") });
      expect(firstWrite.status).toBe("ok");
      if (firstWrite.status === "ok") expect(firstWrite.definition.range.start.line).toBe(18);

      const constructed = await goToDefinition(index, { file, line: 35, column: lines[34]!.lastIndexOf("count") + 1 });
      expect(constructed.status).toBe("ok");
      if (constructed.status === "ok") expect(constructed.definition.range.start.line).toBe(2);

      const instanceReferences = await findReferences(index, { file, line: 6, column: columnOf(6, "count") });
      expect(instanceReferences.status).toBe("ok");
      if (instanceReferences.status === "ok") {
        const hits = instanceReferences.references.map((reference) => reference.range.start.line);
        expect(hits).toEqual([2, 4, 6, 8, 9, 10, 35]);
      }

      const classReferences = await findReferences(index, { file, line: 2, column: columnOf(2, "count") });
      expect(classReferences.status).toBe("ok");
      if (classReferences.status === "ok") {
        const hits = classReferences.references.map((reference) => reference.range.start.line);
        expect(hits).toEqual([2, 4, 6, 8, 9, 10, 35]);
      }

      const classOnlyReferences = await findReferences(index, { file, line: 13, column: columnOf(13, "count") });
      expect(classOnlyReferences.status).toBe("ok");
      if (classOnlyReferences.status === "ok") {
        const hits = classOnlyReferences.references.map((reference) => reference.range.start.line);
        expect(hits).toEqual(expect.arrayContaining([13, 15]));
      }

      const firstWriteReferences = await findReferences(index, { file, line: 20, column: columnOf(20, "count") });
      if (firstWriteReferences.status !== "ok") throw new Error("Expected the references of the attribute");
      expect(firstWriteReferences.references.map((reference) => reference.range.start.line)).toEqual([18, 20, 22, 24]);

      const laterWriteReferences = await findReferences(index, { file, line: 22, column: columnOf(22, "count") });
      expect(laterWriteReferences).toEqual(firstWriteReferences);

      // The first place that gives the class the name stands for all of them.
      const named = index.byFile.get(fileIdentityKey(file))?.locals.filter(({ localName }) => localName === "count");
      const first = named?.find((local) => local.range.start.line === 18);
      if (!first) throw new Error("Expected the first declaration of the attribute");
      expect(await findReferences(index, { def: first })).toMatchObject({
        references: firstWriteReferences.references,
      });
      expect(await findReferencesById(index, symbolId(first))).toMatchObject({
        references: firstWriteReferences.references,
      });

      const mappedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-shadowed-attribute-mapped-"));
      try {
        const mappedFile = path.join(mappedRoot, "models.pyt").replace(/\\/g, "/");
        await fsp.writeFile(mappedFile, source, "utf8");
        const mappedIndex = await buildProjectIndex(mappedRoot, {
          cache: "off",
          languageExtensions: { ".pyt": "python" },
        });
        const mappedReferences = await findReferences(mappedIndex, {
          file: mappedFile,
          line: 22,
          column: columnOf(22, "count"),
        });
        expect(mappedReferences.status).toBe("ok");
        if (mappedReferences.status === "ok") {
          const hits = mappedReferences.references.map((reference) => reference.range.start.line);
          expect(hits).toEqual([18, 20, 22, 24]);
        }
      } finally {
        await fsp.rm(mappedRoot, { recursive: true, force: true });
      }

      const annotatedOnly = await goToDefinition(index, { file, line: 31, column: columnOf(31, "count") });
      expect(annotatedOnly.status).toBe("ok");
      if (annotatedOnly.status === "ok") expect(annotatedOnly.definition.range.start.line).toBe(27);

      const annotatedReferences = await findReferences(index, { file, line: 27, column: columnOf(27, "count") });
      expect(annotatedReferences.status).toBe("ok");
      if (annotatedReferences.status === "ok") {
        const hits = annotatedReferences.references.map((reference) => reference.range.start.line);
        expect(hits).toEqual(expect.arrayContaining([27, 29, 31]));
      }
      const annotationStartedReferences = await findReferences(index, {
        file,
        line: 29,
        column: columnOf(29, "count"),
      });
      expect(annotationStartedReferences.status).toBe("ok");
      if (annotationStartedReferences.status === "ok") {
        expect(annotationStartedReferences.definition.range.start.line).toBe(27);
        const hits = annotationStartedReferences.references.map((reference) => reference.range.start.line);
        expect(hits).toEqual(expect.arrayContaining([27, 31]));
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it.each([
    {
      name: "a @property setter",
      source: [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "    @count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n"),
      propertyLine: 3,
      writeLine: 9,
      readLine: 11,
    },
    {
      name: "a property() assignment",
      source: [
        "class Counter:",
        "    def get_count(self):",
        "        return self._count",
        "    def set_count(self, value):",
        "        self._count = value",
        "    count = property(get_count, set_count)",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n"),
      propertyLine: 6,
      writeLine: 8,
      readLine: 10,
    },
    {
      name: "a one-argument property() assignment",
      source: [
        "class Counter:",
        "    def get_count(self):",
        "        return self._count",
        "    count = property(get_count)",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n"),
      propertyLine: 4,
      writeLine: 6,
      readLine: 8,
    },
  ])("keeps instance writes behind $name descriptors", async ({ source, propertyLine, writeLine, readLine }) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-property-descriptor-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      await fsp.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const columnOf = (line: number, token: string): number => {
        const indexOf = lines[line - 1]!.indexOf(token);
        if (indexOf < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
        return indexOf + 1;
      };
      const navigation = await goToDefinition(index, {
        file,
        line: readLine,
        column: columnOf(readLine, "count"),
      });
      const writeNavigation = await goToDefinition(index, {
        file,
        line: writeLine,
        column: columnOf(writeLine, "count"),
      });
      const propertyDefinition = index.byFile
        .get(fileIdentityKey(file))
        ?.locals.find((local) => local.localName === "count" && local.range.start.line === propertyLine);
      expect(propertyDefinition).toBeDefined();
      if (!propertyDefinition) throw new Error("Expected the class property definition");
      const writeReferences = await findReferences(index, {
        file,
        line: writeLine,
        column: columnOf(writeLine, "count"),
      });
      const propertyReferences = await findReferences(index, { def: propertyDefinition });
      expect(navigation.status).toBe("ok");
      if (navigation.status === "ok") expect(navigation.definition.range.start.line).toBe(propertyLine);
      expect(writeNavigation.status).toBe("ok");
      if (writeNavigation.status === "ok") expect(writeNavigation.definition.range.start.line).toBe(propertyLine);
      expect(writeReferences.status).toBe("ok");
      expect(propertyReferences.status).toBe("ok");
      if (writeReferences.status === "ok" && propertyReferences.status === "ok") {
        expect(writeReferences.references).toEqual(propertyReferences.references);
        expect(writeReferences.references.map((reference) => reference.range.start.line)).toEqual(
          expect.arrayContaining([propertyLine, writeLine, readLine]),
        );
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python failed relative imports", () => {
  it("keeps the original relative specifier when a Python import fails to resolve", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-relative-external-"));
    try {
      const packageDir = path.join(root, "pkg");
      await fsp.mkdir(packageDir, { recursive: true });
      const file = path.join(packageDir, "app.py");
      await fsp.writeFile(path.join(packageDir, "__init__.py"), "");
      await fsp.writeFile(file, "from .missing import x\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const binding = index.byFile.get(fileIdentityKey(file))?.imports.find((entry) => entry.from === ".missing");
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root }).map((entry) => entry.name);
      const edgeNames = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file) && edge.to.type === "external")
        .map((edge) => (edge.to.type === "external" ? edge.to.name : ""));

      expect(binding?.resolved).toEqual({ external: ".missing" });
      expect(unresolved).toContain(".missing");
      expect(unresolved).not.toContain("..missing");
      expect(edgeNames).toContain(".missing");
      expect(edgeNames).not.toContain("..missing");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python formatted property accessor navigation regressions", () => {
  it("resolves formatted property reads to the getter instead of __init__ writes", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-formatted-property-goto-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      const source = [
        "class Counter:",
        "    @ property",
        "    def count(self):",
        "        return self._count",
        "    @count . setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const navigation = await goToDefinition(index, { file, line: 11, column: 21 });
      expect(navigation.status).toBe("ok");
      if (navigation.status === "ok") expect(navigation.definition.range.start.line).toBe(3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not treat owner-qualified setters as Child instance attributes", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-qualified-property-goto-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      const source = [
        "class Base:",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "class Child(Base):",
        "    @Base.count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def __init__(self):",
        "        self.count = 3",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const navigation = await goToDefinition(index, { file, line: 10, column: 14 });
      expect(navigation.status).toBe("ok");
      if (navigation.status === "ok") expect(navigation.definition.range.start.line).not.toBe(10);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Python inherited and replaced property navigation", () => {
  /** Goto targets for the `count` token on `gotoLines`, and the references and coverage of the `count` on `defLine`. */
  async function navigateCount(
    source: string,
    gotoLines: readonly number[],
    defLine: number,
  ): Promise<{ targets: Array<number | string>; referenceLines: number[]; coverage: string | undefined }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-inherited-property-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      await fsp.writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source.split("\n");
      const column = (line: number): number => lines[line - 1]!.indexOf("count") + 1;
      const targets: Array<number | string> = [];
      for (const line of gotoLines) {
        const result = await goToDefinition(index, { file, line, column: column(line) });
        targets.push(result.status === "ok" ? result.definition.range.start.line : result.status);
      }
      const references = await findReferences(index, { file, line: defLine, column: column(defLine) });
      if (references.status !== "ok") throw new Error("Expected references for the count definition");
      return {
        targets,
        referenceLines: references.references.map((reference) => reference.range.start.line),
        coverage: references.referenceCoverage?.state,
      };
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }

  const base = [
    "class Base:",
    "    def __init__(self):",
    "        self._count = 0",
    "    @property",
    "    def count(self):",
    "        return self._count",
    "    @count.setter",
    "    def count(self, value):",
    "        self._count = value",
  ];

  it("opens the inherited property for reads, and the write in __init__ at its own place", async () => {
    const source = [
      ...base,
      "class Child(Base):",
      "    def __init__(self):",
      "        super().__init__()",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
      "class GrandChild(Child):",
      "    def read_again(self):",
      "        return self.count",
    ].join("\n");
    const outcome = await navigateCount(source, [13, 15, 18], 5);

    // A place that writes the name opens itself, and stands in the list of the property that it sets.
    expect(outcome.targets).toEqual([13, 5, 5]);
    expect(outcome.referenceLines).toEqual(expect.arrayContaining([5, 13, 15, 18]));
    expect(outcome.coverage).toBe("complete");
  });

  it.each([
    { name: "a class attribute that is not a property", override: "    count = 5" },
    { name: "a plain base attribute", override: "", baseOverride: true },
  ])(
    "opens the nearest class attribute for a name that self writes as well: $name",
    async ({ override, baseOverride }) => {
      const parent = baseOverride ? ["class Parent:", "    count = 1"] : base;
      const source = [
        ...parent,
        baseOverride ? "class Written(Parent):" : "class Written(Base):",
        ...(override ? [override] : []),
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n");
      const lines = source.split("\n");
      const writeLine = lines.findIndex((line) => line.includes("self.count = 3")) + 1;
      const readLine = lines.findIndex((line) => line.includes("return self.count")) + 1;
      const outcome = await navigateCount(source, [readLine], writeLine);

      // The class itself comes before what it extends, and its own attribute before the write.
      expect(outcome.targets).toEqual([override ? lines.indexOf(override) + 1 : writeLine]);
    },
  );

  it("lists the uses of a replaced getter with those of the one that replaces it", async () => {
    const source = [
      "class Base:",
      "    @property",
      "    def count(self):",
      "        return 1",
      "    @count.getter",
      "    def count(self):",
      "        return 2",
      "    def use(self):",
      "        return self.count",
      "class Sub(Base):",
      "    @Base.count.getter",
      "    def count(self):",
      "        return 3",
      "    def again(self):",
      "        return self.count",
    ].join("\n");
    const base = await navigateCount(source, [9], 6);
    const sub = await navigateCount(source, [15], 12);

    expect(base).toMatchObject({ targets: [3], coverage: "complete" });
    expect(base.referenceLines).toEqual(expect.arrayContaining([6, 9]));
    expect(sub).toMatchObject({ targets: [12], coverage: "complete" });
    expect(sub.referenceLines).toEqual(expect.arrayContaining([12, 15]));
  });

  /** `Root.count` is a plain attribute and `Right.count` a property; `Child` derives from both through `bases`. */
  const mixinSource = (bases: string, rightExtendsRoot: boolean): string =>
    [
      "class Root:",
      "    count = 0",
      "class Left(Root):",
      "    pass",
      rightExtendsRoot ? "class Right(Root):" : "class Right:",
      "    @property",
      "    def count(self):",
      "        return 1",
      `class Child(${bases}):`,
      "    def __init__(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");

  it.each(["Left, Right", "Right, Left"])(
    "follows the method resolution order of Child(%s) between a plain attribute and a property",
    async (bases) => {
      const outcome = await navigateCount(mixinSource(bases, false), [11, 13], 7);

      // `Left, Root` come before `Right` in the first order, and there the attribute is the one that `Child` writes.
      const isProperty = bases.startsWith("Right");
      expect(outcome.targets).toEqual([11, isProperty ? 7 : 11]);
      expect(outcome.referenceLines).toEqual(isProperty ? [7, 11, 13] : [7]);
      expect(outcome.coverage).toBe("complete");
    },
  );

  it.each(["Left, Right", "Right, Left"])(
    "resolves self.count to the property when Right extends the class with the plain attribute: Child(%s)",
    async (bases) => {
      const outcome = await navigateCount(mixinSource(bases, true), [11, 13], 7);

      // A subclass comes before its bases in every order, so Right.count is first whichever base is listed first.
      expect(outcome.targets).toEqual([11, 7]);
      expect(outcome.referenceLines).toEqual(expect.arrayContaining([7, 11, 13]));
    },
  );

  it("resolves self.count to a property that a diamond reaches through both bases", async () => {
    const source = [
      ...base,
      "class Left(Base):",
      "    pass",
      "class Right(Base):",
      "    pass",
      "class Child(Left, Right):",
      "    def __init__(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");
    const outcome = await navigateCount(source, [16, 18], 5);

    expect(outcome.targets).toEqual([16, 5]);
    expect(outcome.referenceLines).toEqual(expect.arrayContaining([5, 16, 18]));
  });

  /**
   * `Override` binds a property over the binding of `Base`; `Child` derives from `Override` through `Branch`, and from
   * `Base` too when `bases` lists it.
   */
  const redundantBaseSource = (baseBinding: readonly string[], bases: string, uses: readonly string[]): string =>
    [
      "class Base:",
      ...baseBinding,
      "class Override(Base):",
      "    @property",
      "    def count(self):",
      "        return 1",
      "class Branch(Override):",
      "    pass",
      `class Child(${bases}):`,
      ...uses,
    ].join("\n");

  const plainBaseBinding = ["    count = 0"];
  const propertyBaseBinding = ["    @property", "    def count(self):", "        return 0"];
  const writeAndRead = [
    "    def __init__(self):",
    "        self.count = 3",
    "    def read(self):",
    "        return self.count",
  ];
  const readOnly = ["    def read(self):", "        return self.count"];

  it.each([
    { name: "a write and a read after a plain base attribute", baseBinding: plainBaseBinding, uses: writeAndRead },
    { name: "a read after a plain base attribute", baseBinding: plainBaseBinding, uses: readOnly },
    { name: "a write and a read after a base property", baseBinding: propertyBaseBinding, uses: writeAndRead },
    { name: "a read after a base property", baseBinding: propertyBaseBinding, uses: readOnly },
  ])(
    "resolves self.count to the property of the class that comes first when Base is listed again: $name",
    async (row) => {
      const source = redundantBaseSource(row.baseBinding, "Branch, Base", row.uses);
      const lines = source.split("\n");
      // The first line that names `count` is the definition in `Base`: the attribute, or the property's getter.
      const baseLine = lines.findIndex((text) => text.includes("count")) + 1;
      const overrideLine = lines.findIndex((text) => text === "class Override(Base):") + 3;
      const uses = lines.flatMap((text, index) => (/self\.count\b/.test(text) ? [index + 1] : []));
      const outcome = await navigateCount(source, uses, overrideLine);
      const base = await navigateCount(source, [], baseLine);

      // `Override` is a subclass of `Base`, so it comes before it in every order, whichever level each one sits on.
      const isWrite = (line: number): boolean => lines[line - 1]!.includes("self.count =");
      expect(outcome.targets).toEqual(uses.map((line) => (isWrite(line) ? line : overrideLine)));
      expect(outcome.referenceLines).toEqual(expect.arrayContaining([overrideLine, ...uses]));
      expect(outcome.coverage).toBe("complete");
      expect(base.referenceLines).toEqual([baseLine]);
    },
  );

  it("resolves self.count to the same property when the base is not listed again", async () => {
    const source = redundantBaseSource(plainBaseBinding, "Branch", writeAndRead);
    const outcome = await navigateCount(source, [11, 13], 5);

    expect(outcome.targets).toEqual([11, 5]);
    expect(outcome.referenceLines).toEqual(expect.arrayContaining([5, 11, 13]));
  });

  /** `Mid.count` and `Right.count` are unrelated properties; `Left` derives from `Mid`, and `Child` from `Left` and `Right`. */
  const unrelatedPropertiesSource = (bases: string): string =>
    [
      "class Mid:",
      "    @property",
      "    def count(self):",
      "        return 1",
      "class Left(Mid):",
      "    pass",
      "class Right:",
      "    @property",
      "    def count(self):",
      "        return 2",
      `class Child(${bases}):`,
      "    def __init__(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");

  it.each(["Left, Right", "Right, Left"])(
    "follows the method resolution order of Child(%s) between unrelated properties at different depths",
    async (bases) => {
      const source = unrelatedPropertiesSource(bases);
      const outcome = await navigateCount(source, [13, 15], 3);
      const right = await navigateCount(source, [], 9);

      // The first base with everything above it comes before the second one.
      const isLeft = bases.startsWith("Left");
      expect(outcome.targets).toEqual([13, isLeft ? 3 : 9]);
      expect(outcome.referenceLines).toEqual(isLeft ? [3, 13, 15] : [3]);
      expect(outcome.coverage).toBe("complete");
      expect(right.referenceLines).toEqual(isLeft ? [9] : [9, 13, 15]);
    },
  );

  it("opens the plain class attribute that replaces a property later in the class", async () => {
    const source = [
      "class Counter:",
      "    @property",
      "    def count(self):",
      "        return 1",
      "    count = 0",
      "    def write(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");
    const outcome = await navigateCount(source, [7, 9], 5);

    // The class-level binding that runs last is `count = 0`, and the class gives the name before any method writes it.
    expect(outcome.targets).toEqual([5, 5]);
  });

  it.each([
    {
      name: "a plain class attribute before the property",
      lines: [
        "class Counter:",
        "    count = 0",
        "    @property",
        "    def count(self):",
        "        return 1",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
      probes: [7, 9],
      property: 4,
    },
    {
      name: "a deleter after the setter",
      lines: [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        return 1",
        "    @count.setter",
        "    def count(self, value):",
        "        pass",
        "    @count.deleter",
        "    def count(self):",
        "        pass",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
      probes: [12, 14],
      property: 3,
    },
    {
      name: "an annotation without a value after the property",
      lines: [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        return 1",
        "    count: int",
        "    def write(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
      probes: [7, 9],
      property: 3,
    },
  ])("keeps the property as the class-level binding with $name", async ({ lines, probes, property }) => {
    const outcome = await navigateCount(lines.join("\n"), probes, property);

    expect(outcome.targets).toEqual([property, property]);
    expect(outcome.coverage).toBe("complete");
  });

  /** A `Counter` class whose `count` property comes from `form` (lines 4 and on), then an instance write and read. */
  const counterWith = (form: string[]): string[] => [
    "class Counter:",
    "    def get_count(self):",
    "        return 1",
    ...form,
    "    def write(self):",
    "        self.count = 3",
    "    def read(self):",
    "        return self.count",
  ];

  it.each([
    {
      name: "a getter that replaces a property() assignment",
      form: ["    count = property(get_count)", "    @count.getter", "    def count(self):", "        return 2"],
      target: 4,
    },
    {
      name: "a property that replaces a property() assignment",
      form: ["    count = property(get_count)", "    @property", "    def count(self):", "        return 2"],
      target: 6,
    },
    {
      name: "a property() assignment that replaces a property",
      form: ["    @property", "    def count(self):", "        return 2", "    count = property(get_count)"],
      target: 7,
    },
    {
      name: "a setter that updates a property() assignment",
      form: ["    count = property(get_count)", "    @count.setter", "    def count(self, value):", "        pass"],
      target: 4,
    },
    {
      name: "a deleter that updates a property() assignment",
      form: ["    count = property(get_count)", "    @count.deleter", "    def count(self):", "        pass"],
      target: 4,
    },
  ])("resolves self.count to the last binding that makes the property: $name", async ({ form, target }) => {
    const lines = counterWith(form);
    const write = lines.findIndex((text) => text.includes("self.count = 3")) + 1;
    const outcome = await navigateCount(lines.join("\n"), [write, write + 2], target);

    // Another `property` replaces the first one. What only adds an accessor belongs to the property that it is made from.
    expect(outcome.targets).toEqual([target, target]);
    expect(outcome.referenceLines).toEqual(expect.arrayContaining([target, write, write + 2]));
  });

  it.each([
    {
      name: "an annotation without a value in the subclass",
      opens: "annotation",
      lines: [
        ...base,
        "class Child(Base):",
        "    count: int",
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
    },
    {
      name: "an annotation in a class between the subclass and the property",
      opens: "write",
      lines: [
        ...base,
        "class Mid(Base):",
        "    count: int",
        "class Child(Mid):",
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
    },
    {
      name: "an annotation in a base that comes before the property's class",
      opens: "write",
      lines: [
        ...base,
        "class Left:",
        "    count: int",
        "class Child(Left, Base):",
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ],
    },
  ])("opens the nearest declaration of the name, also $name", async ({ lines, opens }) => {
    const write = lines.findIndex((text) => text.includes("self.count = 3")) + 1;
    const annotation = lines.findIndex((text) => text.trim() === "count: int") + 1;
    const outcome = await navigateCount(lines.join("\n"), [write, write + 2], 5);
    const annotated = await navigateCount(lines.join("\n"), [], annotation);

    // A type checker takes `count: int` for the declaration. The write in the class itself is nearer than one above it.
    const nearest = opens === "annotation" ? annotation : write;
    expect(outcome.targets).toEqual([nearest, nearest]);
    expect(outcome.referenceLines).toEqual([5, 7, 8]);
    expect(annotated.referenceLines).toEqual([annotation, write, write + 2]);
  });

  it("opens the annotated attribute of a subclass that gives it a value", async () => {
    const source = [
      ...base,
      "class Child(Base):",
      "    count: int = 5",
      "    def __init__(self):",
      "        self.count = 3",
      "    def read(self):",
      "        return self.count",
    ].join("\n");
    const outcome = await navigateCount(source, [13, 15], 11);

    // `count: int = 5` hides the property, and the class gives the name before any method writes it.
    expect(outcome.targets).toEqual([11, 11]);
  });

  it("resolves self.count to an annotation without a value when no class of the hierarchy has a property", async () => {
    const source = ["class Child:", "    count: int", "    def read(self):", "        return self.count"].join("\n");
    const outcome = await navigateCount(source, [4], 2);

    expect(outcome.targets).toEqual([2]);
    expect(outcome.referenceLines).toEqual(expect.arrayContaining([2, 4]));
  });
});

describeTypeParameterReceiverRows("python", "Python PEP 695 type parameter beside a same-named class");

describe("Python dotted imports with rebound roots", () => {
  it("keeps positioned bindings and lazy imports consistent across consumers", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-dotted-bindings-"));
    try {
      await writeFixtureFiles(root, PYTHON_DOTTED_IMPORT_FILES);
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      await expectPythonDottedImports(root, index, graph, "language");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
