import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { findReferences, symbolId, type ProjectIndex } from "../../src/index.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { expectGoto, placeOf, type Batch3Fixture, type Place, type Sources } from "./csharp-java-batch3-fixture.js";
import { RUST_ENGINE } from "./engine.js";

const sources = {
  java: {
    "Contract.java": [
      "package fixture;",
      "interface Contract { void anonymous(); }",
      "interface Implemented { void direct(); }",
      "interface Inherited { void inherited(); }",
    ].join("\n"),
    "Base.java": `package fixture;
class Base {
  public void same() {}
  public void inherited() {}
  public void unique() {}
}
`,
    "Implementation.java":
      "package fixture;\nclass Implementation implements Implemented { public void direct() {} }\n",
    "Child.java":
      "package fixture;\nclass Child extends Base implements Inherited { @Override public void same() {} }\n",
    "Use.java": "package fixture;\nclass Use { Contract x = new Contract() { public void anonymous() {} }; }\n",
    "Decoy.java": "package fixture;\nclass Decoy { void same() {} }\n",
    "Caller.java":
      "package fixture;\nclass Caller { void call(Base base, Decoy decoy) { base.unique(); decoy.same(); } }\n",
    "unrelated/Base.java": "package unrelated;\npublic class Base { public void same() {} }\n",
    "unrelated/Caller.java": "package unrelated;\nclass Caller { void call(Base base) { base.same(); } }\n",
    "bound/Anchor.java": "package bound;\npublic class Anchor { public void linked() {} }\n",
    "decoy/Anchor.java": "package decoy;\npublic class Anchor { public void linked() {} }\n",
    "Named.java":
      "package fixture;\nimport bound.Anchor;\nclass Named extends Anchor { @Override public void linked() {} }\n",
    "Qualified.java":
      "package fixture;\nimport decoy.Anchor;\nclass Qualified extends bound.Anchor { @Override public void linked() {} }\n",
  },
  kt: {
    "Contract.kt": [
      "package fixture",
      "interface Contract { fun anonymous() }",
      "interface Implemented { fun direct() }",
      "interface Inherited { fun inherited() }",
    ].join("\n"),
    "Base.kt": `package fixture
open class Base {
  open fun same() {}
  fun inherited() {}
  fun unique() {}
}
`,
    "Implementation.kt": "package fixture\nclass Implementation : Implemented { override fun direct() {} }\n",
    "Child.kt": "package fixture\nclass Child : Base(), Inherited { override fun same() {} }\n",
    "Use.kt": "package fixture\nfun consumeAnon() = object : Contract { override fun anonymous() {} }\n",
    "Decoy.kt": "package fixture\nclass Decoy {\n  fun same() {}\n  fun create() {}\n}\n",
    "Caller.kt": "package fixture\nfun call(base: Base, decoy: Decoy) { base.unique(); decoy.same() }\n",
    "unrelated/Base.kt": "package unrelated\nopen class Base { open fun same() {} }\n",
    "unrelated/Caller.kt": "package unrelated\nfun call(base: Base) { base.same() }\n",
    "bound/Anchor.kt": "package bound\nopen class Anchor { open fun linked() {} }\n",
    "decoy/Anchor.kt": "package decoy\nopen class Anchor { open fun linked() {} }\n",
    "Named.kt": "package fixture\nimport bound.Anchor\nclass Named : Anchor() { override fun linked() {} }\n",
    "Qualified.kt":
      "package fixture\nimport decoy.Anchor\nclass Qualified : bound.Anchor() { override fun linked() {} }\n",
    "Factory.kt": [
      "package fixture",
      "interface Factory<T> { fun create(): T }",
      "interface NamedFactory<T> { fun createNamed(): T }",
      "interface InheritedFactory { fun fromBase() }",
      "open class Supplier { fun fromBase() {} }",
    ].join("\n"),
    "Product.kt": [
      "package fixture",
      "class Product { companion object : Factory<Product> { override fun create() = Product() } }",
    ].join("\n"),
    "NamedProduct.kt": [
      "package fixture",
      "class NamedProduct {",
      "  companion object Maker : NamedFactory<NamedProduct> { override fun createNamed() = NamedProduct() }",
      "}",
    ].join("\n"),
    "FromSupplier.kt": "package fixture\nclass FromSupplier { companion object : Supplier(), InheritedFactory {} }\n",
  },
  ts: {
    "Contract.ts": [
      "export interface Contract { anonymous(): void }",
      "export interface Implemented { direct(): void }",
      "export interface Inherited { inherited(): void }",
    ].join("\n"),
    "Base.ts": `export class Base {
  same() {}
  inherited() {}
  unique() {}
}
`,
    "Implementation.ts":
      'import type { Implemented } from "./Contract";\nexport class Implementation implements Implemented { direct() {} }\n',
    "Child.ts": [
      'import { Base } from "./Base";',
      'import type { Inherited } from "./Contract";',
      "export class Child extends Base implements Inherited { override same() {} }",
    ].join("\n"),
    "Use.tsx": 'import type { Contract } from "./Contract";\nexport const x: Contract = { anonymous() {} };\n',
    "Decoy.ts": "export class Decoy { same() {} }\n",
    "Caller.ts": [
      'import { Base } from "./Base";',
      'import { Decoy } from "./Decoy";',
      "export function call(base: Base, decoy: Decoy) { base.unique(); decoy.same(); }",
    ].join("\n"),
    "a.ts": [
      "export class LocalBase { localMethod() {} }",
      "export class LocalChild extends LocalBase { override localMethod() {} }",
    ].join("\n"),
    "b.ts": [
      "export class LocalBase { localMethod() {} }",
      "export function localCall(base: LocalBase) { base.localMethod(); }",
    ].join("\n"),
    "bound/Anchor.ts": "export class Anchor { linked() {} viaAlias() {} viaBarrel() {} viaExpression() {} }\n",
    "decoy/Anchor.ts": "export class Anchor { linked() {} }\n",
    "Named.ts":
      'import { Anchor } from "./bound/Anchor";\nexport class Named extends Anchor { override linked() {} }\n',
    "Qualified.ts": [
      'import { Anchor } from "./decoy/Anchor";',
      'import * as bound from "./bound/Anchor";',
      "export class Qualified extends bound.Anchor { override linked() {} }",
    ].join("\n"),
    "Aliased.ts": [
      'import { Anchor as Parent } from "./bound/Anchor";',
      "export class Aliased extends Parent { override viaAlias() {} }",
    ].join("\n"),
    "barrel.ts": 'export { Anchor as BarrelAnchor } from "./bound/Anchor";\n',
    "FromBarrel.ts": [
      'import { BarrelAnchor } from "./barrel";',
      "export class FromBarrel extends BarrelAnchor { override viaBarrel() {} }",
    ].join("\n"),
    "ClassValue.ts":
      'import { Anchor } from "./bound/Anchor";\nexport const ClassValue = class extends Anchor { viaExpression() {} };',
    "DefaultClass.ts": "export default class DefaultClass { viaDefaultClass() {} }\n",
    "decoy/DefaultClass.ts": "export default class DefaultClass { viaDefaultClass() {} }\n",
    "DefaultInterface.ts": "export default /* contract */ interface Api { viaDefaultInterface(): void }\n",
    "decoy/DefaultInterface.ts": "export interface Api { viaDefaultInterface(): void }\n",
    "DefaultAlias.ts": "interface ApiAlias { viaDefaultAlias(): void }\nexport type { ApiAlias as default };\n",
    "DefaultUser.ts": [
      'import Parent from "./DefaultClass";',
      'import type Interface from "./DefaultInterface";',
      'import type Alias from "./DefaultAlias";',
      "export class DefaultUser extends Parent implements Interface, Alias {",
      "  override viaDefaultClass() {}",
      "  viaDefaultInterface() {}",
      "  viaDefaultAlias() {}",
      "}",
    ].join("\n"),
    "MissingDefault.ts":
      'import Missing from "./absent";\nexport class MissingDefault extends Missing { unknown() {} }',
    "MixedBase.js": "export class MixedBase { acrossLanguages() {} }\n",
    "MixedChild.ts": [
      'import { MixedBase } from "./MixedBase.js";',
      "export class MixedChild extends MixedBase { acrossLanguages() {} }",
    ].join("\n"),
    "DefaultMarker.ts": "export default interface DefaultMarker {}\n",
    "decoy/DefaultMarker.ts": "export interface DefaultMarker { notInMarker(): void }\n",
    "MarkerUser.ts": [
      'import type Marker from "./DefaultMarker";',
      "export class MarkerUser implements Marker { notInMarker() {} }",
    ].join("\n"),
  },
} satisfies Record<string, Sources>;

