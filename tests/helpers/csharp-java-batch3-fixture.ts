import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../../src/index.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { writeFixtureFiles } from "../languages/callable-consumer-fixtures.js";

export type Sources = Readonly<Record<string, string>>;
export type Place = { file: string; token: string; nth?: number; line?: number };

/** 1-based line and column of the `nth` whole-word `token` on `line` (or in the file when no line is given). */
export function placeOf(sources: Sources, place: Place): { line: number; column: number } {
  const lines = sources[place.file]!.split("\n");
  const wanted = new RegExp(`(?<![\\w@])@?${place.token.replace("@", "")}(?!\\w)`, "gu");
  let seen = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (place.line !== undefined && place.line !== index + 1) continue;
    for (const match of lines[index]!.matchAll(wanted)) {
      seen += 1;
      if (seen === (place.nth ?? 1)) return { line: index + 1, column: match.index + 1 };
    }
  }
  throw new Error(`${place.file}: no #${place.nth ?? 1} ${place.token} on line ${place.line ?? "any"}`);
}

export type Batch3Fixture = { root: string; files: Record<string, string>; sources: Sources };

export async function withBatch3Fixture<T>(
  prefix: string,
  sources: Sources,
  run: (fixture: Batch3Fixture) => Promise<T>,
): Promise<T> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    const files = await writeFixtureFiles(root, sources);
    return await run({ root, files, sources });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/** The same assertions through an in-memory build, a cold disk build, and a reopened disk cache. */
export async function eachIndexMode(
  fixture: Batch3Fixture,
  check: (index: ProjectIndex) => Promise<void>,
): Promise<void> {
  await check(await buildProjectIndex(fixture.root, { cache: "off" }));
  await check(await buildProjectIndex(fixture.root, { cache: "disk", threads: 1 }));
  await check(await buildProjectIndex(fixture.root, { cache: "disk", threads: 1 }));
}

export type Target = Place | "not_found";

export async function expectGoto(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  use: Place,
  target: Target,
): Promise<void> {
  const at = placeOf(fixture.sources, use);
  const label = `${use.file}:${at.line}:${use.token}#${use.nth ?? 1}`;
  const result = await goToDefinition(index, { file: fixture.files[use.file]!, line: at.line, column: at.column });
  if (target === "not_found") {
    expect(result.status, label).toBe("not_found");
    return;
  }
  expect(result.status, label).toBe("ok");
  if (result.status !== "ok") return;
  const expected = placeOf(fixture.sources, target);
  expect(fileIdentityKey(result.definition.file), label).toBe(fileIdentityKey(fixture.files[target.file]!));
  expect([result.definition.range.start.line, result.definition.range.start.column], label).toEqual([
    expected.line,
    expected.column,
  ]);
}

export async function expectReferences(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  declaration: Place,
  expected: readonly Place[],
  coverage: "complete" | "partial" | Place,
): Promise<void> {
  const at = placeOf(fixture.sources, declaration);
  const result = await findReferences(index, {
    file: fixture.files[declaration.file]!,
    line: at.line,
    column: at.column,
  });
  expect(result.status).toBe("ok");
  if (result.status !== "ok") return;
  const found = result.references
    .map(
      (reference) => `${fileIdentityKey(reference.file)}:${reference.range.start.line}:${reference.range.start.column}`,
    )
    .sort();
  const wanted = expected
    .map((place) => {
      const position = placeOf(fixture.sources, place);
      return `${fileIdentityKey(fixture.files[place.file]!)}:${position.line}:${position.column}`;
    })
    .sort();
  expect(found).toEqual(wanted);
  if (typeof coverage === "string") {
    expect(result.referenceCoverage.state).toBe(coverage);
    return;
  }
  const { state, reasons, unaccountedOccurrence } = result.referenceCoverage;
  expect(state).toBe("partial");
  expect(reasons).toEqual(["unaccounted_occurrence"]);
  const position = placeOf(fixture.sources, coverage);
  expect(
    unaccountedOccurrence && {
      file: fileIdentityKey(unaccountedOccurrence.file),
      line: unaccountedOccurrence.range.start.line,
      column: unaccountedOccurrence.range.start.column,
    },
  ).toEqual({ file: fileIdentityKey(fixture.files[coverage.file]!), ...position });
}

/** `T.Static()` with a field, property, local, or parameter typed `T`, a same-named decoy, and a value named like `T`. */
export const CSHARP_STATIC_RECEIVER_SOURCES: Sources = {
  "Lib.cs": [
    "namespace Lib;",
    "public class Widget { public static int Make() => 1; public int Inst() => 2; }",
    "public class Other { public int Make() => 3; }",
    "",
  ].join("\n"),
  "Decoy.cs": [
    "namespace Decoy;",
    "public class Widget { public static int Make() => -1; public int Inst() => -2; }",
    "",
  ].join("\n"),
  "UseField.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseField { public Widget w; public int F() => Widget.Make(); }",
    "",
  ].join("\n"),
  "UseProp.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseProp { public Widget W { get; set; } public int F() => Widget.Make(); }",
    "",
  ].join("\n"),
  "UseLocal.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseLocal { public int F() { Widget w = null; return Widget.Make(); } }",
    "",
  ].join("\n"),
  "UseParam.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseParam { public int F(Widget w) => Widget.Make(); }",
    "",
  ].join("\n"),
  "UseMulti.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseMulti { public Widget a, b; public int F() => Widget.Make(); }",
    "",
  ].join("\n"),
  "UseInit.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseInit { public Widget P { get; } = null; public int F() => Widget.Make(); }",
    "",
  ].join("\n"),
  "UseUsing.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseUsing { public int F() { using (Widget w = null) { return Widget.Make(); } } }",
    "",
  ].join("\n"),
  // A field, a local, and a parameter named like their own type: the instance call still reaches `Widget.Inst`.
  "UseColor.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseColor {",
    "  public Widget Widget;",
    "  public int F() => Widget.Inst();",
    "  public int G() { Widget Widget = null; return Widget.Inst(); }",
    "  public int H(Widget Widget) => Widget.Inst();",
    "}",
    "",
  ].join("\n"),
  "UseValue.cs": [
    "using Lib;",
    "namespace App;",
    "public class UseValue { Other Widget; public int F() => Widget.Make(); }",
    "",
  ].join("\n"),
};

