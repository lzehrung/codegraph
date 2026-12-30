/** Rust scope and safety scenarios (see `../types.ts`). */
import type { LanguageScenarios } from "../types.js";

export const rustScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "run",
    files: {
      "main.rs": `fn @[fn]compute(x: i32) -> i32 {
    x + 1
}

fn run() -> i32 {
    let @[local]compute = @[use]compute(1);
    @[after]compute
}

fn main() {
    let total = run() + @[u2]compute(2);
    println!("{total}");
}
`,
    },
    uses: { use: "fn", after: "local", u2: "fn" },
    refs: { fn: ["use", "u2"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use", "u2"] }],
  },
  "header-bindings": {
    proof: "run",
    files: {
      "main.rs": `fn @[outer]item() -> i32 {
    7
}

fn run(xs: &[i32], found: Option<i32>) -> i32 {
    let mut total = 0;
    for @[a]item in xs {
        total += @[ua]item;
    }
    for @[b]item in xs {
        total += @[ub]item;
    }
    if let Some(@[c]item) = found {
        total += @[uc]item;
    }
    match found {
        Some(@[d]item) if @[ud]item > 0 => total += 1,
        Some(@[e]item) => total -= @[ue]item,
        None => {}
    }
    total + @[after]item()
}

fn main() {
    let value = run(&[1, 2], Some(1));
    println!("{value}");
}
`,
    },
    uses: { ua: "a", ub: "b", uc: "c", ud: "d", ue: "e", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"], c: ["uc"], d: ["ud"], e: ["ue"] },
    renames: [
      { of: "outer", to: "base", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "run",
    files: {
      "main.rs": `fn run() -> i32 {
    let @[first]value = 1;
    let @[second]value = @[u1]value + 1;
    let mut @[m]count = 0;
    @[w]count = @[r]count + @[u2]value;
    {
        let @[inner]value = 10;
        @[w2]count += @[u3]value;
    }
    @[r2]count + @[u4]value
}

fn main() {
    let result = run();
    println!("{result}");
}
`,
    },
    uses: { u1: "first", w: "m", r: "m", u2: "second", w2: "m", u3: "inner", r2: "m", u4: "second" },
    refs: { first: ["u1"], second: ["u2", "u4"], inner: ["u3"], m: ["w", "r", "w2", "r2"] },
    renames: [
      { of: "first", to: "seed", edits: ["first", "u1"] },
      { of: "second", to: "total", edits: ["second", "u2", "u4"] },
    ],
  },
  "two-types": {
    proof: "run",
    files: {
      "main.rs": `trait Runner {
    fn @[iface]run(&self) -> &'static str;
}

struct First;
struct Second;

impl Runner for First {
    fn @[first]run(&self) -> &'static str {
        "first"
    }
}

impl Runner for Second {
    fn @[second]run(&self) -> &'static str {
        "second"
    }
}

fn go(flag: bool) -> &'static str {
    let mut w: Box<dyn Runner> = Box::new(First);
    if flag {
        w = Box::new(Second);
    }
    w.@[u]run()
}

fn main() {
    let a = go(false);
    let b = go(true);
    println!("{a}{b}");
}
`,
    },
    uses: { u: "iface" },
    renames: [
      { of: "first", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
      { of: "second", to: "start", unsafe: true, edits: ["iface", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "run",
    files: {
      "main.rs": `struct @[cls]Circle {
    r: i32,
}

enum Shape {
    @[variant]Circle(@[t1]Circle),
    Empty,
}

fn area(shape: &Shape) -> i32 {
    match shape {
        Shape::@[u1]Circle(circle) => circle.r,
        Shape::Empty => 0,
    }
}

fn main() {
    let shape = Shape::@[u2]Circle(@[u3]Circle { r: 2 });
    let empty = area(&Shape::Empty);
    let total = area(&shape) + empty;
    println!("{total}");
}
`,
    },
    uses: { t1: "cls", u1: "variant", u2: "variant", u3: "cls" },
    refs: { cls: ["t1", "u3"], variant: ["u1", "u2"] },
    renames: [
      { of: "cls", to: "Disc", edits: ["cls", "t1", "u3"] },
      { of: "variant", to: "Round", edits: ["variant", "u1", "u2"] },
    ],
  },
  "unknown-receiver": {
    proof: "rule",
    files: {
      "main.rs": `struct Job;

impl Job {
    fn @[run]run(&self) -> &'static str {
        "job"
    }
}

fn start() {
    let task = job_registry::first();
    task.@[u]run();
}

fn main() {
    start();
}
`,
    },
    broken: true,
    uses: { u: null },
    refs: { run: { possible: ["u"] } },
    renames: [{ of: "run", to: "execute", unsafe: true, edits: ["run", "u"] }],
  },
  "override-rename": {
    proof: "run",
    files: {
      "main.rs": `use std::fmt;

trait Shape {
    fn @[iface]area(&self) -> i32;
}

struct Square;

impl Shape for Square {
    fn @[impl]area(&self) -> i32 {
        4
    }
}

struct Tag;

impl fmt::Display for Tag {
    fn @[ext]fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("tag")
    }
}

fn total(shape: &dyn Shape) -> i32 {
    shape.@[u1]area()
}

fn main() {
    let a = total(&Square);
    let t = Tag.to_string();
    println!("{a} {t}");
}
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "show", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "run",
    files: {
      "main.rs": `trait Named {
    fn @[base]label(&self) -> &'static str {
        "default"
    }
}

struct Widget {
    @[field]label: &'static str,
}

impl Named for Widget {}

fn main() {
    let widget = Widget { @[k]label: "field" };
    let a = widget.@[u1]label;
    let b = widget.@[u2]label();
    println!("{a} {b}");
}
`,
    },
    uses: { k: "field", u1: "field", u2: "base" },
    refs: { field: ["k", "u1"], base: ["u2"] },
    renames: [
      { of: "field", to: "title", edits: ["field", "k", "u1"] },
      { of: "base", to: "name", edits: ["base", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "run",
    files: {
      "main.rs": `#[allow(non_camel_case_types)]
struct @[type]options {
    @[field]verbose: bool,
}

fn apply(@[param]options: @[t1]options) -> bool {
    @[v1]options.@[u1]verbose
}

struct Server {
    @[sf]port: u16,
}

impl Server {
    fn new(@[p2]port: u16) -> Self {
        Server { @[k]port: @[v2]port }
    }
}

fn main() {
    let o = @[t2]options { @[k2]verbose: true };
    let a = apply(o);
    let server = Server::new(1);
    let b = server.@[u2]port;
    println!("{a} {b}");
}
`,
    },
    uses: { t1: "type", v1: "param", u1: "field", k: "sf", v2: "p2", t2: "type", k2: "field", u2: "sf" },
    refs: { type: ["t1", "t2"], field: ["u1", "k2"], param: ["v1"], sf: ["k", "u2"], p2: ["v2"] },
    renames: [
      { of: "type", to: "settings", edits: ["type", "t1", "t2"] },
      { of: "field", to: "loud", edits: ["field", "u1", "k2"] },
      { of: "sf", to: "addr", edits: ["sf", "k", "u2"] },
      { of: "p2", to: "raw", edits: ["p2", "v2"] },
    ],
  },
  "neighbour-import": {
    proof: "run",
    files: {
      "fs.rs": `pub fn @[local]read_to_string(_path: &str) -> Result<String, ()> {
    Ok(String::new())
}
`,
      "main.rs": `mod fs;
use std::fs::@[i]read_to_string;

fn main() {
    let missing = @[u]read_to_string("missing.txt").is_err();
    println!("{missing}");
}
`,
    },
    uses: { u: null },
    refs: { local: [] },
    renames: [{ of: "local", to: "load", edits: ["local"] }],
  },
  "re-export": {
    proof: "run",
    files: {
      "store.rs": `pub fn @[load]load() -> i32 {
    1
}

fn @[hidden]helper() -> i32 {
    10
}

pub fn probe() -> i32 {
    @[u0]helper()
}
`,
      "api.rs": `pub use crate::store::@[r1]load;
pub use crate::store::@[r2]load as @[al]fetch;
`,
      "main.rs": `mod api;
mod store;

use api::*;

fn @[own]helper() -> i32 {
    100
}

fn main() {
    let total = @[u1]load() + @[u2]fetch() + @[u3]helper() + store::probe();
    println!("{total}");
}
`,
    },
    uses: { u0: "hidden", r1: "load", r2: "load", u1: "load", u2: ["load", "al"], u3: "own" },
    refs: { load: { sites: ["r1", "r2", "u1"], optional: ["u2", "al"] }, own: ["u3"], hidden: ["u0"] },
    renames: [
      { of: "load", to: "read", edits: ["load", "r1", "r2", "u1"] },
      { of: "own", to: "assist", edits: ["own", "u3"] },
    ],
  },
  nesting: {
    proof: "run",
    files: {
      "main.rs": `fn @[top]helper() -> i32 {
    1
}

mod shapes {
    pub fn @[inner]helper() -> i32 {
        2
    }

    pub mod detail {
        pub fn probe() -> i32 {
            super::@[u1]helper()
        }
    }
}

mod checks {
    use super::*;

    pub fn run() -> i32 {
        @[u2]helper()
    }
}

fn main() {
    let total = @[u3]helper() + shapes::detail::probe() + checks::run() + shapes::@[u4]helper();
    println!("{total}");
}
`,
    },
    uses: { u1: "inner", u2: "top", u3: "top", u4: "inner" },
    refs: { top: ["u2", "u3"], inner: ["u1", "u4"] },
    renames: [
      { of: "top", to: "base", edits: ["top", "u2", "u3"] },
      { of: "inner", to: "deep", edits: ["inner", "u1", "u4"] },
    ],
  },
  "build-variants": {
    proof: "compiled",
    files: {
      "main.rs": `#[cfg(feature = "fast")]
fn @[fast]open() -> &'static str {
    "fast"
}

#[cfg(not(feature = "fast"))]
fn @[slow]open() -> &'static str {
    "slow"
}

fn main() {
    let mode = @[u]open();
    println!("{mode}");
}
`,
    },
    // A build without flags has no features, so opening the second is defensible; renaming it alone is not.
    uses: { u: ["slow", null] },
    refs: { fast: { possible: ["u"], optional: ["slow"] }, slow: { possible: ["u"], optional: ["fast"] } },
    renames: [{ of: "slow", to: "launch", unsafe: true, edits: ["fast", "slow", "u"] }],
  },
  "two-meanings": {
    proof: "run",
    files: {
      "main.rs": `struct User {
    @[field]name: String,
}

fn main() {
    let @[var]name = String::from("ann");
    let user = User { @[short]name };
    let User { @[pat]name } = user;
    let size = @[u]name.len();
    println!("{size}");
}
`,
    },
    uses: { short: ["var", "field"], u: "pat" },
    refs: { var: ["short"], field: ["short", "pat"], pat: ["u"] },
    renames: [
      { of: "var", to: "who", edits: ["var", ["short", "name: who"]] },
      { of: "field", to: "title", edits: ["field", ["short", "title: name"], ["pat", "title: name"]] },
    ],
  },
  "two-spellings": {
    proof: "run",
    files: {
      "main.rs": `fn @[fn]load() -> i32 {
    1
}

fn @[kw]r#type() -> i32 {
    2
}

fn main() {
    let total = @[u1]load() + @[u2]r#load() + @[u3]r#type();
    println!("{total}");
}
`,
    },
    uses: { u1: "fn", u2: "fn", u3: "kw" },
    refs: { fn: ["u1", "u2"], kw: ["u3"] },
    renames: [
      { of: "fn", to: "read", edits: ["fn", "u1", "u2"] },
      { of: "kw", to: "kind", edits: ["kw", "u3"] },
    ],
  },
  "unread-text": {
    proof: "run",
    files: {
      "main.rs": `fn @[fn]load() -> i32 {
    3
}

macro_rules! run {
    () => {
        @[s]load()
    };
}

struct Old;
impl Old { fn @[old]name(&self) -> u8 { 1 } }
struct New;
impl New { fn @[new]name(&self) -> &'static str { "new" } }
macro_rules! wrap { ($x:ident) => { let _ = $x; let $x = New; }; }

fn main() {
    let total = run!() + @[u]load();
    let item: Old = Old;
    let _ = item.@[before]name();
    wrap!(item);
    let label: &str = item.@[after]name();
    println!("{total}: {label}");
}
`,
    },
    uses: { s: ["fn", null], u: "fn", before: "old", after: ["new", null] },
    refs: {
      fn: { sites: ["u"], possible: ["s"] },
      old: { sites: ["before"] },
      new: { possible: ["after"] },
    },
    renames: [
      { of: "fn", to: "fetch", unsafe: true, edits: ["fn", "s", "u"] },
      { of: "new", to: "label", unsafe: true, edits: ["new", "after"] },
    ],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "main.rs": `fn @[fn]load() -> i32 {
    1
}

fn run() -> i32 {
    let y = @[b]load(1 1);
    @[u]load()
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
      "main.rs": `fn @[fn]load() -> &'static str {
    "load"
}

fn fetch() -> &'static str {
    "fetch"
}

fn run() -> String {
    let read = "local";
    let mut out = String::from(@[u]load());
    out.push_str(read);
    out
}

fn main() {
    let a = run();
    let b = fetch();
    println!("{a}{b}");
}
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "match", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "load_all", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "run",
    files: {
      "main.rs": `struct Repo;

impl Repo {
    fn @[st]table() -> &'static str {
        "repos"
    }
}

trait Log {
    fn @[mix]log(&self) -> &'static str {
        "log"
    }
}

impl Log for Repo {}

struct Other;

impl Other {
    fn @[decoy]log(&self) -> &'static str {
        "other"
    }
}

fn main() {
    let repo = Repo;
    let a = repo.@[u1]log();
    let b = Repo::@[u2]table();
    let c = <Repo>::@[u3]table();
    let d = Other.@[u4]log();
    println!("{a}{b}{c}{d}");
}
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "write", unsafe: true, edits: ["mix", "u1"] },
      { of: "st", to: "name", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "run",
    files: {
      "main.rs": `trait Order {
    fn @[fn]price(&self) -> i32 {
        1
    }
}

trait Product {
    fn @[other]amount(&self) -> i32 {
        2
    }
}

struct Cart;
impl Order for Cart {}
impl Product for Cart {}

fn main() {
    let cart = Cart;
    let total = cart.@[u1]price() + cart.@[u2]amount();
    println!("{}", total);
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
  "split-body": "A Rust `impl` in another file names the members of its type after `self` or `Self`.",
  "implicit-name": "Rust keeps such names for itself, as the keywords `self` and `Self`.",
};
