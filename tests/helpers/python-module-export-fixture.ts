import { expect } from "vitest";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { placeOf, type Batch3Fixture, type Place } from "./csharp-java-batch3-fixture.js";
import { probeAnswers, snapshotOf } from "./warm-builds.js";
import type { ProjectIndex } from "../../src/indexer/types.js";

export const PYTHON_MODULE_EXPORT_SOURCES = {
  "api.py": `from typing import overload

def identity(value):
    return value

def decoys():
    render = 'local'
    Card = 'local'
    over = 'local'
    return render, Card, over

def render(value):
    return value

class Card:
    pass

class Session:
    def label(self, value):
        return -value

    def own(self):
        return self.label(1)

@identity
def label(value):
    return value

@overload
def over(value: int) -> int: ...
@overload
def over(value: str) -> str: ...
def over(value):
    return value
`,
  "use.py": `from api import Card, label, over, render

def outside():
    return Card(), label(1), over(2), render(3)
`,
};

export const PYTHON_MODULE_EXPORT_CASES = (
  [
    ["render", 12],
    ["Card", 15],
    ["label", 26],
    ["over", 33],
  ] as const
).map(([token, line]) => ({
  declaration: { file: "api.py", line, token },
  imported: { file: "use.py", line: 1, token },
  call: { file: "use.py", line: 4, token },
}));

export async function expectPythonModuleExports(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const { files, root, sources } = fixture;
  const snapshot = await snapshotOf(root, index);
  const declarations = PYTHON_MODULE_EXPORT_CASES.map(({ declaration }) => declaration);
  const uses = PYTHON_MODULE_EXPORT_CASES.flatMap(({ imported, call }) => [imported, call]);
  const answers = await probeAnswers(root, snapshot, { declarations, uses, rename: true });
  const at = (site: Place): string => {
    const { line, column } = placeOf(sources, site);
    return `${site.file}:${line}:${column}`;
  };
  expect(answers.gotos).toEqual(declarations.flatMap((declaration) => [at(declaration), at(declaration)]));
  const sites = PYTHON_MODULE_EXPORT_CASES.map(({ declaration, imported, call }) =>
    [at(declaration), at(imported), at(call)].sort(),
  );
  expect(answers.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
  expect(answers.renames.map((rename) => (typeof rename === "string" ? rename : rename.sites))).toEqual(sites);

  const api = index.byFile.get(fileIdentityKey(files["api.py"]!))!;
  const expected = declarations.map((declaration) => {
    const { line, column } = placeOf(sources, declaration);
    const matching = api.exports.flatMap((entry) =>
      entry.type === "local" && entry.exportedAs === declaration.token ? [entry.target.range.start] : [],
    );
    expect(matching, declaration.token).toEqual([expect.objectContaining({ line, column })]);
    const target = api.locals.find((local) => local.range.start.line === line && local.range.start.column === column)!;
    return defNodeId(target);
  });
  const graph = snapshot.symbolGraph;
  const actual = graph.edges
    .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "outside")
    .map((edge) => edge.to);
  expect(actual.sort()).toEqual(expected.sort());
}
