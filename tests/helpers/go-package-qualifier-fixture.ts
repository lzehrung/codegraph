import { expect } from "vitest";
import type { ProjectIndex } from "../../src/index.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import {
  expectGoto,
  expectReferences,
  placeOf,
  type Batch3Fixture,
  type Place,
  type Target,
} from "./csharp-java-batch3-fixture.js";
import { byEngine } from "./engine.js";
import { probeAnswers, snapshotOf } from "./warm-builds.js";

const FILE = "app/app.go";

export const GO_PACKAGE_QUALIFIER_SOURCES = {
  "go.mod": "module example.com/qualifier\n\ngo 1.22\n",
  [FILE]: [
    "package app",
    'import "bytes"',
    'import "go/token"',
    'import ref "reflect"',
    'import api "example.com/qualifier/api"',
    "type Local struct{ ref int }",
    "func (Local) token() {}",
    "func (Local) Run() int { return 2 }",
    "func Buffer() int { return 1 }",
    "func Kind() int { return 1 }",
    "func NoPos() int { return 1 }",
    "func ExternalType() bytes.Buffer { return bytes.Buffer{} }",
    "func ExternalToken() token.Pos { return token.NoPos }",
    "func ExternalAlias() ref.Kind { return ref.Int }",
    "func Imported() api.Buffer { return api.Buffer{} }",
    "func Shadow(token Local) int { return token.Run() }",
    "func LocalCalls() int { return Buffer() + Kind() + NoPos() }",
    "func Build() int { return 1 }",
    "var Value = 1",
    "func UseImportedCall() int { return api.Build() }",
    "func UseImportedValue() func() int { return api.Build }",
    "func ReadImportedVar() int { return api.Value }",
    "func UseLocalValues() int { return Build() + Value }",
    "",
  ].join("\n"),
  "api/api.go": "package api\ntype Buffer struct{}\nfunc Build() int { return 2 }\nvar Value = 2\n",
  "decoy/decoy.go": "package decoy\ntype Buffer struct{}\n",
  "fields/fields.go": [
    "package fields",
    'import "go/ast"',
    "type First struct{ Object *ast.Object }",
    "type Second struct{ Object *ast.Object }",
    "func (value First) Own() *ast.Object { return value.Object }",
    "",
  ].join("\n"),
};

const here = (line: number, token: string, nth?: number) => ({
  file: FILE,
  line,
  token,
  ...(nth ? { nth } : {}),
});
const external = [here(12, "Buffer"), here(12, "Buffer", 2), here(13, "NoPos"), here(14, "Kind")];
/** The names of packages outside the project, each with the import that binds it. */
const packages: readonly [Place, Place][] = [
  [here(13, "token"), here(3, '"go/token"')],
  [here(13, "token", 2), here(3, '"go/token"')],
  [here(14, "ref"), here(4, "ref")],
  [here(14, "ref", 2), here(4, "ref")],
];
const imported = { file: "api/api.go", line: 2, token: "Buffer" };
const importedFunction = { file: imported.file, line: 3, token: "Build" };
const importedVariable = { file: imported.file, line: 4, token: "Value" };
const decoy = { file: "decoy/decoy.go", line: 2, token: "Buffer" };
const localReferences = [
  [here(7, "token")],
  [here(9, "Buffer"), here(17, "Buffer")],
  [here(10, "Kind"), here(17, "Kind")],
  [here(11, "NoPos"), here(17, "NoPos")],
  [here(18, "Build"), here(23, "Build")],
  [here(19, "Value"), here(23, "Value")],
];
const localDoubts = [here(13, "token", 2), here(12, "Buffer"), here(14, "Kind"), here(13, "NoPos")];

