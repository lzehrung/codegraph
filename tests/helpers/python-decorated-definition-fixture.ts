import path from "node:path";
import { expect } from "vitest";
import { defNodeId, type SymbolGraph } from "../../src/graphs/symbol-graph.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { placeOf, type Batch3Fixture, type Place } from "./csharp-java-batch3-fixture.js";

const PARAMETER_DECOYS = `def decoy(render, Card):
    endpoint = 'local'

    # These names belong to this function, not the decorated declarations.
    return endpoint, render, Card`;

export const PYTHON_DECORATED_SOURCES = {
  "api.py": `from dataclasses import dataclass


def setupmethod(value):
    return value


def configure(flag):
    return setupmethod


${PARAMETER_DECOYS}


@setupmethod
@configure(True)
def render(render):
    return render


@dataclass(frozen=True)
class Card:
    value: str

    @setupmethod
    def endpoint(self, endpoint):
        return endpoint

    def local_call(self):
        return self.endpoint(render(self.value))


def same_file():
    return Card('same').endpoint(render('same'))
`,
  "use.py": `from api import Card, render


def outside():
    card = Card('outside')
    return card.endpoint(render('outside'))
`,
};

export const PYTHON_DECORATED_EXPORT_SOURCES = {
  ...PYTHON_DECORATED_SOURCES,
  "api.py": PYTHON_DECORATED_SOURCES["api.py"].replace(
    PARAMETER_DECOYS,
    `def decoy():
    endpoint = 'local'
    render = 'local'
    Card = 'local'
    return endpoint, render, Card`,
  ),
};

export const PYTHON_DECORATED_CASES: ReadonlyArray<{
  declaration: Place;
  uses: readonly Place[];
  callers: readonly string[];
}> = [
  {
    declaration: { file: "api.py", line: 21, token: "render" },
    uses: [
      { file: "api.py", line: 34, token: "render" },
      { file: "api.py", line: 38, token: "render" },
      { file: "use.py", line: 1, token: "render" },
      { file: "use.py", line: 6, token: "render" },
    ],
    callers: ["api.py:local_call", "api.py:same_file", "use.py:outside"],
  },
  {
    declaration: { file: "api.py", line: 26, token: "Card" },
    uses: [
      { file: "api.py", line: 38, token: "Card" },
      { file: "use.py", line: 1, token: "Card" },
      { file: "use.py", line: 5, token: "Card" },
    ],
    callers: ["api.py:same_file", "use.py:outside"],
  },
  {
    declaration: { file: "api.py", line: 30, token: "endpoint" },
    uses: [
      { file: "api.py", line: 34, token: "endpoint" },
      { file: "api.py", line: 38, token: "endpoint" },
      { file: "use.py", line: 6, token: "endpoint" },
    ],
    callers: ["api.py:local_call", "api.py:same_file", "use.py:outside"],
  },
];

export const PYTHON_DECORATED_LOCAL_READS: ReadonlyArray<{ use: Place; target: Place }> = [
  { use: { file: "api.py", line: 16, token: "render" }, target: { file: "api.py", line: 12, token: "render" } },
  { use: { file: "api.py", line: 16, token: "Card" }, target: { file: "api.py", line: 12, token: "Card" } },
  { use: { file: "api.py", line: 16, token: "endpoint" }, target: { file: "api.py", line: 13, token: "endpoint" } },
  {
    use: { file: "api.py", line: 22, token: "render" },
    target: { file: "api.py", line: 21, token: "render", nth: 2 },
  },
  {
    use: { file: "api.py", line: 31, token: "endpoint" },
    target: { file: "api.py", line: 30, token: "endpoint", nth: 2 },
  },
];

/** A call of a class makes an object of it. */
export const isRun = (label: string | undefined): boolean => label === "calls" || label === "instantiates";

export function expectPythonDecoratedCalls(fixture: Batch3Fixture, index: ProjectIndex, graph: SymbolGraph): void {
  for (const { declaration, callers } of PYTHON_DECORATED_CASES) {
    const at = placeOf(fixture.sources, declaration);
    const mod = index.byFile.get(fileIdentityKey(fixture.files[declaration.file]!));
    const definition = mod?.locals.find(
      (local) => local.range.start.line === at.line && local.range.start.column === at.column,
    );
    expect(definition, declaration.token).toBeDefined();
    const target = defNodeId(definition!);
    const edges = graph.edges.flatMap((edge) => {
      if (!isRun(edge.label) || graph.nodes.get(edge.to)?.name !== declaration.token) return [];
      const from = graph.nodes.get(edge.from)!;
      return [[`${normalizePath(path.relative(fixture.root, from.file))}:${from.name}`, edge.to]];
    });
    expect(edges.sort(), declaration.token).toEqual(callers.map((caller) => [caller, target]));
  }
}
