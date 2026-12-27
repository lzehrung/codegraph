/** JavaScript scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";

export const jsScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.js": `function @[fn]compute(x) {
  return x + 1;
}
function run() {
  const @[local]compute = @[use]compute(1);
  return @[after]compute;
}
try {
  run();
} catch (error) {
  console.log(error.constructor.name);
}
console.log(@[u2]compute(2));
`,
    },
    uses: { use: "local", after: "local", u2: "fn" },
    refs: { fn: ["u2"], local: ["use", "after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "u2"] }],
  },
  "header-bindings": {
    proof: "run",
    files: {
      "main.js": `const @[outer]item = "outer";
function run(xs, ys) {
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
    proof: "run",
    files: {
      "main.js": `let @[outer]total = 0;
function add(values) {
  for (const value of values) {
    @[w1]total = @[r1]total + value;
  }
}
function report() {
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
    proof: "run",
    files: {
      "main.js": `class First {
  @[first]run() {
    return "first";
  }
}
class Second {
  @[second]run() {
    return "second";
  }
}
function go(flag) {
  let w = new First();
  if (flag) w = new Second();
  return w.@[u]run();
}
console.log(go(false), go(true));
`,
    },
    uses: { u: { either: ["first", "second"] } },
    refs: { first: { possible: ["u"] }, second: { possible: ["u"] } },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["first", "second", "u"] },
    ],
  },
  "type-and-value":
    "JavaScript has no type declarations: a class is itself the value, so one name has one declaration.",
  "unknown-receiver": {
    proof: "run",
    files: {
      "main.js": `class Job {
  @[run]run() {
    return "job";
  }
}
function start(task) {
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
    proof: "run",
    files: {
      "main.js": `import { Writable } from "node:stream";
class Shape {
  @[base]area() {
    return 1;
  }
}
class Square extends Shape {
  @[impl]area() {
    return 4;
  }
}
class Sink extends Writable {
  @[ext]_write(chunk, encoding, done) {
    console.log("got", String(chunk));
    done();
  }
}
function total(shapes) {
  return shapes.reduce((sum, shape) => sum + shape.@[poly]area(), 0);
}
console.log(total([new Shape(), new Square()]));
new Sink().end("x");
`,
    },
    uses: { poly: null },
    renames: [
      { of: "impl", to: "size", unsafe: true, edits: ["base", "impl", "poly"] },
      { of: "ext", to: "put", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.js": `class Button {
  @[base]press() {
    return "button";
  }
}
class Toggle extends Button {
  @[child]press = () => "toggle";
}
function press(control) {
  return control.@[poly]press();
}
console.log(press(new Button()), press(new Toggle()), new Toggle().@[u2]press());
`,
    },
    uses: { poly: null, u2: "child" },
    renames: [
      { of: "base", to: "tap", unsafe: true, edits: ["base", "child", "poly", "u2"] },
      { of: "child", to: "tap", unsafe: true, edits: ["base", "child", "poly", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.js": `class Store {
  constructor(@[param]path) {
    this.@[um]path = @[v1]path;
  }
  open({ path }) {
    return this.@[u3]path + path;
  }
}
const store = new Store("db");
console.log(store.@[u4]path, store.open({ path: "x" }));
`,
    },
    uses: { v1: "param", u3: "um", u4: "um" },
    refs: { um: ["u3", "u4"], param: ["v1"] },
    renames: [
      { of: "um", to: "file", edits: ["um", "u3", "u4"] },
      { of: "param", to: "raw", edits: ["param", "v1"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "config.js": `export const @[file]port = 1;
`,
      "config/index.js": `export const @[dir]port = 2;
`,
      "path.js": `export function @[local]join(a) {
  return "local " + a;
}
`,
      "main.js": `import { @[i1]port } from "./config";
import { join } from "path";
console.log(@[u1]port, @[u2]join("a", "b"));
`,
    },
    uses: { u1: "file", u2: null },
    refs: { file: ["i1", "u1"], dir: [], local: [] },
    renames: [{ of: "file", to: "PORT", edits: ["file", "i1", "u1"] }],
  },
  "re-export": {
    proof: "run",
    files: {
      "lib.js": `export function @[load]load() {
  return "lib";
}
function @[hidden]helper() {
  return "private";
}
console.log(@[u0]helper());
`,
      "barrel.js": `export * from "./lib";
export { @[r1]load as @[al]fetch } from "./lib";
`,
      "main.js": `import * as api from "./barrel";
import { @[i1]load, @[i2]fetch } from "./barrel";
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
    proof: "run",
    files: {
      "main.js": `export function @[top]helper() {
  return "top";
}
const api = (() => {
  function @[inner]helper() {
    return "inner";
  }
  return { call: () => @[u1]helper() };
})();
{
  const @[blk]helper = () => "block";
  console.log(@[u2]helper());
}
console.log(api.call(), @[u3]helper());
`,
    },
    uses: { u1: "inner", u2: "blk", u3: "top" },
    refs: { top: ["u3"], inner: ["u1"], blk: ["u2"] },
    renames: [
      { of: "top", to: "base", edits: ["top", "u3"] },
      { of: "inner", to: "deep", edits: ["inner", "u1"] },
    ],
  },
  "build-variants": {
    proof: "run",
    files: {
      "package.json": `{ "name": "app", "imports": { "#platform": { "browser": "./web.js", "default": "./node.js" } } }
`,
      "web.js": `export function @[web]open() {
  return "web";
}
`,
      "node.js": `export function @[node]open() {
  return "node";
}
`,
      "native.js": `export function @[native]open() {
  return "native";
}
`,
      "main.js": `import { @[i]open } from "#platform";
console.log(@[u]open());
`,
    },
    // No condition selects `native`.
    uses: { u: { builds: ["node", "web"] } },
    refs: { node: { possible: ["i", "u"], optional: ["web"] }, web: { possible: ["i", "u"], optional: ["node"] } },
    renames: [{ of: "node", to: "connect", unsafe: true, edits: ["web", "node", "i", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.js": `class Repo {
  save() {
    return "saved";
  }
}
export {};
const @[var]name = "ann";
const user = { @[short]name };
const @[holder]repo = new Repo();
const { @[d]save } = { save: () => "d" };
console.log(user.name, @[u3]name, @[u4]repo.save(), @[u6]save());
`,
    },
    uses: { u3: "var", u4: "holder", u6: "d" },
    refs: { var: ["short", "u3"] },
    renames: [
      { of: "var", to: "title", edits: ["var", ["short", "name: title"], "u3"] },
      { of: "d", to: "local", edits: [["d", "save: local"], "u6"] },
    ],
  },
  "two-spellings": {
    proof: "run",
    files: {
      "main.js": `export function @[fn]load() {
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
      "store.js": `export function @[fn]save(value) {
  return value;
}
`,
      "index.html": `<!doctype html>
<script type="module">
  import { @[i]save } from "./store.js";
  @[u]save("page");
</script>
`,
      "main.js": `import { @[i2]save } from "./store.js";
console.log(@[u2]save("main"));
`,
    },
    uses: { u2: "fn" },
    refs: { fn: { sites: ["i2", "u2"], possible: ["i", "u"] } },
    renames: [{ of: "fn", to: "keep", unsafe: true, edits: ["fn", "i2", "u2", "i", "u"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.js": `export function @[fn]load() {
  return 1;
}
export function run() {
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
    proof: "run",
    files: {
      "main.js": `export function @[fn]load() {
  return "load";
}
export function fetch() {
  return "fetch";
}
export function run() {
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
    proof: "run",
    files: {
      "main.js": `const Loggable = {
  @[mix]log() {
    return "log";
  },
};
class User {
  static @[st]table() {
    return "users";
  }
}
Object.assign(User.prototype, Loggable);
class Post {
  @[decoy]log() {
    return "post";
  }
}
const user = new User();
console.log(user.@[u1]log(), user.constructor.@[u3]table(), User.@[u2]table(), new Post().@[u4]log());
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { st: ["u2", "u3"], mix: ["u1"] },
    renames: [
      { of: "st", to: "tableName", edits: ["st", "u2", "u3"] },
      { of: "mix", to: "write", edits: ["mix", "u1"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.js": `class Product {
  @[other]amount() {
    return 2;
  }
}
class Cart extends Product {
  @[fn]price() {
    return 1;
  }
}
const cart = new Cart();
console.log(cart.@[u1]price(), cart.@[u2]amount());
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
  "split-body": "A JavaScript class or object body stands in one place.",
  "implicit-name": {
    proof: "run",
    files: {
      "lib.js": `exports.@[fn]load = () => "text";
`,
      "main.js": `const { @[u0]load } = require("./lib");
console.log(@[u]load());
`,
    },
    uses: { u0: "fn", u: "fn" },
    refs: { fn: ["u0", "u"] },
    renames: [
      { of: "fn", to: "module", unsafe: true },
      { of: "fn", to: "exports", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u0", "u"] },
    ],
  },
};
