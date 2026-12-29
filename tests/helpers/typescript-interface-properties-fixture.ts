import type { Place } from "./csharp-java-batch3-fixture.js";
import type { MatrixCell } from "../call-form-matrix/types.js";

export const INTERFACE_PROPERTY_SOURCES = {
  "types.ts": [
    "export interface OrderLine {",
    "  readonly sku?: string;",
    "  display: string;",
    "  itemCount: number;",
    "  method(): number;",
    "  nested: { hidden: boolean };",
    "}",
    "export interface OrderLine { merged: number }",
    "export interface Child extends OrderLine {}",
    "export interface Other { sku?: string }",
    "export type LineAlias = { written: number };",
    "export type Union = OrderLine | Other;",
    "export type Intersection = OrderLine & Other;",
    "export type Mapped = { [K in keyof OrderLine]: OrderLine[K] };",
    'export type Indexed = OrderLine["nested"];',
    "export const sku = 'imported';",
  ].join("\n"),
  "derived.ts": 'import type { OrderLine } from "./types";\nexport interface ImportedChild extends OrderLine {}\n',
  "barrel.ts": 'export type { Child as RelabeledLine } from "./types";',
  "uses.tsx": [
    'import { sku, type OrderLine, type Child, type Other, type LineAlias, type Union, type Intersection, type Mapped, type Indexed } from "./types";',
    "export function render(line: OrderLine, child: Child, other: Other, alias: LineAlias) {",
    "  return <span>{[line.sku, child.sku, other.sku, line.merged, line.display, line.itemCount, alias.written]}</span>;",
    "}",
    "export function keys(line: OrderLine) {",
    "  const { sku: itemSku } = line;",
    "  const object = { sku: 1 };",
    "  return [object, itemSku, sku];",
    "}",
    "export function shadow(sku: string) { return sku; }",
    "export function generic<OrderLine>(value: OrderLine) { return value.sku; }",
    "export function union(value: Union) { return value.sku; }",
    "export function intersection(value: Intersection) { return value.sku; }",
    "export function mapped(value: Mapped) { return value.sku; }",
    "export function indexed(value: Indexed) { return value.hidden; }",
    "export class Concrete implements OrderLine {",
    "  sku = 'concrete';",
    '  display = "shown";',
    "  itemCount = 1;",
    "  method() { return 1; }",
    "  merged = 2;",
    "  nested = { hidden: false };",
    "  own() { return this.sku; }",
    "}",
    "export function call(line: Concrete) { return line.method(); }",
    "export function missing() { return merged; }",
    "export function nonLiteral(line: OrderLine, key: string) { return line[key]; }",
    'import type { ImportedChild } from "./derived";',
    "export function crossFile(child: ImportedChild) { return child.sku; }",
    "export function either(value: OrderLine | Other) { return value.sku; }",
    "export function both(value: OrderLine & Other) { return value.sku; }",
    "namespace Decoy { export interface OrderLine { ghost: number; } }",
    "export function noGhost(line: OrderLine) { return line.ghost; }",
    "class Fields { line!: OrderLine; read() { return this.line.sku; } }",
    "class ConstructorField { constructor(private line: OrderLine) {} read() { return this.line.sku; } }",
    "export function local(input: OrderLine) { const line: OrderLine = input; return line.sku; }",
    "export function optional(line?: OrderLine) { return line?.sku; }",
    'import type { RelabeledLine } from "./barrel";',
    "export function forwarded(line: RelabeledLine) { return line.sku; }",
    "export function partial(line: Partial<OrderLine>) { return line.sku; }",
    'export function picked(line: Pick<OrderLine, "sku">) { return line.sku; }',
  ].join("\n"),
};

export const SKU = { file: "types.ts", line: 2, token: "sku" } satisfies Place;
export const SKU_USES = [
  { file: "uses.tsx", line: 3, token: "sku" },
  { file: "uses.tsx", line: 3, token: "sku", nth: 2 },
  { file: "uses.tsx", line: 29, token: "sku" },
  { file: "uses.tsx", line: 34, token: "sku" },
  { file: "uses.tsx", line: 35, token: "sku" },
  { file: "uses.tsx", line: 36, token: "sku" },
  { file: "uses.tsx", line: 37, token: "sku" },
  { file: "uses.tsx", line: 39, token: "sku" },
] satisfies Place[];
export const OTHER_SKU = { file: "types.ts", line: 10, token: "sku" } satisfies Place;
export const OTHER_SKU_USE = { file: "uses.tsx", line: 3, token: "sku", nth: 3 } satisfies Place;
export const COUNT = { file: "types.ts", line: 4, token: "itemCount" } satisfies Place;
export const COUNT_USE = { file: "uses.tsx", line: 3, token: "itemCount" } satisfies Place;