export const INHERITED_METHOD_SOURCES = {
  ...sources,
  tsx: Object.fromEntries(
    Object.entries(sources.ts).map(([file, source]) => [file.endsWith(".ts") ? `${file}x` : file, source]),
  ),
};

export type InheritedMethodLanguage = keyof typeof INHERITED_METHOD_SOURCES;
export const INHERITED_METHOD_LANGUAGES = ["java", "kt", "ts", "tsx"] as const;

function methodSites(language: InheritedMethodLanguage): {
  unsafe: Place[];
  unchanged: [Place, Place?][];
  linked: [Place, Place][];
} {
  const base = `Base.${language}`;
  const contract = `Contract.${language}`;
  const caller = `Caller.${language}`;
  const typescript = language === "ts" || language === "tsx";
  return {
    unsafe: [
      { file: contract, token: "anonymous" },
      { file: typescript ? "Use.tsx" : `Use.${language}`, token: "anonymous" },
      { file: base, token: "same" },
      { file: `Child.${language}`, token: "same" },
      { file: `Implementation.${language}`, token: "direct" },
      { file: contract, token: "inherited" },
      { file: base, token: "inherited" },
      { file: `bound/Anchor.${language}`, token: "linked" },
      { file: `Named.${language}`, token: "linked" },
      { file: `Qualified.${language}`, token: "linked" },
      ...(typescript
        ? [
            { file: `a.${language}`, token: "localMethod", line: 1 },
            { file: `a.${language}`, token: "localMethod", line: 2 },
            { file: `bound/Anchor.${language}`, token: "viaAlias" },
            { file: `Aliased.${language}`, token: "viaAlias" },
            { file: `bound/Anchor.${language}`, token: "viaBarrel" },
            { file: `FromBarrel.${language}`, token: "viaBarrel" },
            { file: `bound/Anchor.${language}`, token: "viaExpression" },
            { file: `ClassValue.${language}`, token: "viaExpression" },
            { file: `DefaultClass.${language}`, token: "viaDefaultClass" },
            { file: `DefaultUser.${language}`, token: "viaDefaultClass" },
            { file: `DefaultInterface.${language}`, token: "viaDefaultInterface" },
            { file: `DefaultUser.${language}`, token: "viaDefaultInterface" },
            { file: `DefaultUser.${language}`, token: "viaDefaultAlias" },
            { file: `MissingDefault.${language}`, token: "unknown" },
          ]
        : []),
      ...(language === "kt"
        ? [
            { file: "Factory.kt", token: "create" },
            { file: "Product.kt", token: "create" },
            { file: "Factory.kt", token: "createNamed" },
            { file: "NamedProduct.kt", token: "createNamed" },
            { file: "Factory.kt", token: "fromBase", line: 4 },
            { file: "Factory.kt", token: "fromBase", line: 5 },
          ]
        : []),
    ],
    // The default alias is in the graph, so previewRename already edits both declarations.
    linked: typescript
      ? [
          [
            { file: `DefaultAlias.${language}`, token: "viaDefaultAlias" },
            { file: `DefaultUser.${language}`, token: "viaDefaultAlias" },
          ],
        ]
      : [],
    unchanged: [
      [
        { file: `Decoy.${language}`, token: "same" },
        { file: caller, token: "same" },
      ],
      [
        { file: base, token: "unique" },
        { file: caller, token: "unique" },
      ],
      [{ file: `decoy/Anchor.${language}`, token: "linked" }],
      ...(language === "kt" ? ([[{ file: "Decoy.kt", token: "create" }]] satisfies [Place][]) : []),
      ...(typescript
        ? ([
            [
              { file: `b.${language}`, token: "localMethod", line: 1 },
              { file: `b.${language}`, token: "localMethod", line: 2 },
            ],
            [{ file: `decoy/DefaultClass.${language}`, token: "viaDefaultClass" }],
            [{ file: `decoy/DefaultInterface.${language}`, token: "viaDefaultInterface" }],
            [{ file: "MixedBase.js", token: "acrossLanguages" }],
            [{ file: `MixedChild.${language}`, token: "acrossLanguages" }],
            [{ file: `MarkerUser.${language}`, token: "notInMarker" }],
            [{ file: `decoy/DefaultMarker.${language}`, token: "notInMarker" }],
          ] satisfies [Place, Place?][])
        : ([
            [
              { file: `unrelated/Base.${language}`, token: "same" },
              { file: `unrelated/Caller.${language}`, token: "same" },
            ],
          ] satisfies [Place, Place][])),
    ],
  };
}

