import { expect } from "vitest";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { markedSource } from "./marked-source.js";
import { placeKeys } from "./rename-edits.js";
import { probeAnswers, siteOf, type Site } from "./warm-builds.js";

type Rebind = "wrapped" | "decorated" | "before" | "retargeted" | "plain" | "conditional";
type Reader = "closure" | "lambda" | "nonlocal" | "eager";

type ReboundClosureCase = {
  shape: string;
  rebind: Rebind;
  method: boolean;
  reader?: Reader;
};

export type ReboundClosureFixture = {
  sources: Record<string, string>;
  def: Site;
  assignment: Site | undefined;
  rhs: Site | undefined;
  reader: Site;
  owner: Site;
  rhsIsCall: boolean;
  expectedUse: Site | undefined;
  use: Site;
  nonlocal?: Site;
  local: Site;
  localUse: Site;
  parameter: Site;
  parameterUse: Site;
  control: Site;
  controlUse: Site;
  decoy: Site;
  importSite: Site;
};

export const PYTHON_REBOUND_CLOSURES: readonly ReboundClosureCase[] = [
  { shape: "method with wrap assignment", rebind: "wrapped", method: true },
  { shape: "function with wrap assignment", rebind: "wrapped", method: false },
  { shape: "decorator", rebind: "decorated", method: false },
  { shape: "assignment before def", rebind: "before", method: false },
  { shape: "lambda after wrap assignment", rebind: "wrapped", method: false, reader: "lambda" },
  { shape: "nonlocal read after wrap assignment", rebind: "wrapped", method: false, reader: "nonlocal" },
  { shape: "eager read after method assignment", rebind: "wrapped", method: true, reader: "eager" },
  { shape: "eager read after function assignment", rebind: "wrapped", method: false, reader: "eager" },
  { shape: "eager read after conditional assignment", rebind: "conditional", method: false, reader: "eager" },
  { shape: "plain nested def in a method", rebind: "plain", method: true },
];

export function pythonReboundClosure(
  rebind: Rebind,
  method: boolean,
  { file = "closures.py", reader = "closure" }: { file?: string; reader?: Reader } = {},
): ReboundClosureFixture {
  const conditional = rebind === "conditional";
  const rebound = rebind === "wrapped" || rebind === "before" || conditional;
  const wrapping = rebind === "wrapped" || rebind === "retargeted" || conditional;
  const eager = reader === "eager";
  const lhs = rebind === "retargeted" ? "replacement" : "helper";
  const assignmentLine = `${lhs} = ${eager ? "helper()" : "lru_cache(helper)"}  # assignment`;
  let writeLines: string[] = [];
  if (conditional) writeLines = ["if flag:", `    ${assignmentLine}`];
  else if (wrapping) writeLines = [assignmentLine];
  let readerLines = ["def reader():  # reader def"];
  if (eager) {
    readerLines = ["result = helper()  # use"];
  } else if (reader === "lambda") {
    readerLines = ["reader = lambda: helper()  # use"];
  } else {
    if (reader === "nonlocal") readerLines.push("    nonlocal helper");
    readerLines.push("    return helper()  # use");
  }
  const source = markedSource(file, [
    "from functools import lru_cache",
    "from fallback import helper  # imported",
    "",
    ...(method
      ? ["class Factory:", "    helper = -1  # class decoy", "    def factory(self):  # owner def"]
      : [`def factory(${conditional ? "flag" : ""}):  # owner def`]),
    ...[
      ...(rebind === "before" ? ["helper = int  # assignment"] : []),
      ...(rebind === "decorated" ? ["@lru_cache"] : []),
      "def helper():  # closure def",
      eager ? "    return lambda: 1" : "    return 1",
      ...writeLines,
      ...readerLines,
      "def from_parameter(helper):  # parameter def",
      "    return helper  # parameter use",
      "def from_local():",
      "    helper = int  # local def",
      "    return helper  # local use",
      eager ? "return result" : "return reader",
    ].map((line) => (method ? `        ${line}` : `    ${line}`)),
    "",
    "def control():  # control def",
    "    return helper()  # genuine module read",
    '__all__ = ["control"]',
    "",
  ]);
  const fallback = markedSource("fallback.py", ["def helper():  # decoy def", "    return 0", ""]);
  const def = source.site("helper", "# closure def");
  const assignment = rebound ? source.site("helper", "# assignment") : undefined;
  const owner = source.site("factory", "# owner def");
  let expectedUse = assignment ? undefined : def;
  if (eager && assignment && !conditional) expectedUse = assignment;
  return {
    sources: { [source.name]: source.text, [fallback.name]: fallback.text },
    def,
    assignment,
    rhs: wrapping ? source.site("helper", "# assignment", rebound ? 2 : 1) : undefined,
    reader: reader === "closure" || reader === "nonlocal" ? source.site("reader", "# reader def") : owner,
    owner,
    rhsIsCall: eager,
    expectedUse,
    use: source.site("helper", "# use"),
    ...(reader === "nonlocal" ? { nonlocal: source.site("helper", "nonlocal helper") } : {}),
    local: source.site("helper", "# local def"),
    localUse: source.site("helper", "# local use"),
    parameter: source.site("helper", "# parameter def"),
    parameterUse: source.site("helper", "# parameter use"),
    control: source.site("control", "# control def"),
    controlUse: source.site("helper", "# genuine module read"),
    decoy: fallback.site("helper", "# decoy def"),
    importSite: source.site("helper", "# imported"),
  };
}

