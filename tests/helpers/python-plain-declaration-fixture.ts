import { isRun } from "./python-decorated-definition-fixture.js";
import { expect } from "vitest";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { expectGoto, placeOf, type Batch3Fixture } from "./csharp-java-batch3-fixture.js";
import { probeAnswers, snapshotOf, type Site } from "./warm-builds.js";

export const PYTHON_PLAIN_DECLARATION_SOURCES = {
  "main.py": `def tag():
    tag = 1
    return tag

def iterate(values):
    for iterate in values:
        iterate = 2
        return iterate
    return 0

def factory():
    def inner():
        inner = 3
        return inner
    return inner()

class Widget:
    Widget = 5
    attribute = Widget

    def render(self):
        render = 4
        return render

def use():
    widget = Widget()
    return tag(), iterate((1,)), factory(), widget.render(), widget.attribute, loop_only((1,))

def loop_only(values):
    for loop_only in values:
        return 6
    return 0
`,
};

type PlainDeclarationCase = {
  declaration: Site;
  call: Site;
  localRead: Site;
  localBinding: Site;
  localWrite?: Site;
  caller?: string;
};

export const PYTHON_PLAIN_DECLARATION_CASES: readonly PlainDeclarationCase[] = [
  {
    declaration: { file: "main.py", line: 1, token: "tag" },
    call: { file: "main.py", line: 27, token: "tag" },
    localRead: { file: "main.py", line: 3, token: "tag" },
    localBinding: { file: "main.py", line: 2, token: "tag" },
  },
  {
    declaration: { file: "main.py", line: 5, token: "iterate" },
    call: { file: "main.py", line: 27, token: "iterate" },
    localRead: { file: "main.py", line: 8, token: "iterate" },
    // The loop target is the first binding of the local; the reassignment below it is a write.
    localBinding: { file: "main.py", line: 6, token: "iterate" },
    localWrite: { file: "main.py", line: 7, token: "iterate" },
  },
  {
    declaration: { file: "main.py", line: 12, token: "inner" },
    call: { file: "main.py", line: 15, token: "inner" },
    localRead: { file: "main.py", line: 14, token: "inner" },
    localBinding: { file: "main.py", line: 13, token: "inner" },
    caller: "factory",
  },
  {
    declaration: { file: "main.py", line: 17, token: "Widget" },
    call: { file: "main.py", line: 26, token: "Widget" },
    localRead: { file: "main.py", line: 19, token: "Widget" },
    localBinding: { file: "main.py", line: 18, token: "Widget" },
  },
  {
    declaration: { file: "main.py", line: 21, token: "render" },
    call: { file: "main.py", line: 27, token: "render" },
    localRead: { file: "main.py", line: 23, token: "render" },
    localBinding: { file: "main.py", line: 22, token: "render" },
  },
  {
    declaration: { file: "main.py", line: 29, token: "loop_only" },
    call: { file: "main.py", line: 27, token: "loop_only" },
    localRead: { file: "main.py", line: 30, token: "values" },
    localBinding: { file: "main.py", line: 29, token: "values" },
  },
];

export async function expectPythonPlainDeclaration(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  { declaration, call, localRead, localBinding }: PlainDeclarationCase,
): Promise<void> {
  await expectGoto(fixture, index, declaration, declaration);
  await expectGoto(fixture, index, call, declaration);
  await expectGoto(fixture, index, localRead, localBinding);
}

export async function expectPythonPlainConsumers(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const { root, files, sources } = fixture;
  const snapshot = await snapshotOf(root, index);
  const bindings: Array<{ definition: Site; uses: Site[] }> = [];
  for (const { declaration, call, localRead, localBinding, localWrite } of PYTHON_PLAIN_DECLARATION_CASES) {
    // The loop-only case checks the iterable parameter, not a same-name local read.
    if (declaration.token !== localBinding.token) continue;
    bindings.push({ definition: declaration, uses: [call] });
    bindings.push({ definition: localBinding, uses: localWrite ? [localWrite, localRead] : [localRead] });
  }
  const answers = await probeAnswers(root, snapshot, {
    uses: [],
    declarations: bindings.map(({ definition }) => definition),
    rename: true,
  });
  const sites = bindings.map(({ definition, uses }) =>
    [definition, ...uses]
      .map((site) => {
        const { line, column } = placeOf(sources, site);
        return `${site.file}:${line}:${column}`;
      })
      .sort(),
  );
  expect(answers.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
  expect(answers.renames.map((rename) => (typeof rename === "string" ? rename : rename.sites))).toEqual(sites);

  const module = index.byFile.get(fileIdentityKey(files["main.py"]!))!;
  const idAt = (site: Site): string => {
    const { line, column } = placeOf(sources, site);
    const definition = module.locals.find(
      (local) => local.range.start.line === line && local.range.start.column === column,
    )!;
    return defNodeId(definition);
  };
  const graph = snapshot.symbolGraph;
  const calls = graph.edges.flatMap(({ label, from, to }) => {
    if (!isRun(label)) return [];
    const caller = graph.nodes.get(from)?.name;
    return caller === "use" || caller === "factory" ? [`${caller} -> ${to}`] : [];
  });
  expect(calls.sort()).toEqual(
    [
      `use -> ${idAt({ file: "main.py", line: 11, token: "factory" })}`,
      ...PYTHON_PLAIN_DECLARATION_CASES.map(({ caller = "use", declaration }) => `${caller} -> ${idAt(declaration)}`),
    ].sort(),
  );
}
