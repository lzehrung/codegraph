import { expect } from "vitest";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { markedSource } from "./marked-source.js";
import { placeKeys } from "./rename-edits.js";
import { probeAnswers, siteOf, type Site } from "./warm-builds.js";

type ConditionalClosureCase = {
  shape: string;
  suite: readonly string[];
  decoy?: "module" | "star" | "conditional-import";
  keepsAssignment?: boolean;
  reader?: "method" | "lambda" | "nonlocal";
  imports?: readonly string[];
};

type ConditionalClosureFixture = {
  sources: Record<string, string>;
  binding: "helper" | "replacement" | "absent";
  decoy: Site;
  starDecoy: boolean;
  decoySites: Site[];
  candidates: Site[];
  caller: Site;
  use: Site;
  control: Site;
  controlUse: Site;
};

export const PYTHON_CONDITIONAL_CLOSURES: readonly ConditionalClosureCase[] = [
  {
    shape: "if/else",
    suite: [
      "    if flag:",
      "        def helper():  # binding",
      "            return 1",
      "    else:",
      "        def helper():  # binding",
      "            return 2",
    ],
  },
  {
    shape: "single-branch if",
    decoy: "module",
    suite: ["    if flag:", "        def helper():  # binding", "            return 1"],
  },
  {
    shape: "try/except redefinition",
    suite: [
      "    try:",
      "        if flag:",
      "            raise ValueError()",
      "        def helper():  # binding",
      "            return 1",
      "    except ValueError:",
      "        def helper():  # binding",
      "            return 2",
    ],
  },
  {
    shape: "try/except assignment",
    keepsAssignment: true,
    suite: [
      "    try:",
      "        if flag:",
      "            raise ValueError()",
      "        def helper():  # binding",
      "            return 1",
      "    except ValueError:",
      "        helper = int  # binding",
    ],
  },
  {
    shape: "with",
    decoy: "conditional-import",
    suite: ["    with cm:", "        def helper():  # binding", "            return 1"],
  },
  {
    shape: "for",
    decoy: "star",
    suite: ["    for row in rows:", "        def helper():  # binding", "            return row"],
  },
  {
    shape: "while/else",
    reader: "method",
    suite: [
      "    while flag:",
      "        break",
      "    else:",
      "        def helper():  # binding",
      "            return 1",
    ],
  },
  {
    shape: "lambda-body reader",
    reader: "lambda",
    suite: ["    if flag:", "        def helper():  # binding", "            return 1"],
  },
  {
    shape: "nonlocal reader",
    reader: "nonlocal",
    suite: ["    if flag:", "        def helper():  # binding", "            return 1"],
  },
  {
    shape: "decorated conditional def",
    imports: ["import functools"],
    suite: ["    if flag:", "        @functools.cache", "        def helper():  # binding", "            return 1"],
  },
];