export async function expectPythonReboundClosure(
  root: string,
  snapshot: AgentProjectSnapshot,
  fixture: ReboundClosureFixture,
) {
  const { sources, def, assignment, rhs, use, localUse, parameterUse, controlUse, decoy, importSite, expectedUse } =
    fixture;
  const places = (...sites: Site[]) =>
    placeKeys(
      sources,
      sites.map(({ file, line, token, occurrence }) => ({ file, line, token, nth: occurrence ?? 1 })),
    );
  const key = (site: Site) => places(site)[0]!;
  const declarationSites = [def, ...(rhs ? [rhs] : []), ...(expectedUse === def ? [use] : [])];
  const answers = await probeAnswers(root, snapshot, {
    uses: [use, ...(rhs ? [rhs] : []), localUse, parameterUse, controlUse],
    declarations: [def, ...(assignment ? [assignment] : []), decoy],
    newName: "renamed_helper",
    rename: true,
    detail: true,
  });
  expect(answers.gotos).toEqual([
    expectedUse ? key(expectedUse) : "not_found",
    ...(rhs ? [key(def)] : []),
    key(fixture.local),
    key(fixture.parameter),
    key(decoy),
  ]);
  const coverage = assignment ? "partial" : "complete";
  const doubt = expectedUse ? undefined : key(fixture.nonlocal ?? use);
  const sites = [
    places(...declarationSites),
    ...(assignment ? [places(assignment, ...(expectedUse === assignment ? [use] : []))] : []),
    places(decoy, importSite, controlUse),
  ];
  expect(answers.references).toEqual(
    sites.map((locations, index) => {
      if (index !== sites.length - 1) return { coverage, sites: locations };
      return doubt
        ? { coverage: "partial", sites: locations, unaccountedOccurrence: doubt }
        : { coverage: "complete", sites: locations };
    }),
  );
  expect(answers.renames).toMatchObject(
    sites.map((locations, index) => {
      if (index !== sites.length - 1) return { safe: !assignment, sites: locations };
      return doubt
        ? { safe: false, sites: locations, warnings: [`unaccounted_occurrence:${doubt}`] }
        : { safe: true, sites: locations };
    }),
  );
  if (assignment) {
    for (const rename of answers.renames.slice(0, 2)) {
      expect(rename).toMatchObject({
        warnings: expect.arrayContaining([expect.stringMatching(/^unresolved_reference:/u)]),
      });
    }
    if (!expectedUse) expect(answers.uses?.filter((edge) => edge.endsWith(` @${key(use)}`))).toEqual([]);
  }

  const definitions = new Map(
    [...snapshot.index.byFile.values()].flatMap((mod) =>
      mod.locals.map((local) => [defNodeId(local), siteOf(root, local.file, local.range)] as const),
    ),
  );
  const atUse = key(use);
  const atControl = key(controlUse);
  const atRhs = fixture.rhsIsCall && rhs ? key(rhs) : undefined;
  const calls = snapshot.symbolGraph.edges.flatMap((edge) => {
    if (edge.label !== "calls" || !edge.site) return [];
    const at = siteOf(root, edge.site.file, edge.site.range);
    if (at !== atUse && at !== atControl && at !== atRhs) return [];
    return [[definitions.get(edge.from), definitions.get(edge.to), at]];
  });
  const expected = [[key(fixture.control), key(decoy), atControl]];
  if (expectedUse) expected.push([key(fixture.reader), key(expectedUse), atUse]);
  if (atRhs) expected.push([key(fixture.owner), key(def), atRhs]);
  expect(calls.sort()).toEqual(expected.sort());
  return answers;
}
