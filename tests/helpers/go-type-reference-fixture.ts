import { expect } from "vitest";
import type { ProjectIndex } from "../../src/index.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { expectGoto, expectReferences, placeOf, type Batch3Fixture, type Place } from "./csharp-java-batch3-fixture.js";
import { probeAnswers, snapshotOf } from "./warm-builds.js";

const FILE = "model/model.go";
const CONSUMER = "consumer/consumer.go";

export const GO_TYPE_REFERENCE_SOURCES = {
  "go.mod": "module example.com/results\n\ngo 1.22\n",
  [FILE]: [
    "package model",
    "func Single() Widget { return Widget{} }",
    'func Tuple(Widget int) (Widget, error) { _ = Widget; panic("") }',
    "type Widget struct{}",
    "type Holder struct{ Widget Widget }",
    "type Embedded struct{ Widget }",
    "func (w *Widget) Method(input Widget) Widget { return input }",
    "func Named() (out Widget) { return }",
    "func FunctionType(input func() Widget) func(Widget) Widget { return nil }",
    'func Literal() { _ = func(Widget int) Widget { _ = Widget; panic("") } }',
    "func Variadic(values ...Widget) {}",
    "type Constraint interface{ ~int }",
    "func Generic[T Constraint](input T) T { return input }",
    "func GenericDecoy[Widget any](input Widget) Widget { return input }",
    "type GenericBox[T any] struct{ Value T }",
    "func (b GenericBox[Widget]) ValueOf() Widget { return b.Value }",
    "",
  ].join("\n"),
  "model/peer.go": "package model\nfunc Peer() Widget { return Widget{} }\n",
  "decoy/decoy.go": "package decoy\ntype Widget struct{}\ntype Constraint interface{ ~uint }\n",
  [CONSUMER]: [
    "package consumer",
    'import input "example.com/results/model"',
    'import "example.com/results/decoy"',
    "func Imported() input.Widget { return input.Widget{} }",
    "func Other() decoy.Widget { return decoy.Widget{} }",
    "func FromCall() { w := input.Single(); w.Method(w) }",
    "type Local struct{}",
    "func (Local) Method() {}",
    "func FromLocal() { l := Local{}; l.Method() }",
    "",
  ].join("\n"),
};

const here = (line: number, token: string, nth?: number) => ({
  file: FILE,
  line,
  token,
  ...(nth ? { nth } : {}),
});
const widget = here(4, "Widget");
const decoy = { file: "decoy/decoy.go", line: 2, token: "Widget" };
const widgetUses = [
  here(2, "Widget"),
  here(2, "Widget", 2),
  here(3, "Widget", 2),
  here(5, "Widget", 2),
  here(6, "Widget"),
  here(7, "Widget"),
  here(7, "Widget", 2),
  here(7, "Widget", 3),
  here(8, "Widget"),
  here(9, "Widget"),
  here(9, "Widget", 2),
  here(9, "Widget", 3),
  here(10, "Widget", 2),
  here(11, "Widget"),
  { file: "model/peer.go", line: 2, token: "Widget" },
  { file: "model/peer.go", line: 2, token: "Widget", nth: 2 },
  { file: CONSUMER, line: 4, token: "Widget" },
  { file: CONSUMER, line: 4, token: "Widget", nth: 2 },
];
const constraint = here(12, "Constraint");
const constraintUse = here(13, "Constraint");
const generic = here(13, "T");
const genericUses = [here(13, "T", 2), here(13, "T", 3)];
const genericDecoy = here(14, "Widget");
const decoyUses = [
  { file: CONSUMER, line: 5, token: "Widget" },
  { file: CONSUMER, line: 5, token: "Widget", nth: 2 },
];
const method = here(7, "Method");
const resultCall = { file: CONSUMER, line: 6, token: "Method" };
const localMethod = { file: CONSUMER, line: 8, token: "Method" };
const localCall = { file: CONSUMER, line: 9, token: "Method" };