export async function expectGoPackageQualifierGoto(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const site of external) await expectGoto(fixture, index, site, "not_found");
  for (const [site, binding] of packages) {
    await expectGoto(fixture, index, site, byEngine<Target>("a Go package name", "not_found", binding));
  }
  await expectGoto(fixture, index, here(15, "Buffer"), imported);
  await expectGoto(fixture, index, here(15, "Buffer", 2), imported);
  await expectGoto(fixture, index, here(16, "token", 2), here(16, "token"));
  await expectGoto(fixture, index, here(16, "Run"), here(8, "Run"));
  await expectGoto(fixture, index, here(17, "Buffer"), here(9, "Buffer"));
  await expectGoto(fixture, index, here(20, "Build"), importedFunction);
  await expectGoto(fixture, index, here(21, "Build"), importedFunction);
  await expectGoto(fixture, index, here(22, "Value"), importedVariable);
  await expectGoto(fixture, index, here(23, "Build"), here(18, "Build"));
  await expectGoto(fixture, index, here(23, "Value"), here(19, "Value"));
}

export async function expectGoPackageQualifierReferences(fixture: Batch3Fixture, index: ProjectIndex): Promise<void> {
  for (const [i, sites] of localReferences.entries()) {
    await expectReferences(
      fixture,
      index,
      sites[0]!,
      sites,
      byEngine<Place | "complete">(
        "a Go selector through an external package",
        localDoubts[i] ?? "complete",
        "complete",
      ),
    );
  }
  await expectReferences(
    fixture,
    index,
    imported,
    [imported, here(15, "Buffer"), here(15, "Buffer", 2)],
    byEngine<Place | "complete">("a Go selector through an external package", here(12, "Buffer"), "complete"),
  );
  await expectReferences(
    fixture,
    index,
    importedFunction,
    [importedFunction, here(20, "Build"), here(21, "Build")],
    "complete",
  );
  await expectReferences(fixture, index, importedVariable, [importedVariable, here(22, "Value")], "complete");
  await expectReferences(
    fixture,
    index,
    decoy,
    [decoy],
    byEngine<Place | "complete">("a Go selector through an external package", here(12, "Buffer"), "complete"),
  );
  const field = { file: "fields/fields.go", line: 3, token: "Object" };
  const access = { file: field.file, line: 5, token: "Object", nth: 2 };
  await expectReferences(
    fixture,
    index,
    field,
    [field, access],
    byEngine<Place | "complete">("a Go selector through an external package", { ...field, nth: 2 }, "complete"),
  );
}

export async function expectGoPackageQualifierRenameAndGraph(
  fixture: Batch3Fixture,
  index: ProjectIndex,
): Promise<void> {
  const snapshot = await snapshotOf(fixture.root, index);
  const { renames } = await probeAnswers(fixture.root, snapshot, {
    uses: [],
    declarations: localReferences.map(([declaration]) => declaration!),
    rename: true,
    newName: "renamedSymbol",
    detail: true,
  });
  expect(renames).toEqual(
    localReferences.map((sites, i) => {
      const doubt = byEngine("a Go selector through an external package", localDoubts[i], undefined);
      return {
        safe: !doubt,
        warnings: doubt
          ? [`unaccounted_occurrence:${FILE}:${doubt.line}:${placeOf(fixture.sources, doubt).column}`]
          : [],
        sites: sites
          .map((site) => {
            const { line, column } = placeOf(fixture.sources, site);
            return `${site.file}:${line}:${column}`;
          })
          .sort(),
      };
    }),
  );

  const graph = snapshot.symbolGraph;
  const targets = (caller: string) =>
    graph.edges.flatMap((edge) => {
      const from = graph.nodes.get(edge.from);
      if (from?.name !== caller) return [];
      const target = graph.nodes.get(edge.to);
      return [{ label: edge.label, name: target?.name, file: target?.file && fileIdentityKey(target.file) }];
    });
  expect(targets("ExternalType")).toEqual([]);
  expect(targets("ExternalToken")).toEqual([]);
  expect(targets("ExternalAlias")).toEqual([]);
  expect(targets("Imported").filter((edge) => edge.label === "instantiates")).toEqual([
    { label: "instantiates", name: "Buffer", file: fileIdentityKey(fixture.files[imported.file]!) },
  ]);
  expect(targets("Shadow").filter((edge) => edge.label === "calls")).toEqual([
    { label: "calls", name: "Run", file: fileIdentityKey(fixture.files[FILE]!) },
  ]);
  expect(targets("UseImportedCall").filter((edge) => edge.label === "calls")).toEqual([
    { label: "calls", name: "Build", file: fileIdentityKey(fixture.files[imported.file]!) },
  ]);
}
