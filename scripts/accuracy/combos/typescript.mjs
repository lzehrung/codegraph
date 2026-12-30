// node scripts/accuracy/combos/typescript.mjs dist report.json
// Each value stands in every position. Check all the names and lists against the compiler, then run each safe edit.
import fs from "node:fs";
import path from "node:path";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { writeReport } from "../shared/files.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { scoreView } from "../shared/view-scorer.mjs";
import { collect } from "../typescript/collect.mjs";
import { createRenameCheck } from "../typescript/rename-check.mjs";
import { edited } from "./ask.mjs";
import { LANGUAGES } from "./combos.mjs";

// Setup and a statement that consumes one value. The other key and the other type have the same names but print 41.
const direct = (value) => (use) => `${use(value)};`;
const loop = (pattern, from) => (use) => `for (const ${pattern} of ${from}) ${use("item")};`;
const list = "const rows: Item[] = [one];";
const map = "const table = new Map<Other, Item>([[other, one]]);";
const record = "const table: Record<string, Item> = { a: one };";
const forms = {
  literal: ["", (use) => `[one].map(x => ${use("x")});`],
  map: [list, (use) => `rows.map((x) => ${use("x")});`],
  forEach: [list, (use) => `rows.forEach(function(x) { ${use("x")}; });`],
  find: [list, direct("rows.find(Boolean)!")],
  at: ["const rows: readonly Item[] = [one];", direct("rows.at(0)!")],
  array: ["const rows: Array<Item> = [one];", direct("rows[0]")],
  readonlyArray: ["const rows: ReadonlyArray<Item> = [one];", direct("rows.slice().at(0)!")],
  set: ["const rows = new Set<Item>([one]);", loop("item", "rows")],
  iterator: [list, loop("item", "rows.values()")],
  get: [map, direct("table.get(other)!")],
  weak: ["const table = new WeakMap<Other, Item>([[other, one]]);", direct("table.get(other)!")],
  entries: [map, loop("[, item]", "table")],
  keys: ["const table = new Map<Item, Other>([[one, other]]);", loop("item", "table.keys()")],
  values: [map, loop("item", "table.values()")],
  pair: [map, loop("[, item]", "table.entries()")],
  each: [map, (use) => `table.forEach((v, k) => { ${use("v")}; ${use("k")}; });`],
  record: [record, direct("table.a")],
  indexed: [record, direct('table["a"]')],
  objectValues: [record, loop("item", "Object.values(table)")],
  objectEntries: [record, loop("[, item]", "Object.entries(table)")],
  promise: ["const result: Promise<Item> = Promise.resolve(one);", (use) => `await result.then(x => ${use("x")});`],
  tuple: ["const pair: [Other, Item] = [other, one]; const [, value] = pair;", direct("value")],
  generic: ["function id<T>(x: T): T { return x; }", direct("id(one)")],
  first: ["function first<T>(xs: T[]): T { return xs[0]; }", direct("first([one])")],
  guard: [
    "const value: unknown = one;",
    (use) => `if (value instanceof Row) { const checked = value; ${use("checked")}; }`,
  ],
  partial: ["const part: Partial<{ value: Item }> = { value: one };", direct("part.value!")],
  required: ["const part: Required<{ value?: Item }> = { value: one };", direct("part.value")],
  readonly: ["const part: Readonly<{ value: Item }> = { value: one };", direct("part.value")],
  subclass: ["class Rows extends Array<Item> {} const rows = new Rows(one);", direct("rows.at(0)!")],
};
const places = {
  call: (v) => `print(${v}.hit())`,
  property: (v) => `print(${v}.price)`,
  write: (v) => `print(${v}.price += 1)`,
  callback: (v) => `pass(() => print(${v}.hit()))`,
  chain: (v) => `print(${v}.self().hit())`,
  optional: (v) => `print(${v}?.hit())`,
  overload: (v) => `print(${v}.cost(1))`,
};
const model = (name, amount) => `export class ${name} {
  price = ${amount}; hit(): number { return this.price; } self(): ${name} { return this; }
  cost(): number; cost(n: number): number; cost(n = 0): number { return this.price + n; }
}`;