export async function expectStaticReceiverEdges(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const graph = await buildSymbolGraphDetailed(index);
  const widgetMake: Place = { file: "Lib.cs", token: "Make", line: 2 };
  const target = await goToDefinition(index, {
    file: fixture.files["Lib.cs"]!,
    ...placeOf(fixture.sources, widgetMake),
  });
  if (target.status !== "ok") throw new Error("Widget.Make is not indexed");
  const widgetMakeId = defNodeId(target.definition);
  const callsFrom = (file: string): string[] =>
    graph.edges
      .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === fixture.files[file])
      .map((edge) => edge.to);
  for (const file of [
    "UseField.cs",
    "UseProp.cs",
    "UseLocal.cs",
    "UseParam.cs",
    "UseMulti.cs",
    "UseInit.cs",
    "UseUsing.cs",
  ]) {
    expect(callsFrom(file), file).toEqual([widgetMakeId]);
    await expectGoto(fixture, index, { file, token: "Make" }, widgetMake);
  }
  // A field, a local, and a parameter named like their own type still call the instance method of that type.
  const inst: Place = { file: "Lib.cs", token: "Inst", line: 2 };
  const instTarget = await goToDefinition(index, { file: fixture.files["Lib.cs"]!, ...placeOf(fixture.sources, inst) });
  if (instTarget.status !== "ok") throw new Error("Widget.Inst is not indexed");
  expect(callsFrom("UseColor.cs")).toEqual(Array(3).fill(defNodeId(instTarget.definition)));
  for (const line of [5, 6, 7]) await expectGoto(fixture, index, { file: "UseColor.cs", line, token: "Inst" }, inst);
  // A value named `Widget` is not the type: no edge reaches the static `Widget.Make`, and nothing reaches the decoy.
  expect(callsFrom("UseValue.cs")).not.toContain(widgetMakeId);
  for (const edge of graph.edges.filter((candidate) => candidate.label === "calls")) {
    expect(graph.nodes.get(edge.to)?.file).not.toBe(fixture.files["Decoy.cs"]);
  }
}

export const JAVA_RECORD_SOURCES: Sources = {
  "Rec.java": [
    "public record Rec(int value, String label) {",
    "  static int COUNT = 0;",
    "  Rec { value = value + 1; }",
    "  int twice() { return value * 2; }",
    "  String tag() { return label; }",
    "  class Inner { int peek() { return value; } }",
    "  int shadow(int value) { return value; }",
    "  record Nested(int value) { int own() { return value; } }",
    "}",
    "",
  ].join("\n"),
  "Other.java": "public class Other { int g() { return value; } }\n",
  // A component named like its own type is not bound: type positions and `Money.LIMIT` read the type.
  "Money.java": "package app;\npublic class Money { static int LIMIT = 1; }\n",
  "Order.java": [
    "package app;",
    "public record Order(Money Money, int qty) {",
    "  Money copy(Money other) { return other; }",
    "  int limit() { return Money.LIMIT; }",
    "}",
    "",
  ].join("\n"),
  "Pat.java": [
    "public record Pat(int value) {",
    "  int p(Object o) { if (o instanceof Integer value) { return value; } return 0; }",
    "  int q() { return value; }",
    "}",
    "",
  ].join("\n"),
};

export async function expectJavaRecordComponents(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  const goto = (file: string, line: number, token: string, nth: number, target: Target): Promise<void> =>
    expectGoto(fixture, index, { file, line, token, nth }, target);
  const declared = (file: string, line: number, token: string, nth = 1): Place => ({ file, line, token, nth });
  const value = declared("Rec.java", 1, "value");
  await goto("Rec.java", 3, "value", 1, value);
  await goto("Rec.java", 3, "value", 2, value);
  await goto("Rec.java", 4, "value", 1, value);
  await goto("Rec.java", 5, "label", 1, declared("Rec.java", 1, "label"));
  await goto("Rec.java", 6, "value", 1, value);
  // A method parameter and a nested record's own component are closer; another class never sees the component.
  await goto("Rec.java", 7, "value", 2, declared("Rec.java", 7, "value"));
  await goto("Rec.java", 8, "value", 2, declared("Rec.java", 8, "value"));
  await goto("Other.java", 1, "value", 1, "not_found");
  const money: Place = { file: "Money.java", token: "Money", line: 2 };
  await goto("Order.java", 3, "Money", 1, money);
  await goto("Order.java", 3, "Money", 2, money);
  await goto("Order.java", 4, "LIMIT", 1, { file: "Money.java", token: "LIMIT", line: 2 });
  // The if body reads the pattern variable, not the component.
  await goto("Pat.java", 2, "value", 2, declared("Pat.java", 2, "value"));
  await goto("Pat.java", 3, "value", 1, declared("Pat.java", 1, "value"));
  await expectReferences(
    fixture,
    index,
    value,
    [
      value,
      declared("Rec.java", 3, "value"),
      declared("Rec.java", 3, "value", 2),
      declared("Rec.java", 4, "value"),
      declared("Rec.java", 6, "value"),
    ],
    declared("Other.java", 1, "value"),
  );
}
