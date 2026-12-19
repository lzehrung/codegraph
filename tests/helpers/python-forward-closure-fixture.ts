import { expect } from "vitest";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { markedSource } from "./marked-source.js";
import { placeKeys } from "./rename-edits.js";
import { probeAnswers, siteOf } from "./warm-builds.js";

// Minimized from Lib/json/encoder.py: a closure and its nested closure read a function
// defined later by the factory; the later function calls back into the first closure.
export const EARLY_CALLS = markedSource("factory.py", [
  "from fallback import later",
  "",
  "def factory():",
  "    def first():  # first declaration",
  "        def deeper():  # deeper declaration",
  "            return later()  # deep forward",
  "        return later(), deeper()  # forward",
  "",
  "    def from_parameter(later):  # parameter declaration",
  "        return later()  # parameter use",
  "",
  "    def from_local():",
  "        later = lambda: 2  # local declaration",
  "        return later()  # local use",
  "",
  "    class Namespace:",
  "        later = 3  # class declaration",
  "        class_read = later  # class use",
  "        def method(self, value=later):  # method declaration",
  "            return later()  # method forward",
  "",
  "    callback = lambda: later()  # lambda forward",
  "",
  "    def nonlocal_read():  # nonlocal declaration",
  "        nonlocal later  # nonlocal directive",
  "        return later()  # nonlocal forward",
  "",
  "    def global_read():  # global declaration",
  "        global later  # global directive",
  "        return later()  # global use",
  "",
  "    def later():  # nested declaration",
  "        return first()  # back call",
  "",
  "    return later  # factory result",
  "",
  "def unrelated():",
  "    return later()  # import use",
]);

const FALLBACK = markedSource("fallback.py", ["def later():  # module declaration", "    return -1"]);
export const PYTHON_FORWARD_SOURCES = { [EARLY_CALLS.name]: EARLY_CALLS.text, [FALLBACK.name]: FALLBACK.text };
const sources = PYTHON_FORWARD_SOURCES;
const forward = [
  EARLY_CALLS.at("later", "# deep forward"),
  EARLY_CALLS.at("later", "# forward"),
  EARLY_CALLS.at("later", "# method forward"),
  EARLY_CALLS.at("later", "# lambda forward"),
  EARLY_CALLS.at("later", "# nonlocal forward"),
];
export const PYTHON_FORWARD_DECLARATION = EARLY_CALLS.at("later", "# nested declaration");
export const PYTHON_FORWARD_REFERENCES = [
  PYTHON_FORWARD_DECLARATION,
  ...forward,
  EARLY_CALLS.at("later", "# nonlocal directive"),
  EARLY_CALLS.at("later", "# factory result"),
];

export const PYTHON_FORWARD_GOTOS = [
  ...forward.map((use) => ({ use, target: PYTHON_FORWARD_DECLARATION })),
  { use: EARLY_CALLS.at("later", "# parameter use"), target: EARLY_CALLS.at("later", "# parameter declaration") },
  { use: EARLY_CALLS.at("later", "# local use"), target: EARLY_CALLS.at("later", "# local declaration") },
  { use: EARLY_CALLS.at("later", "# class use"), target: EARLY_CALLS.at("later", "# class declaration") },
  { use: EARLY_CALLS.at("later", "# method declaration"), target: EARLY_CALLS.at("later", "# class declaration") },
  { use: EARLY_CALLS.at("later", "# import use"), target: FALLBACK.at("later", "# module declaration") },
  { use: EARLY_CALLS.at("later", "# global use"), target: FALLBACK.at("later", "# module declaration") },
  { use: EARLY_CALLS.at("first", "# back call"), target: EARLY_CALLS.at("first", "# first declaration") },
];

export const PYTHON_FORWARD_PROBE = {
  uses: [
    EARLY_CALLS.site("later", "# deep forward"),
    EARLY_CALLS.site("later", "# forward"),
    EARLY_CALLS.site("later", "# method forward"),
    EARLY_CALLS.site("later", "# lambda forward"),
    EARLY_CALLS.site("later", "# nonlocal forward"),
    EARLY_CALLS.site("later", "# parameter use"),
    EARLY_CALLS.site("later", "# local use"),
    EARLY_CALLS.site("later", "# class use"),
    EARLY_CALLS.site("later", "# method declaration"),
    EARLY_CALLS.site("later", "# import use"),
    EARLY_CALLS.site("later", "# global use"),
    EARLY_CALLS.site("first", "# back call"),
  ],
  declarations: [EARLY_CALLS.site("later", "# nested declaration"), FALLBACK.site("later", "# module declaration")],
  rename: true,
  newName: "renamed_helper",
};

export async function expectPythonForwardClosure(root: string, snapshot: AgentProjectSnapshot): Promise<void> {
  const answers = await probeAnswers(root, snapshot, PYTHON_FORWARD_PROBE);
  const hit = placeKeys(sources, [PYTHON_FORWARD_DECLARATION])[0]!;
  const expected = PYTHON_FORWARD_GOTOS.map(({ target }) => placeKeys(sources, [target])[0]);
  expect(answers.gotos).toEqual(expected);
  const wanted = placeKeys(sources, PYTHON_FORWARD_REFERENCES);
  const imported = placeKeys(sources, [
    FALLBACK.at("later", "# module declaration"),
    { file: EARLY_CALLS.name, line: 1, token: "later" },
    EARLY_CALLS.at("later", "# import use"),
    EARLY_CALLS.at("later", "# global directive"),
    EARLY_CALLS.at("later", "# global use"),
  ]);
  expect(answers.references).toEqual([
    { coverage: "complete", sites: wanted },
    { coverage: "complete", sites: imported },
  ]);
  expect(answers.renames[0]).toEqual({ safe: true, sites: wanted });
  expect(answers.renames[1]).toMatchObject({ sites: imported });

  const definitions = new Map(
    [...snapshot.index.byFile.values()].flatMap((mod) =>
      mod.locals.map((def) => [defNodeId(def), siteOf(root, def.file, def.range)] as const),
    ),
  );
  const sites = forward.map((use) => placeKeys(sources, [use])[0]!);
  const edges = snapshot.symbolGraph.edges.flatMap((edge) => {
    if (edge.label !== "calls" || !edge.site) return [];
    const to = definitions.get(edge.to);
    const at = siteOf(root, edge.site.file, edge.site.range);
    if (to !== hit && !sites.includes(at)) return [];
    return [[definitions.get(edge.from), to, at].join(" -> ")];
  });
  const callers = [
    EARLY_CALLS.at("deeper", "# deeper declaration"),
    EARLY_CALLS.at("first", "# first declaration"),
    EARLY_CALLS.at("method", "# method declaration"),
    EARLY_CALLS.at("factory", "def factory():"),
    EARLY_CALLS.at("nonlocal_read", "# nonlocal declaration"),
  ];
  expect(edges.sort()).toEqual(
    callers.map((caller, index) => [placeKeys(sources, [caller])[0], hit, sites[index]].join(" -> ")).sort(),
  );
  expect(answers.calls).toContain(
    `factory.py:later -> factory.py:first @${placeKeys(sources, [EARLY_CALLS.at("first", "# back call")])[0]}`,
  );
}