function program(id, [setup, consume]) {
  const calls = Object.values(places).map(consume).join("\n");
  const declarations = (type, initial) =>
    `type Item = ${type}; const one: Item = ${initial}; const other = new Other();\n${setup}`;
  const body = (type, initial = "new Row()") => `${declarations(type, initial)}\n${calls}`;
  const supplies = {
    literal: [],
    promise: ["result"],
    tuple: ["value"],
    generic: ["id"],
    first: ["first"],
    guard: ["value"],
    partial: ["part"],
    required: ["part"],
    readonly: ["part"],
  };
  const values = supplies[id] ?? [setup.includes("const table") ? "table" : "rows"];
  const shared = ["one", "other", ...values].join(", ");
  const imports = 'import { Row, Other, print, pass, oneOf } from "./model.mts";';
  const files = {
    "model.mts": `${model("Row", 7)}\n${model("Other", 41)}
export function print(n: number) { console.log(n); }
export function pass(act: () => void) { act(); }
export function oneOf(): Row | Other { return new Row(); }
${declarations("Row", "new Row()")}
export { ${shared} };
export async function exported() { ${body("Row")} }`,
    "app.mts": `${imports}
import { exported, Row as Alias, ${shared} } from "./model.mts";
class Reader extends Array<Alias> { async read() { ${body("Alias")} } }
async function union() { ${body("Row | Other", "oneOf()")} }
async function generic<T extends Row>(input: T) { ${body("T", "input")} }
await exported(); await new Reader().read(); await union(); await generic(new Row());
${calls}`,
  };
  return { id, files, entry: { file: "app.mts", runAs: "app.mts" } };
}

// The same five bindings reach a call through each check. Some checks really do select the override.
function* conditions() {
  const setup = `export class Row { id = 1; hit() { return 7; } }
export class Sub extends Row { hit() { return 41; } }
export function must(x: Row): asserts x is Sub { if (!(x instanceof Sub)) throw Error(); }
export function use(x: Row) { return x.id; }
export function isSub(x: Row): x is Sub { return x instanceof Sub; }`;
  const positions = [
    (s) => `rows.forEach(r => { ${s} });`,
    (s) => `for (let r of rows.values()) { ${s} }`,
    (s) => `{ let r = byId.get(1)!; ${s} }`,
    (s) => `{ let [r] = pair; ${s} }`,
    (s) => `{ let r = rows.find(x => { return x.id > 0; })!; ${s} }`,
  ];
  const checks = {
    field: "if (r.id > 0)",
    fieldArgument: "if (Boolean(r.id))",
    defined: "if (r !== undefined)",
    truthyExit: "if (!r) throw Error();",
    assigned: "r = new Sub();",
    truthy: "if (r)",
    notNull: "if (r != null)",
    type: "if (typeof r === 'object')",
    optional: "if (r?.id)",
    and: "r.id &&",
    statement: "use(r);",
    predicate: "if (isSub(r))",
    instance: "if (r instanceof Sub)",
    saved: "const ok = isSub(r); if (ok)",
    assertion: "must(r);",
    contains: "if (seen.has(r))",
    switched: "switch (true) { case isSub(r): log(r.hit()); }",
    filtered: "if (r.id)",
    narrowed: "if (r.id)",
  };
  for (const [id, check] of Object.entries(checks)) {
    let source = "input";
    if (id === "filtered") source = "input.filter(x => x.id > 0)";
    if (id === "narrowed") source = "input.filter(x => x instanceof Sub)";
    const statement = id === "switched" ? check : `${check} log(r.hit());`;
    const files = {
      "model.mts": setup,
      "app.mts": `import { Row, Sub, must, use, isSub } from "./model.mts";
const log = console.log;
log(new Row().hit());
const input: Row[] = [new Sub()];
const rows = ${source};
const seen = new Set<Row>(rows);
const byId = new Map<number, Row>([[1, rows[0]]]);
const pair: [Row] = [rows[0]];
${positions.map((make) => make(statement)).join("\n")}`,
    };
    yield { id: `condition-${id}`, files, entry: { file: "app.mts", runAs: "app.mts" } };
  }
}