export function pythonConditionalClosure(
  example: ConditionalClosureCase,
  binding: ConditionalClosureFixture["binding"] = "helper",
  file = "closures.py",
): ConditionalClosureFixture {
  const moduleDecoy = example.decoy === "module";
  const starDecoy = example.decoy === "star";
  const importLines: string[] = [];
  if (starDecoy) {
    importLines.push("from fallback import *");
  } else if (example.decoy === "conditional-import") {
    importLines.push("if True:", "    from fallback import helper  # imported");
  } else if (!moduleDecoy) {
    importLines.push("from fallback import helper  # imported");
  }
  const suite = binding === "absent" ? [] : example.suite.map((line) => line.replace("helper", binding));
  const reader = example.reader;
  let readerLines: string[];
  if (reader === "method") {
    readerLines = [
      "    class Namespace:",
      "        helper = int  # class attribute",
      "        def reader(self):  # reader declaration",
      "            return helper()  # deferred use",
    ];
  } else if (reader === "lambda") {
    readerLines = ["    reader = lambda: helper()  # deferred use"];
  } else {
    readerLines = ["    def reader():  # reader declaration"];
    // An explicit nonlocal requires that the factory bind its name.
    if (reader === "nonlocal" && binding !== "absent") readerLines.push(`        nonlocal ${binding}`);
    readerLines.push("        return helper()  # deferred use");
  }
  const source = markedSource(file, [
    ...importLines,
    ...(example.imports ?? []),
    "def factory(flag, rows, cm):",
    ...readerLines,
    ...suite,
    reader === "method" ? "    return Namespace.reader" : "    return reader",
    ...(moduleDecoy ? ["def helper():  # module declaration", "    return 0"] : []),
    "def control():  # control declaration",
    "    return helper()  # genuine module read",
    // Keep import rename safety separate from Python's implicit re-export handling.
    '__all__ = ["factory", "control"]',
    "",
  ]);
  const fallback = markedSource("fallback.py", ["def helper():  # module declaration", "    return 0", ""]);
  const decoy = (moduleDecoy ? source : fallback).site("helper", "# module declaration");
  const sources = { [source.name]: source.text, ...(!moduleDecoy && { [fallback.name]: fallback.text }) };
  const caller =
    reader === "lambda" ? source.site("factory", "def factory(") : source.site("reader", "# reader declaration");
  const use = source.site("helper", "# deferred use");
  const candidates =
    binding === "helper"
      ? suite.flatMap((line, i) =>
          line.endsWith("# binding") ? [{ file, line: use.line + 1 + i, token: "helper" }] : [],
        )
      : [];
  const control = source.site("control", "# control declaration");
  const controlUse = source.site("helper", "# genuine module read");
  const decoySites = [decoy, controlUse];
  if (!moduleDecoy && !starDecoy) decoySites.push(source.site("helper", "# imported"));
  if (binding !== "helper") decoySites.push(use);
  return { sources, binding, decoy, starDecoy, decoySites, candidates, caller, use, control, controlUse };
}

function places(fixture: ConditionalClosureFixture, sites: readonly Site[]): string[] {
  return placeKeys(
    fixture.sources,
    sites.map(({ file, line, token, occurrence = 1 }) => ({ file, line, token, nth: occurrence })),
  );
}

export async function expectPythonConditionalClosure(
  root: string,
  snapshot: AgentProjectSnapshot,
  fixture: ConditionalClosureFixture,
  keepsAssignment = false,
) {
  const { use, controlUse, decoy, decoySites, candidates } = fixture;
  const uncertain = fixture.binding === "helper";
  let target: Site | undefined = decoy;
  if (uncertain) target = keepsAssignment ? candidates.at(-1) : undefined;
  const key = (site: typeof use): string => places(fixture, [site])[0]!;
  const answers = await probeAnswers(root, snapshot, {
    uses: [use, controlUse],
    declarations: [decoy, ...candidates],
    newName: "renamed_helper",
    rename: true,
    detail: true,
  });
  expect(answers.gotos).toEqual([target ? key(target) : "not_found", key(decoy)]);
  const sites = [
    places(fixture, decoySites),
    ...candidates.map((candidate) => places(fixture, candidate === target ? [candidate, use] : [candidate])),
  ];
  const coverage = uncertain ? "partial" : "complete";
  expect(answers.references).toEqual(sites.map((locations) => ({ coverage, sites: locations })));
  // A wildcard import has no editable name token, independent of closure coverage.
  const safe = !uncertain && !fixture.starDecoy;
  expect(answers.renames).toMatchObject(sites.map((locations) => ({ safe, sites: locations })));
  if (uncertain) {
    for (const rename of answers.renames) {
      expect(rename).toMatchObject({
        warnings: expect.arrayContaining([expect.stringMatching(/^unresolved_reference:/u)]),
      });
    }
  }

  const definitions = new Map(
    [...snapshot.index.byFile.values()].flatMap((mod) =>
      mod.locals.map((def) => [defNodeId(def), siteOf(root, def.file, def.range)] as const),
    ),
  );
  const at = key(use);
  if (!target) expect(answers.uses?.filter((edge) => edge.endsWith(` @${at}`))).toEqual([]);
  const atControl = key(controlUse);
  const calls = snapshot.symbolGraph.edges.flatMap((edge) => {
    if (edge.label !== "calls" || !edge.site) return [];
    const site = siteOf(root, edge.site.file, edge.site.range);
    if (site !== at && site !== atControl) return [];
    return [[definitions.get(edge.from), definitions.get(edge.to), site]];
  });
  const expected = [[key(fixture.control), key(decoy), atControl]];
  if (target) expected.push([key(fixture.caller), key(target), at]);
  expect(calls.sort()).toEqual(expected.sort());
  return answers;
}