export async function expectInheritedMethodGoto(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  language: InheritedMethodLanguage,
): Promise<void> {
  for (const [target, use] of methodSites(language).unchanged) {
    if (use) await expectGoto(fixture, index, use, target);
  }
}

/** The methods that the declarations tie together, and whether nothing else keeps their name. */
const TIED_METHODS: [files: string[], token: string, safe: boolean][] = [
  [["Contract", "Use"], "anonymous", true],
  [["Contract", "Implementation"], "direct", true],
  [["Contract", "Base"], "inherited", true],
  [["bound/Anchor", "Aliased"], "viaAlias", true],
  [["bound/Anchor", "FromBarrel"], "viaBarrel", true],
  [["bound/Anchor", "ClassValue"], "viaExpression", true],
  [["DefaultClass", "DefaultUser"], "viaDefaultClass", true],
  [["DefaultAlias", "DefaultUser"], "viaDefaultAlias", true],
  [["MixedBase", "MixedChild"], "acrossLanguages", true],
  [["Base", "Caller"], "unique", true],
  [["decoy/DefaultClass"], "viaDefaultClass", true],
  // Another type has the same members, so its values can stand for theirs.
  [["Base", "Child"], "same", false],
  [["bound/Anchor", "Named", "Qualified"], "linked", false],
  [["DefaultInterface", "DefaultUser"], "viaDefaultInterface", false],
  // The base is not there.
  [["MissingDefault"], "unknown", false],
];