// A string key can name a real property even though the compiler does not list it as a use.
// The first call is a control: renaming a different method must still work.
function* dictionaries() {
  const setup = `export class Task { title = "tea"; run() { return 11; } }
export const task = new Task();
export const table = { first: task };
export const sizes = { width: 3 };
export class Control { total() { return 7; } }`;
  const uses = {
    instance: "function read(t: Props) { log(t.title, t.run()); } read(task);",
    constructed: "function read(t: Props) { log(t.title, t.run()); } read(new Task());",
    optional: "function read(t?: Props | null) { log(t?.title, t?.run()); } read(task);",
    cast: "const loose = task as Props; log(loose.title, loose.run());",
    parameter: "function read<T extends Props>(t: T) { log(t.title); } read(task);",
    partial: "function read(t: Partial<Props>) { log(t.title); } read(task);",
    readonly: "function read(t: Readonly<Record<string, unknown>>) { log(t.title); } read({ title: task.title });",
    destructured:
      "function read({ title }: Props) { log(title); } read(task); const { run } = task as Props; log(run());",
    array: "function read(a: Props[]) { for (const t of a) log(t.title); a.map(t => log(t.run())); } read([task]);",
    nested: "function read(all: Record<string, Props>) { log(all.first.title); } read(table);",
    write: "function edit(t: Props) { t.title = 'coffee'; } edit(task); log(task.title);",
    task: "function read(all: Record<string, Task>) { log(all.first.run()); } read(table);",
    structural: "function read(all: Record<string, { run(): number }>) { log(all.first.run()); } read(table);",
    number: "function read(all: Record<string, number>) { log(all.width); } read(sizes);",
    unknown: "function read(all: Record<string, unknown>) { log(all.width); } read(sizes);",
  };
  for (const [form, use] of Object.entries(uses)) {
    const files = {
      "model.mts": setup,
      "app.mts": `import { Task, task, table, sizes, Control } from "./model.mts";
const log = console.log;
log(new Control().total());
type Props = Record<string, any>;
${use}`,
    };
    yield { id: `dictionary-${form}`, files, entry: { file: "app.mts", runAs: "app.mts" } };
  }
}

async function score(engine, { id, files, entry }) {
  const texts = new Map(Object.entries(files));
  const data = collect(id, {}, texts);
  if (data.broken.length || Object.keys(data.diagnostics).length)
    throw new Error(`${id}: ${JSON.stringify(data.diagnostics)}`);
  const checker = createRenameCheck(id, {}, data, texts);
  const runs = [{ files, entry }];
  try {
    const report = await withTempTree(async (root) => {
      for (const [file, content] of texts) fs.writeFileSync(path.join(root, file), content);
      return withEngine(engine, root, { table: data.files, files: data.files, support: [] }, (probe) => {
        async function rename(at, next) {
          const answer = await probe.rename(at, next);
          if (answer?.safe) runs.push({ files: edited(files, data.files, answer.edits), entry, at, next });
          return answer;
        }
        return scoreView(data, { ...probe, rename }, checker.check, checker);
      });
    });
    const [before, ...after] = await LANGUAGES.javascript.run(runs);
    if (!before?.startsWith("7\n")) throw new Error(`${id}: ${before}`);
    const changed = after.flatMap((now, i) => (now === before ? [] : [runs[i + 1]]));
    const { counts, refCounts, safe, claims, wrong, falseSafe, falseComplete, wrongPartial, renameFailed } = report;
    const errors = claims.wrong.length + changed.length + renameFailed.length;
    console.log(`${id}: ${counts.right} right, ${counts.missing} missing, ${safe} safe, ${errors} errors`);
    return {
      id,
      counts,
      refCounts,
      safe,
      errors,
      changed,
      wrong,
      falseSafe,
      falseComplete,
      wrongPartial,
      renameFailed,
    };
  } finally {
    checker.dispose();
  }
}

const [dist, output, only] = process.argv.slice(2);
if (!dist || !output || (only && !Object.hasOwn(forms, only)))
  throw new Error("Usage: typescript.mjs <dist> <report.json> [form]");
const engine = await openEngine(dist);
const reports = [];
for (const [id, form] of Object.entries(forms)) {
  if (only && only !== id) continue;
  reports.push(await score(engine, program(id, form)));
  writeReport(output, { reports });
}
if (!only) {
  for (const example of [...dictionaries(), ...conditions()]) {
    reports.push(await score(engine, example));
    writeReport(output, { reports });
  }
}
if (reports.some(({ errors }) => errors)) process.exitCode = 1;