export async function expectGoResultTypeGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const use of widgetUses) await expectGoto(fixture, index, use, widget);
  await expectGoto(fixture, index, constraintUse, constraint);
  for (const use of genericUses) await expectGoto(fixture, index, use, generic);
  await expectGoto(fixture, index, here(14, "Widget", 2), genericDecoy);
  await expectGoto(fixture, index, here(14, "Widget", 3), genericDecoy);
  await expectGoto(fixture, index, here(16, "GenericBox"), here(15, "GenericBox"));
  await expectGoto(fixture, index, here(16, "Widget", 2), here(16, "Widget"));
  await expectGoto(fixture, index, here(3, "Widget", 3), here(3, "Widget"));
  for (const use of decoyUses) await expectGoto(fixture, index, use, decoy);
  await expectGoto(fixture, index, resultCall, method);
  await expectGoto(fixture, index, localCall, localMethod);
}

export async function expectGoResultTypeReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  await expectReferences(fixture, index, widget, [widget, ...widgetUses], "complete");
  await expectReferences(fixture, index, constraint, [constraint, constraintUse], "complete");
  await expectReferences(fixture, index, generic, [generic, ...genericUses], "complete");
  await expectReferences(
    fixture,
    index,
    genericDecoy,
    [genericDecoy, here(14, "Widget", 2), here(14, "Widget", 3)],
    "complete",
  );
  await expectReferences(fixture, index, here(16, "Widget"), [here(16, "Widget"), here(16, "Widget", 2)], "complete");
  await expectReferences(fixture, index, decoy, [decoy, ...decoyUses], "complete");
  await expectReferences(fixture, index, method, [method, resultCall], "complete");
  await expectReferences(fixture, index, localMethod, [localMethod, localCall], "complete");
}

export async function expectGoResultTypeRenameAndGraph(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const snapshot = await snapshotOf(fixture.root, index);
  const { renames } = await probeAnswers(fixture.root, snapshot, {
    uses: [],
    declarations: [widget],
    rename: true,
    newName: "RenamedWidget",
  });
  expect(renames).toEqual([
    {
      safe: true,
      sites: [widget, ...widgetUses]
        .map((site) => {
          const { line, column } = placeOf(fixture.sources, site);
          return `${site.file}:${line}:${column}`;
        })
        .sort(),
    },
  ]);

  const declarationId = (place: Place) => {
    const { line, column } = placeOf(fixture.sources, place);
    const mod = index.byFile.get(fileIdentityKey(fixture.files[place.file]!));
    const declaration = mod?.locals.find((local) => {
      const start = local.range.start;
      return start.line === line && start.column === column;
    });
    if (!declaration) throw new Error(`Missing declaration at ${place.file}:${line}:${column}`);
    return defNodeId(declaration);
  };
  const outgoing = (place: Place) => {
    const id = declarationId(place);
    return snapshot.symbolGraph.edges.filter((edge) => edge.from === id);
  };
  const targets = (place: Place, label: string) =>
    outgoing(place)
      .filter((edge) => edge.label === label)
      .map((edge) => edge.to);
  const widgetId = declarationId(widget);
  expect(targets(here(7, "Method"), "member_of")).toEqual([widgetId]);
  expect(targets(here(16, "ValueOf"), "member_of")).toEqual([declarationId(here(15, "GenericBox"))]);
  expect(targets(here(2, "Single"), "instantiates")).toEqual([widgetId]);
  expect(targets({ file: CONSUMER, line: 6, token: "FromCall" }, "calls").sort()).toEqual(
    [declarationId(here(2, "Single")), declarationId(method)].sort(),
  );
  expect(targets({ file: CONSUMER, line: 9, token: "FromLocal" }, "calls")).toEqual([declarationId(localMethod)]);
  const decoyId = declarationId(decoy);
  expect(
    outgoing({ file: CONSUMER, line: 5, token: "Other" })
      .map((edge) => `${edge.label}:${edge.to}`)
      .sort(),
  ).toEqual([`instantiates:${decoyId}`, `uses:${decoyId}`]);
}