/** The Rust engine lists every use, and a rename reaches all methods that the declarations tie together. */
async function expectTiedMethodSafety(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  language: "ts" | "tsx",
  snapshot: AgentProjectSnapshot | undefined,
): Promise<void> {
  const fileOf = (name: string) =>
    [`${name}.${language}`, `${name}.tsx`, `${name}.js`].find((file) => file in fixture.sources)!;
  for (const [names, token, safe] of TIED_METHODS) {
    const family = names.map((name) => {
      const place = { file: fileOf(name), token };
      return { ...place, ...placeOf(fixture.sources, place) };
    });
    const [target] = family;
    const label = `${target!.file}::${token}`;
    const result = await findReferences(index, { ...target!, file: fixture.files[target!.file]! });
    expect(result.status, label).toBe("ok");
    if (result.status !== "ok") continue;
    expect(result.referenceCoverage, label).toEqual({ scope: "indexed_candidates", state: "complete" });
    if (!snapshot) continue;
    const handle = symbolId(result.definition);
    const rename = await previewRenameInSnapshot(snapshot, { root: fixture.root, handle, newName: "renamedMethod" });
    expect(rename.safe, label).toBe(safe);
    const edits = rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`);
    expect(edits.sort(), label).toEqual(family.map(({ file, line, column }) => `${file}:${line}:${column}`).sort());
  }
}

export async function expectInheritedMethodSafety(
  fixture: Batch3Fixture,
  index: ProjectIndex,
  language: InheritedMethodLanguage,
  snapshot?: AgentProjectSnapshot,
): Promise<void> {
  if ((language === "ts" || language === "tsx") && RUST_ENGINE) {
    return expectTiedMethodSafety(fixture, index, language, snapshot);
  }
  const { unsafe, unchanged, linked } = methodSites(language);
  const cases = [
    ...unsafe.map((site) => [site, undefined, false, undefined] as const),
    ...unchanged.map(([site, use]) => [site, use, true, undefined] as const),
    ...linked.map(([site, implementation]) => [site, undefined, false, implementation] as const),
  ];
  for (const [target, use, complete, implementation] of cases) {
    const at = placeOf(fixture.sources, target);
    const file = fixture.files[target.file]!;
    const result = await findReferences(index, { file, ...at });
    const label = `${target.file}::${target.token}`;
    expect(result.status, label).toBe("ok");
    if (result.status !== "ok") continue;
    const references = result.references.map((ref) => [
      fileIdentityKey(ref.file),
      ref.range.start.line,
      ref.range.start.column,
    ]);
    const definition = [fileIdentityKey(file), at.line, at.column];
    if (complete) {
      expect(result.referenceCoverage, label).toEqual({ scope: "indexed_candidates", state: "complete" });
      const wanted = [definition];
      if (use) {
        const position = placeOf(fixture.sources, use);
        wanted.push([fileIdentityKey(fixture.files[use.file]!), position.line, position.column]);
        wanted.sort((left, right) => String(left[0]).localeCompare(String(right[0])));
      }
      expect(references, label).toEqual(wanted);
    } else {
      expect(result.referenceCoverage.state, label).toBe("partial");
      expect(result.referenceCoverage.reasons, label).toContain("strategy_unavailable");
      expect(references, label).toEqual([definition]);
    }
    if (!snapshot) continue;
    const rename = await previewRenameInSnapshot(snapshot, {
      root: fixture.root,
      handle: symbolId(result.definition),
      newName: "renamedMethod",
    });
    const safe = complete || !!implementation;
    expect(rename.safe, label).toBe(safe);
    if (safe) {
      const edits = rename.edits.map(({ file, kind, range, oldText, newText }) => ({
        file,
        kind,
        line: range.start.line,
        column: range.start.column,
        endColumn: range.end.column,
        oldText,
        newText,
      }));
      const sites = [{ ...target, ...at, kind: "definition" }];
      if (use) sites.push({ ...use, ...placeOf(fixture.sources, use), kind: "reference" });
      if (implementation) {
        sites.push({ ...implementation, ...placeOf(fixture.sources, implementation), kind: "definition" });
      }
      const wanted = sites
        .sort((left, right) => left.file.localeCompare(right.file))
        .map(({ file, kind, line, column, token }) => ({
          file,
          kind,
          line,
          column,
          endColumn: column + token.length,
          oldText: token,
          newText: "renamedMethod",
        }));
      expect(edits, label).toEqual(wanted);
    } else {
      expect(rename.unsafeSites, label).toContainEqual(
        expect.objectContaining({
          provenance: expect.objectContaining({ reason: expect.stringContaining("strategy_unavailable") }),
        }),
      );
    }
  }
}