export function interfacePropertyCell(language: "ts" | "tsx"): MatrixCell {
  const types = `line.${language}`;
  const use = `read.${language}`;
  const read = language === "ts" ? "line.sku" : "<span>{line.sku}</span>";
  return {
    id: `${language}/interface-property-read`,
    language,
    callForm: "typed-local-receiver",
    files: {
      [types]: "export interface Line { readonly sku?: string; }\ninterface Decoy { sku?: number; }\n",
      [use]: `import type { Line } from "./line";\nexport function read(line: Line) { return ${read}; }\n`,
    },
    use: { file: use, line: 2, token: "sku" },
    expected: { file: types, line: 1, token: "sku" },
    decoy: { file: types, line: 2, token: "sku" },
    decoyKind: "type",
    partialCoverageReason: "strategy_unavailable",
    extraEdges: [{ label: "calls", fromFile: use, fromName: "read", absent: true }],
  };
}

export function redeclaredPropertyCell(language: "ts" | "tsx"): MatrixCell {
  const base = `base.${language}`;
  const derived = `child.${language}`;
  const use = `invoke.${language}`;
  const call = language === "ts" ? "child.run()" : "<span>{child.run()}</span>";
  return {
    id: `${language}/redeclared-interface-property-call`,
    language,
    callForm: "typed-local-receiver",
    files: {
      [base]: "export interface Base { run(): void; }\n",
      [derived]:
        'import type { Base } from "./base";\nexport interface Child extends Base { run: () => void; }\ninterface Decoy { run: () => void; }\n',
      [use]: `import type { Child } from "./child";\nexport function invoke(child: Child) { return ${call}; }\n`,
    },
    use: { file: use, line: 2, token: "run" },
    expected: { file: derived, line: 2, token: "run" },
    decoy: { file: derived, line: 3, token: "run" },
    decoyKind: "type",
    partialCoverageReason: "strategy_unavailable",
    extraEdges: [
      {
        label: "calls",
        fromFile: use,
        fromName: "invoke",
        // The core fixture runs on the TypeScript engine; the edit tests use the selected engine.
        get absent() {
          return process.env.CODEGRAPH_ENGINE === "typescript";
        },
      },
      { label: "calls", fromFile: use, fromName: "invoke", toFile: base, toName: "run", absent: true },
    ],
  };
}

export function exportAssignmentReceiverFixture(extension: "ts" | "tsx", owner: "class" | "interface") {
  const lib = `lib.${extension}`;
  const main = `main.${extension}`;
  const isClass = owner === "class";
  const sources = {
    [lib]: [
      `${owner} Service {`,
      isClass ? "  run() { return 1; }" : "  run(): number;",
      isClass ? "  code = 1;" : "  code: number;",
      "}",
      "export = Service;",
    ].join("\n"),
    [main]: [
      'import Alias = require("./lib");',
      "export function parameter(x: Alias) { return x.run() + x.code; }",
      "export function local(p: Alias) { const x: Alias = p; return x.run() + x.code; }",
      "export class Holder { field!: Alias; read() { return this.field.run() + this.field.code; } }",
      "interface Derived extends Alias {}",
      "export function derived(x: Derived) { return x.run() + x.code; }",
      "namespace Decoy { export class Alias { run() { return 2; } code = 2; } }",
      "export function selected(x: Alias) { return x.code; }",
    ].join("\n"),
  };
  const property = { file: lib, line: 3, token: "code" } satisfies Place;
  const method = { file: lib, line: 2, token: "run" } satisfies Place;
  const readLines = [2, 3, 4, 6];
  const uses = [...readLines, 8].map((line) => ({ file: main, line, token: "code" }));
  const methodUses = readLines.map((line) => ({ file: main, line, token: "run" }));
  return { sources, property, method, uses, methodUses, main };
}

export function exportAssignmentReceiverCell(language: "ts" | "tsx"): MatrixCell {
  const { sources, property, main } = exportAssignmentReceiverFixture(language, "class");
  return {
    id: `${language}/import-equals-typed-receiver`,
    language,
    callForm: "typed-local-receiver",
    files: sources,
    use: { file: main, line: 8, token: "code" },
    expected: property,
    decoy: { file: main, line: 7, token: "code" },
    decoyKind: "type",
    extraEdges: [{ label: "calls", fromFile: main, fromName: "selected", absent: true }],
  };
}
