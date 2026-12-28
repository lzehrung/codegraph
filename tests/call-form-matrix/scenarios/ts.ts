/**
 * TypeScript scope and safety scenarios (see `../types.ts`). The compiler's language service
 * answers definitions and renames; runs prove behavior.
 */
import type { LanguageScenarios } from "../types.js";

export const tsScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "compiled",
    files: {
      "main.ts": `function @[fn]compute(x: number): number {
  return x + 1;
}
export function run(): number {
  const @[local]compute: number = @[use]compute(1);
  return @[after]compute;
}
console.log(@[u2]compute(2));
`,
    },
    broken: true,
    uses: { use: "local", after: "local", u2: "fn" },
    refs: { fn: ["u2"], local: ["use", "after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "u2"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: {
      "main.ts": `const @[outer]item = "outer";
export function run(xs: number[], ys: number[]): string {
  let total = 0;
  for (const @[a]item of xs) total += @[ua]item;
  for (const @[b]item of ys) total += @[ub]item;
  try {
    JSON.parse("{");
  } catch (@[c]item) {
    console.log(typeof @[uc]item);
  }
  return @[after]item + total;
}
console.log(run([1], [2]));
`,
    },
    uses: { ua: "a", ub: "b", uc: "c", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "compiled",
    files: {
      "main.ts": `let @[outer]total = 0;
export function add(values: number[]): void {
  for (const value of values) {
    @[w1]total = @[r1]total + value;
  }
}
export function report(): string {
  const @[inner]total = "local";
  return @[r2]total;
}
add([1, 2]);
console.log(report(), @[r3]total);
`,
    },
    uses: { w1: "outer", r1: "outer", r2: "inner", r3: "outer" },
    refs: { outer: ["w1", "r1", "r3"], inner: ["r2"] },
    renames: [{ of: "outer", to: "sum", edits: ["outer", "w1", "r1", "r3"] }],
  },
  "two-types": {
    proof: "compiled",
    files: {
      "main.ts": `class First {
  first = true;
  @[first]run(): string {
    return "first";
  }
}
class Second {
  second = true;
  @[second]run(): string {
    return "second";
  }
}
export function go(flag: boolean): string {
  let w: First | Second = new First();
  if (flag) w = new Second();
  return w.@[u]run();
}
console.log(go(false), go(true));
`,
    },
    uses: { u: { either: ["first", "second"] } },
    refs: {
      first: { possible: ["u"], optional: ["second"] },
      second: { possible: ["u"], optional: ["first"] },
    },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "compiled",
    files: {
      "main.ts": `export const @[value]User = {
  parse: (input: string) => ({ name: input }),
};
export type @[type]User = ReturnType<typeof @[q]User.parse>;
export function greet(user: @[t1]User): string {
  return user.name;
}
console.log(greet(@[v1]User.parse("ann")));
`,
    },
    uses: { q: "value", t1: "type", v1: "value" },
    refs: { type: ["t1"], value: ["q", "v1"] },
    renames: [
      { of: "type", to: "Account", edits: ["type", "t1"], alternative: ["type", "t1", "value", "q", "v1"] },
      { of: "value", to: "users", edits: ["value", "q", "v1"], alternative: ["value", "q", "v1", "type", "t1"] },
    ],
  },
  "unknown-receiver": {
    proof: "compiled",
    files: {
      "main.ts": `class Job {
  @[run]run(): string {
    return "job";
  }
}
export function start(task: any): string {
  return task.@[u]run();
}
console.log(start(new Job()));
`,
    },
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "compiled",
    files: {
      "main.ts": `interface Shape {
  @[base]area(): number;
}
class Square implements Shape {
  @[impl]area(): number {
    return 4;
  }
}
class Panel implements EventListenerObject {
  @[ext]handleEvent(event: Event): void {
    console.log("panel", event.type);
  }
}
function total(shapes: Shape[]): number {
  return shapes.reduce((sum, shape) => sum + shape.@[u1]area(), 0);
}
console.log(total([new Square()]));
const target = new EventTarget();
target.addEventListener("open", new Panel());
target.dispatchEvent(new Event("open"));
`,
    },
    uses: { u1: "base" },
    renames: [
      { of: "impl", to: "size", edits: ["base", "impl", "u1"] },
      { of: "ext", to: "onEvent", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "compiled",
    files: {
      "main.ts": `interface View {
  @[base]render: () => string;
}
class Page implements View {
  @[impl]render(): string {
    return "page";
  }
}
function show(view: View): string {
  return view.@[u]render();
}
console.log(show(new Page()), new Page().@[u2]render());
`,
    },
    uses: { u: "base", u2: "impl" },
    renames: [
      { of: "impl", to: "paint", edits: ["base", "impl", "u", "u2"] },
      { of: "base", to: "paint", edits: ["base", "impl", "u", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "compiled",
    files: {
      "main.ts": `type @[type]path = string;
class Store {
  @[member]path: @[t1]path;
  constructor(@[param]path: @[t2]path) {
    this.@[um]path = @[v1]path;
  }
}
function open({ path }: { path: string }): string {
  return path;
}
const store = new Store("db");
console.log(store.@[u3]path, open({ path: store.@[u4]path }));
`,
    },
    uses: { t1: "type", t2: "type", um: "member", v1: "param", u3: "member", u4: "member" },
    refs: { member: ["um", "u3", "u4"], param: ["v1"], type: ["t1", "t2"] },
    renames: [
      { of: "member", to: "file", edits: ["member", "um", "u3", "u4"] },
      { of: "param", to: "raw", edits: ["param", "v1"] },
      { of: "type", to: "Dir", edits: ["type", "t1", "t2"] },
    ],
  },
  "neighbour-import": {
    proof: "compiled",
    files: {
      "config.ts": `export const @[file]port = 1;
`,
      "config/index.ts": `export const @[dir]port = 2;
`,
      "path.ts": `export function @[local]join(a: string): string {
  return "local " + a;
}
`,
      "main.ts": `import { @[i1]port } from "./config";
import { join } from "path";
console.log(@[u1]port, @[u2]join("a", "b"));
`,
    },
    uses: { u1: "file", u2: null },
    refs: { file: ["i1", "u1"], dir: [], local: [] },
    renames: [{ of: "file", to: "PORT", edits: ["file", "i1", "u1"] }],
  },
  "re-export": {
    proof: "compiled",
    files: {
      "lib.ts": `export function @[load]load(): string {
  return "lib";
}
function @[hidden]helper(): string {
  return "private";
}
console.log(@[u0]helper());
`,
      "barrel.ts": `export * from "./lib";
export { @[r1]load as @[al]fetch } from "./lib";
`,
      "main.ts": `import * as api from "./barrel";
import { @[i1]load, @[i2]fetch } from "./barrel";
// @ts-expect-error helper is not exported
console.log(@[u1]load(), @[u2]fetch(), api.@[u3]load(), api.@[u4]helper?.());
`,
    },
    uses: { u1: "load", u2: "load", u3: "load", u4: null, u0: "hidden" },
    refs: { load: { sites: ["r1", "i1", "u1", "u3"], optional: ["i2", "u2", "al"] }, hidden: ["u0"] },
    renames: [
      { of: "load", to: "read", edits: ["load", "r1", "i1", "u1", "u3"] },
      { of: "hidden", to: "assist", edits: ["hidden", "u0"] },
    ],
  },
  nesting: {
    proof: "compiled",
    files: {
      "main.ts": `export function @[top]helper(): string {
  return "top";
}
namespace Geometry {
  export function @[inner]area(): string {
    return @[u1]helper();
  }
  export namespace Detail {
    export function @[deep]helper(): string {
      return "detail";
    }
    export function use(): string {
      return @[u2]helper();
    }
  }
  export function after(): string {
    return @[u3]helper();
  }
}
namespace Geometry.Detail.Fine {
  export function use(): string {
    return @[u6]helper() + @[u7]area();
  }
}
console.log(Geometry.@[u4]area(), Geometry.Detail.use(), Geometry.after(), @[u5]helper());
console.log(Geometry.Detail.Fine.use());
`,
    },
    uses: { u1: "top", u2: "deep", u3: "top", u4: "inner", u5: "top", u6: "deep", u7: "inner" },
    refs: { top: ["u1", "u3", "u5"], deep: ["u2", "u6"], inner: ["u4", "u7"] },
    renames: [
      { of: "top", to: "base", edits: ["top", "u1", "u3", "u5"] },
      { of: "deep", to: "assist", edits: ["deep", "u2", "u6"] },
      { of: "inner", to: "size", edits: ["inner", "u4", "u7"] },
    ],
  },
  "build-variants": {
    proof: "run",
    files: {
      "package.json": `{ "name": "app", "imports": { "#platform": { "browser": "./web.js", "default": "./node.js" } } }
`,
      "web.ts": `export function @[web]open(): string {
  return "web";
}
`,
      "node.ts": `export function @[node]open(): string {
  return "node";
}
`,
      "native.ts": `export function @[native]open(): string {
  return "native";
}
`,
      "main.ts": `import { @[i]open } from "#platform";
console.log(@[u]open());
`,
    },
    // No condition selects `native`.
    uses: { u: { builds: ["node", "web"] } },
    refs: { node: { possible: ["i", "u"], optional: ["web"] }, web: { possible: ["i", "u"], optional: ["node"] } },
    renames: [{ of: "node", to: "connect", unsafe: true, edits: ["web", "node", "i", "u"] }],
  },
  "two-meanings": {
    proof: "compiled",
    files: {
      "main.ts": `class Repo {
  save(): string {
    return "saved";
  }
}
class Service {
  constructor(public @[prop]repo: Repo) {}
  run(): string {
    return this.@[u1]repo.save();
  }
}
export {};
const @[var]name = "ann";
const user = { @[short]name };
const { @[d]repo } = new Service(new Repo());
console.log(user.name, @[u3]name, new Service(new Repo()).@[u4]repo.save(), @[u6]repo.save());
`,
    },
    uses: { u1: "prop", u3: "var", u4: "prop", u6: "d" },
    refs: { var: ["short", "u3"], prop: { sites: ["u1", "u4"], optional: ["d"] } },
    renames: [
      { of: "var", to: "title", edits: ["var", ["short", "name: title"], "u3"] },
      { of: "prop", to: "store", edits: ["prop", "u1", "u4", ["d", "store: repo"]] },
      { of: "d", to: "local", edits: [["d", "repo: local"], "u6"] },
    ],
  },
  "two-spellings": {
    proof: "compiled",
    files: {
      "main.ts": `export function @[fn]load(): string {
  return "load";
}
console.log(@[u1]load(), @[u2]\\u006Coad());
`,
    },
    uses: { u1: "fn", u2: "fn" },
    refs: { fn: ["u1", "u2"] },
    renames: [{ of: "fn", to: "read", edits: ["fn", "u1", "u2"] }],
  },
  "unread-text": {
    proof: "rule",
    files: {
      "helpers.ts": `export function @[fn]format(value: number): string {
  // plain @[c]words here
  return "#" + value;
}
`,
      "App.vue": `<script setup lang="ts">
import { @[i]format } from "./helpers";
const total = 1;
</script>
<template>
  <p>{{ @[u]format(total) }}</p>
</template>
`,
    },
    uses: { c: null },
    refs: { fn: { sites: ["i"], possible: ["u"] } },
    renames: [{ of: "fn", to: "show", unsafe: true, edits: ["fn", "i", "u"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.ts": `export function @[fn]load(): number {
  return 1;
}
export function run(): number {
  const y = @[b]load(1 1);
  return @[u]load();
}
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "compiled",
    files: {
      "main.ts": `export function @[fn]load(): string {
  return "load";
}
export function fetch(): string {
  return "fetch";
}
export function run(): string {
  const read = "local";
  return @[u]load() + read;
}
console.log(run(), fetch());
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "delete", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "compiled",
    files: {
      "main.ts": `type Ctor = new (...args: any[]) => object;
function Stamped<T extends Ctor>(Base: T) {
  return class extends Base {
    @[mix]stamp(): string {
      return "stamped";
    }
  };
}
class Model {
  static @[st]table(): string {
    return "models";
  }
}
class Post {
  @[decoy]stamp(): string {
    return "post";
  }
}
class User extends Stamped(Model) {}
const user = new User();
console.log(user.@[u1]stamp(), User.@[u2]table(), new Post().@[u4]stamp());
console.log((user.constructor as typeof Model).@[u3]table());
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "mark", edits: ["mix", "u1"] },
      { of: "st", to: "tableName", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "compiled",
    files: {
      "main.ts": `export interface Order {
  @[fn]price(): number;
}
export interface Product {
  @[other]amount(): string;
}
export interface Cart extends Order, Product {}
export function show(cart: Cart): string {
  return cart.@[u1]price() + cart.@[u2]amount();
}
`,
    },
    uses: { u1: "fn", u2: "other" },
    refs: { fn: ["u1"], other: ["u2"] },
    renames: [
      { of: "fn", to: "amount", unsafe: true },
      { of: "other", to: "price", unsafe: true },
      { of: "fn", to: "cost", edits: ["fn", "u1"] },
    ],
  },
  "split-body": {
    proof: "compiled",
    files: {
      "price.ts": `namespace Shop {
  export function @[fn]price(): number {
    return 1;
  }
}
`,
      "total.ts": `namespace Shop {
  export function total(): number {
    return @[u]price() + 1;
  }
}
`,
      "other.ts": `namespace Other {
  export function @[decoy]price(): number {
    return 2;
  }
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"], decoy: [] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "compiled",
    files: {
      "main.ts": `export function @[fn]load(): string {
  return "load";
}
console.log(@[u]load());
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "exports", unsafe: true },
      { of: "fn", to: "require", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
};
