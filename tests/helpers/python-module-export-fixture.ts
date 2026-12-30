import { isRun } from "./python-decorated-definition-fixture.js";
import { expect } from "vitest";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { placeOf, type Batch3Fixture, type Place } from "./csharp-java-batch3-fixture.js";
import { markedSource } from "./marked-source.js";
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
    ["render", 12, []],
    ["Card", 15, []],
    ["label", 26, []],
    // The signatures of an overloaded function are one function with its body.
    ["over", 33, [30, 32]],
  ] as const
).map(([token, line, signatures]) => ({
  declaration: { file: "api.py", line, token },
  signatures: signatures.map((each) => ({ file: "api.py", line: each, token })),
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
  const sites = PYTHON_MODULE_EXPORT_CASES.map(({ declaration, signatures, imported, call }) =>
    [declaration, ...signatures, imported, call].map(at).sort(),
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
    .filter((edge) => isRun(edge.label) && graph.nodes.get(edge.from)?.name === "outside")
    .map((edge) => edge.to);
  expect(actual.sort()).toEqual(expected.sort());
}

export const PYTHON_MODULE_REBIND = markedSource("m.py", [
  "c = 1  # assignment",
  "for c in (2,):  # loop target",
  "    seen = c  # loop read",
  "",
  "def update():",
  "    c = 100  # enclosing local",
  "    def mutate():",
  "        global c  # global directive",
  "        c = c + 3  # global assignment",
  "        c += 1  # global augmented write",
  "        return c  # global return",
  "    return mutate() if c == 100 else c  # enclosing reads",
]);
export const PYTHON_MODULE_REBIND_USER = markedSource("use.py", [
  "import m",
  "print(m.c, m.update(), m.c)  # importing reads",
]);
export const PYTHON_MODULE_REBIND_SOURCES = {
  [PYTHON_MODULE_REBIND.name]: PYTHON_MODULE_REBIND.text,
  [PYTHON_MODULE_REBIND_USER.name]: PYTHON_MODULE_REBIND_USER.text,
};

export function pythonModuleRebindSites() {
  const module = PYTHON_MODULE_REBIND;
  const declaration = module.at("c", "# assignment");
  const loop = module.at("c", "# loop target");
  const globalWrite = module.at("c", "# global assignment");
  const importedRead = PYTHON_MODULE_REBIND_USER.at("c", "# importing reads");
  const sites = [
    declaration,
    loop,
    module.at("c", "# loop read"),
    module.at("c", "# global directive"),
    globalWrite,
    module.at("c", "# global assignment", 2),
    module.at("c", "# global augmented write"),
    module.at("c", "# global return"),
    importedRead,
    PYTHON_MODULE_REBIND_USER.at("c", "# importing reads", 2),
  ];
  return { declaration, loop, globalWrite, importedRead, sites };
}
