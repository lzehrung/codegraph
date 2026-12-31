/**
 * Rust programs that rust-analyzer has answered like the marks say, read by the Rust engine. `/*#name*\/` stands before a
 * declaration and `/*@name*\/` before each other place that a rename of it has to change.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { rustNames, rustVariants } from "../scripts/accuracy/combos/rust.mjs";
import { rustPlaces } from "../scripts/accuracy/combos/rust-places.mjs";
import { findReferences, goToDefinition, type BuildReport } from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import {
  coldSnapshot,
  probeAnswers,
  REOPENED,
  requestAt,
  snapshotOf,
  warmBuildsWith,
  type Site,
} from "./helpers/warm-builds.js";

afterEach(() => vi.unstubAllEnvs());

const ITEM =
  "pub struct Item { pub /*#price*/price: u32 }\nimpl Item { pub fn /*#cost*/cost(&self) -> u32 { self./*@price*/price } }\n";
const READ = "./*@price*/price";

const MANIFEST = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n';
const MARK = /\/\*([#@])(\w+)\*\/('?\w+)/gu;

const ASSOCIATED =
  "pub trait Shape { type /*#Output*/Output; fn get(&self) -> Self::/*@Output*/Output; }\npub struct Disk;\nimpl Shape for Disk { type /*@Output*/Output = u32; fn get(&self) -> Self::/*@Output*/Output { 1 } }\npub fn run<S: Shape</*@Output*/Output = u32>>(it: S) -> u32 { it.get() }\npub fn of<S: Shape>(it: &S) -> S::/*@Output*/Output { it.get() }\npub fn on(it: &Disk) -> <Disk as Shape>::/*@Output*/Output { it.get() }\n";

const PROGRAMS: Record<string, string | Record<string, string>> = {
  "a standard expression inside nested vectors":
    "pub struct /*#row*/Row;\nimpl /*@row*/Row { pub fn /*#item*/item() -> u8 { 1 } }\n" +
    "#[cfg(test)] mod tests { use super::*; #[test] fn check() { " +
    "assert_eq!(vec![vec![vec![1]]], vec![vec![vec![/*@row*/Row::/*@item*/item()]]]); } }\n",
  "a qualified call beside an unrelated textual import": {
    "src/lib.rs":
      "#[macro_export] macro_rules! /*#a*/stamp { () => { 1 } }\n#[macro_use] mod m;\nfn go() -> u8 { crate::/*@a*/stamp!() + /*@b*/stamp!() }\n",
    "src/m.rs": "macro_rules! /*#b*/stamp { () => { 2 } }\n",
  },
  "a tests module in a source directory is not an integration crate": {
    "src/lib.rs": "pub mod http;\n",
    "src/http/mod.rs": "pub struct /*#H*/Header;\n#[cfg(test)] mod tests;\n",
    "src/http/tests/mod.rs": "use crate::http::{/*@H*/Header};\n#[test] fn check() { let _ = /*@H*/Header; }\n",
  },
  "a module named like the package": {
    "src/main.rs": "mod app;\nuse app::/*@App*/App;\nfn main() { /*@App*/App::/*@build*/build(); }\n",
    "src/app.rs": "pub struct /*#App*/App;\nimpl /*@App*/App { pub fn /*#build*/build() {} }\n",
  },
  "macros exported at the root rather than where they are written": {
    "Cargo.toml": '[workspace]\nmembers = ["app", "kit"]\n',
    "app/Cargo.toml": `${MANIFEST}[dependencies]\nt = { package = "kit", path = "../kit" }\n`,
    "kit/Cargo.toml": MANIFEST.replace("app", "kit"),
    "kit/src/lib.rs":
      "pub mod deep { #[macro_export] macro_rules! /*#m*/stamp { ($v:expr) => { $v } } }\n" +
      "pub fn /*#f*/stamp() -> i32 { self::/*@m*/stamp!(1) }\n" +
      "macro_rules! twice { () => { $crate::/*@m*/stamp!(2) } }\n" +
      "mod inner { fn go() -> i32 { super::/*@m*/stamp!(twice!()) } }\n",
    "app/src/lib.rs": "pub fn run() -> i32 { ::t::/*@m*/stamp!(1) + t::/*@f*/stamp() }\n",
    "app/tests/it.rs": "#[test] fn test() { assert_eq!(t::/*@m*/stamp!(3), 3); }\n",
  },
  "a glob brings an exported macro": {
    "src/lib.rs": "#[macro_export] macro_rules! /*#m*/stamp { () => { 7 } }\n",
    "src/main.rs": "use app::*;\nfn main() { let _ = /*@m*/stamp!(); }\n",
  },
  "an extern crate brings macros into submodules": {
    "src/lib.rs": "#[macro_export] macro_rules! /*#m*/stamp { () => { 7 } }\n",
    "src/main.rs": "#[macro_use] extern crate app;\nmod client;\nfn main() { client::run(); }\n",
    "src/client.rs": "pub fn run() -> i32 { /*@m*/stamp!() }\n",
  },
  "macro_use takes effect at the module in the text": {
    "src/lib.rs":
      "macro_rules! /*#old*/stamp { () => { 1 } }\nfn before() -> i32 { /*@old*/stamp!() }\n" +
      "#[macro_use] mod m;\nfn after() -> i32 { /*@new*/stamp!() }\n",
    "src/m.rs": "macro_rules! /*#new*/stamp { () => { 7 } }\n",
  },
  "a crate-visible macro re-export": {
    "src/lib.rs": "mod m;\nfn run() -> i32 { m::/*@m*/stamp!() }\n",
    "src/m.rs": "macro_rules! /*#m*/stamp { () => { 7 } }\npub(crate) use /*@m*/stamp;\n",
  },
  "parameters with a capital":
    "struct Action { value: usize }\npub fn run(/*#N*/N: usize) -> usize {\n    let take = |/*#Action*/Action: Action| /*@Action*/Action.value;\n    take(Action { value: 1 }) + /*@N*/N\n}\n",
  "a shared cell": `${ITEM}use std::{cell::RefCell, rc::Rc};\npub fn run(it: Rc<RefCell<Item>>) -> u32 { it.borrow()${READ} + it.borrow_mut()./*@cost*/cost() }\n`,
  "a lock": `${ITEM}use std::sync::{Arc, Mutex, RwLock};\npub fn run(one: Arc<Mutex<Item>>, two: &RwLock<Vec<Item>>) -> u32 { let held = one.lock().unwrap(); held${READ} + two.read().unwrap()[0]./*@cost*/cost() }\n`,
  "a future": `${ITEM}async fn /*#load*/load() -> Result<Item, String> { Err(String::new()) }\npub async fn run() -> Result<u32, String> { let it = /*@load*/load().await?; Ok(it${READ}) }\n`,
  "adapters of an iterator": `${ITEM}pub fn run(all: &[Item]) -> u32 { all.iter().filter(|it| it${READ} > 1).map(|it| it./*@cost*/cost()).sum() }\npub fn best(all: Vec<Item>) -> Option<u32> { let first = all.into_iter().skip(1).find(|it| it${READ} > 1)?; Some(first${READ}) }\n`,
  "the result alias of a project": {
    "src/lib.rs":
      "pub mod model;\nuse model::{load, Result};\npub fn run() -> Result<u32> { let it = load()?; Ok(it./*@size*/size) }\n",
    "src/model.rs":
      "pub struct Failure;\npub type Result<T> = std::result::Result<T, Failure>;\npub struct Row { pub /*#size*/size: u32 }\npub fn load() -> Result<Row> { Ok(Row { /*@size*/size: 1 }) }\n",
  },
  "several bounds":
    "pub trait Size { fn /*#size*/size(&self) -> u32; }\npub trait Name { fn /*#name*/name(&self) -> String; }\npub fn run<T: Size + Name>(it: &T) -> usize { it./*@size*/size() as usize + it./*@name*/name().len() }\npub fn two(it: impl Name + Send) -> String { it./*@name*/name() }\n",
  "patterns that bind by reference": `${ITEM}pub fn run(it: Option<Item>, all: [Item; 1]) -> u32 { let [ref one] = all; match it { Some(ref held) if held${READ} > 1 => held${READ}, Some(mut held) => { held${READ} = 2; held./*@cost*/cost() } None => one${READ} } }\n`,
  "a struct with the name of a library's associated type":
    "pub struct /*#Item*/Item { pub id: u32 }\npub struct Walk;\nimpl Iterator for Walk { type Item = /*@Item*/Item; fn next(&mut self) -> Option<Self::Item> { Some(/*@Item*/Item { id: 1 }) } }\npub fn all(it: impl Iterator<Item = /*@Item*/Item>) -> usize { it.count() }\n",
  "modules in one file":
    "pub mod kit {\n  pub mod part { pub fn /*#open*/open() -> u32 { self::own() + super::/*@top*/top() } pub(self) fn own() -> u32 { 1 } }\n  pub fn /*#top*/top() -> u32 { self::part::/*@open*/open() + crate::kit::part::/*@open*/open() }\n}\n",
  "a module at a path further up": {
    "src/lib.rs": "mod real;\n",
    "src/real.rs":
      '#[path = "../shared/deep.rs"]\nmod shared;\npub struct /*#Thing*/Thing;\npub fn run() -> u32 { shared::/*@make*/make(/*@Thing*/Thing) }\n',
    "shared/deep.rs": "use super::/*@Thing*/Thing;\npub fn /*#make*/make(_: /*@Thing*/Thing) -> u32 { 1 }\n",
  },
  "an index":
    "pub fn run(/*#ends*/ends: &mut [u32], /*#at*/at: usize) -> u32 { /*@ends*/ends[0] = 1; /*@ends*/ends[/*@at*/at] + /*@ends*/ends[1..].len() as u32 }\n",
  "an import in a block": {
    "src/lib.rs":
      "mod target;\nfn /*#own*/helper() -> u32 { 1 }\npub fn run() -> u32 { let a = { use crate::target::/*@other*/helper; { /*@other*/helper() } }; a + /*@own*/helper() }\n",
    "src/target.rs": "pub fn /*#other*/helper() -> u32 { 2 }\n",
  },
  "macros and the paths in their bodies":
    "pub mod kit { pub struct /*#Error*/Error { pub n: u32 } pub fn /*#note*/note(n: u32) -> u32 { n } }\nmacro_rules! /*#fail*/fail { ($n:expr) => { $crate::kit::/*@Error*/Error { n: $n } }; }\nmacro_rules! more { ($n:expr) => { crate::kit::/*@note*/note($n) }; }\npub fn run() -> u32 { /*@fail*/fail!(1).n + more!(2) }\nfn /*#own*/note() -> u32 { 1 }\npub fn own() -> u32 { /*@own*/note() }\n",
  "words of texts and of documentation":
    '//! Text about the size of a store.\n//! ```\n//! let other = 1;\n//! ```\n//! Behind the code the size means nothing either.\npub struct Store { pub /*#size*/size: u32 }\npub fn run(it: &Store) -> usize { let key = "size"; println!("size: {}", it./*@size*/size); key.len() }\n',
  "names beside the glob of a package": {
    "Cargo.toml": `${MANIFEST}[dependencies]\ngone = "1"\n`,
    "src/lib.rs":
      "mod kit;\nmod user;\nmacro_rules! /*#check*/check { ($n:expr) => { $n } }\nmod inner { use gone::prelude::*; pub fn go() -> u32 { /*@check*/check!(1) } }\n",
    "src/kit.rs": "pub struct /*#Row*/Row;\npub fn /*#split*/split() {}\n",
    "src/user.rs":
      "use crate::kit::*;\nuse gone::*;\npub fn go(_: /*@Row*/Row) { /*@split*/split() }\nmod tests { use super::*; use gone::prelude::*; fn go(_: /*@Row*/Row) { /*@split*/split() } }\n",
  },
  "names beside the glob of a missing module in a block":
    "pub mod gone;\npub enum /*#Entry*/Entry { /*#Full*/Full(u32) }\npub fn count(/*#rows*/rows: &[u8]) -> usize { use crate::gone::Kind::*; /*@rows*/rows.len() }\npub fn send(/*#to*/to: &dyn Fn(/*@Entry*/Entry)) { use crate::gone::Kind::*; /*@to*/to(/*@Entry*/Entry::/*@Full*/Full(1)); }\n",
  "a module and a function of one name": {
    "src/lib.rs":
      "mod parse;\npub use self::parse::/*@parse*/parse;\npub fn run() -> i32 { /*@parse*/parse() + parse::/*@K*/K + crate::parse::/*@parse*/parse() }\npub mod kit { mod open { pub fn /*#open*/open() -> i32 { 1 } } pub use self::open::/*@open*/open; }\npub fn two() -> i32 { kit::/*@open*/open() }\n",
    "src/parse.rs": "pub const /*#K*/K: i32 = 1;\npub fn /*#parse*/parse() -> i32 { /*@K*/K }\n",
  },
  "macros that a file imports from a package": {
    "Cargo.toml": `${MANIFEST}[dependencies]\ntracing = "0.1"\npretty_assertions = "1"\n`,
    "src/lib.rs":
      'use tracing::{info, warn};\npub fn /*#total*/total(/*#n*/n: u32) -> u32 { info!("n is {}", /*@n*/n); if /*@n*/n > 1 { warn!(/*@n*/n, "much"); } /*@n*/n }\nmod tests {\n  use super::*;\n  use pretty_assertions::assert_eq;\n  fn go() { let /*#want*/want = 1; assert_eq!(/*@total*/total(1), /*@want*/want); }\n}\n',
  },
  "a path inside a module that stands in the file":
    "pub mod api { mod inner { pub fn /*#answer*/answer() -> u32 { 1 } } pub use inner::*; }\npub fn run() -> u32 { api::/*@answer*/answer() }\nmod tests { mod util { pub fn /*#seed*/seed() -> u32 { 2 } } use util::/*@seed*/seed; fn go() -> u32 { /*@seed*/seed() } }\n",
  "bounds in two places":
    "pub trait Greet { fn /*#hi*/hi(&self) -> u32; }\npub fn run<T: Greet>(it: &T) -> u32 where T: Clone { it./*@hi*/hi() }\npub fn two<T: Clone>(it: &T) -> u32 where T: Greet + Send { it./*@hi*/hi() }\n",
  "a program beside the library of its package": {
    "src/lib.rs": "pub mod store;\npub struct /*#Config*/Config { pub /*#retries*/retries: u32 }\n",
    "src/store.rs": "pub fn /*#open*/open() -> u32 { 1 }\n",
    "src/main.rs":
      "mod cli;\nfn main() { cli::/*@run*/run(app::/*@Config*/Config { /*@retries*/retries: app::store::/*@open*/open() }); }\n",
    "src/cli.rs":
      "use app::{store, /*@Config*/Config};\npub fn /*#run*/run(it: /*@Config*/Config) -> u32 { it./*@retries*/retries + store::/*@open*/open() }\n",
  },
  "an implementation for one type argument":
    "pub struct New;\npub struct Ready;\npub struct Client<S> { state: S }\n" +
    "impl Client<New> {\n  pub fn /*#early*/name(&self) -> i32 { 1 }\n" +
    "  pub fn /*#build*/build(self) -> Client<Ready> { Client { state: Ready } }\n}\n" +
    "impl Client<Ready> {\n  pub fn /*#late*/name(&self) -> i32 { 2 }\n  pub fn /*#twice*/twice(&self) -> i32 { self./*@late*/name() * 2 }\n}\n" +
    "impl<S> Client<S> { pub fn /*#any*/any(&self) -> i32 { 3 } }\npub struct App { pub client: Client<Ready> }\n" +
    "pub fn run(new: Client<New>, app: &App) -> i32 {\n  new./*@early*/name() + new./*@any*/any() + app.client./*@late*/name() + new./*@build*/build()./*@twice*/twice()\n}\n",
  "an implementation for every constant": {
    "src/lib.rs":
      "pub mod grid;\nuse grid::Grid;\npub fn run(it: &Grid<4>) -> usize { it./*@size*/size() + Grid([0; 2])./*@size*/size() }\n",
    "src/grid.rs":
      "pub struct Grid<const N: usize>(pub [u8; N]);\nimpl<const N: usize> Grid<N> { pub fn /*#size*/size(&self) -> usize { N } }\n",
  },
  "a trait that names itself":
    "pub trait /*#Latch*/Latch { fn new() -> Self; fn same(&self, other: &Self) -> bool; }\npub struct Spin;\nimpl /*@Latch*/Latch for Spin { fn new() -> Self { Spin } fn same(&self, _: &Self) -> bool { true } }\npub fn run<L: /*@Latch*/Latch>(it: &L) -> bool { it.same(&L::new()) }\n",
  "a test module inside of another one":
    "fn /*#helper*/helper() -> i32 { 1 }\npub mod kit { pub struct /*#Row*/Row { pub id: i32 } }\n" +
    "#[cfg(test)]\nmod tests {\n  use super::*;\n  use super::kit::/*@Row*/Row;\n  fn /*#own*/own() -> i32 { /*@helper*/helper() }\n" +
    "  mod more {\n    use super::*;\n    #[test] fn a() { assert_eq!(/*@helper*/helper() + /*@own*/own(), /*@Row*/Row { id: 2 }.id); }\n" +
    "    mod deep { use super::*; #[test] fn b() { assert_eq!(/*@helper*/helper() + /*@own*/own(), 2); } }\n  }\n}\n",
  "a name that the module beside this one imports for itself":
    "mod kit { pub fn /*#kept*/pick() -> i32 { 1 } }\nfn /*#own*/pick() -> i32 { 2 }\n" +
    "mod a { use super::kit::/*@kept*/pick; pub fn go() -> i32 { /*@kept*/pick() } }\n" +
    "mod b { use super::a::*; use super::*; pub fn run() -> i32 { /*@own*/pick() } }\npub fn all() -> i32 { a::go() + b::run() }\n",
  "a method of an enum on each kind of variant":
    "#[derive(Clone)]\npub enum /*#Kind*/Kind { /*#Paid*/Paid, /*#Due*/Due(u32), /*#Late*/Late { /*#days*/days: u32 } }\n" +
    "pub struct Other;\nimpl Other { pub fn code(&self) -> u32 { 9 } pub fn days(&self) -> u32 { 8 } }\nimpl /*@Kind*/Kind {\n" +
    "  pub fn /*#code*/code(&self) -> u32 { match self { /*@Kind*/Kind::/*@Due*/Due(n) | /*@Kind*/Kind::/*@Late*/Late { /*@days*/days: n } => *n, _ => 1 } }\n" +
    "  pub fn own() -> u32 { Self::/*@Paid*/Paid.clone()./*@code*/code() }\n}\npub fn run() -> u32 {\n" +
    "  let paid = /*@Kind*/Kind::/*@Paid*/Paid;\n  let late = /*@Kind*/Kind::/*@Late*/Late { /*@days*/days: 2 };\n" +
    "  paid./*@code*/code() + late./*@code*/code() + /*@Kind*/Kind::/*@Due*/Due(3)./*@code*/code() + /*@Kind*/Kind::/*@Paid*/Paid./*@code*/code()\n}\n",
  "a function that a block imports beside one of its name":
    "mod kit { pub fn /*#kit*/pick() -> i32 { 1 } }\nfn /*#own*/pick() -> i32 { 2 }\n" +
    "pub fn go() -> i32 { use kit::/*@kit*/pick; /*@kit*/pick() }\npub fn run() -> i32 { /*@own*/pick() }\n",
};

type Mark = { site: Site; place: string; isDeclaration: boolean };

/** The places behind the marks, by name. The marks stay in the text as comments. */
function marksOf(files: Record<string, string>): Map<string, Mark[]> {
  const marks = new Map<string, Mark[]>();
  for (const [file, text] of Object.entries(files)) {
    for (const [index, line] of text.split("\n").entries()) {
      for (const { 0: whole, 1: kind, 2: name = "", 3: token = "", index: start } of line.matchAll(MARK)) {
        const column = start + whole.length - token.length;
        const occurrence = line.slice(0, column + token.length).split(token).length - 1;
        const site = { file, line: index + 1, token, occurrence };
        const mark = { site, place: `${file}:${index + 1}:${column + 1}`, isDeclaration: kind === "#" };
        marks.set(name, [...(marks.get(name) ?? []), mark]);
      }
    }
  }
  return marks;
}

async function probe(program: string | Record<string, string>, rename = true) {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");

  const files = typeof program === "string" ? { "src/lib.rs": program } : program;
  const all = Object.entries({ "Cargo.toml": MANIFEST, ...files }).map(([path, contents]) => ({ path, contents }));
  const root = await createTempProjectRoot("cg-rust-programs-", all);
  const snapshot = await coldSnapshot(root, { logLevel: "silent" });
  const answers = [...marksOf(files)].map(async ([name, marks]) => {
    const uses = marks.map(({ site }) => site);
    const declarations = marks.filter((mark) => mark.isDeclaration).map(({ site }) => site);
    const { gotos, references, renames } = await probeAnswers(root, snapshot, { uses, declarations, rename });
    return { name, gotos, references, renames, marks };
  });
  return await Promise.all(answers);
}

describe("the Rust engine reads Rust like the compiler", () => {
  it.each([
    ["src/lib.rs", "http", "src/http.rs"],
    ["src/lib.rs", "http", "src/http/mod.rs"],
    ["src/lib.rs", "tests", "src/tests/mod.rs"],
    ["src/lib.rs", "tests", "src/tests.rs"],
    ["src/lib.rs", "benches", "src/benches/mod.rs"],
    ["src/lib.rs", "examples", "src/examples/mod.rs"],
    ["src/bin/x/main.rs", "tests", "src/bin/x/tests/mod.rs"],
    ["src/bin/x/main.rs", "client", "src/bin/x/client.rs"],
    ["benches/x/main.rs", "client", "benches/x/client/mod.rs"],
    ["examples/x/main.rs", "client", "examples/x/client.rs"],
    ["tests/x/main.rs", "client", "tests/x/client/mod.rs"],
  ])("keeps %s as the crate of mod %s in %s", async (root, module, file) => {
    const { answer, place } = await byMark({
      "tests/standalone.rs": "struct /*#other*/Header;\n#[test] fn check() { let _ = /*@other*/Header; }\n",
      [root]: "pub struct /*#own*/Header;\n#[cfg(test)] mod " + module + ";\nfn main() {}\n",
      [file]: "use crate::/*@own*/Header;\n#[test] fn check() { let _ = /*@own*/Header; }\n",
    });
    for (const name of ["own", "other"]) {
      const result = answer(name);
      const sites = result.marks.map((m) => m.place).sort();
      expect(result.gotos).toEqual(sites.map(() => place(name)));
      expect(result.references).toEqual([{ coverage: "complete", sites }]);
      expect(result.renames).toEqual([{ safe: true, sites }]);
    }
  });
  it.each(Object.entries(PROGRAMS))("%s", async (_, program) => {
    for (const { name, marks, gotos, references, renames } of await probe(program)) {
      const target = marks.find((mark) => mark.isDeclaration)!.place;
      const sites = marks.map(({ place }) => place).sort();
      expect(gotos, name).toEqual(marks.map(() => target));
      expect(references, name).toEqual([{ coverage: "complete", sites }]);
      expect(renames, name).toEqual([{ safe: true, sites }]);
    }
  });

  it("names the type that a trait declares, also where an implementation says what it is", async () => {
    const [output] = await probe(ASSOCIATED);
    const [declared, ...others] = output!.marks.map(({ place }) => place);
    // The implementation has a type of the name itself.
    const supplied = output!.marks[2]!.place;
    expect(output!.gotos).toEqual([declared, ...others].map((place) => (place === supplied ? supplied : declared)));
  });

  it("says that a name comes through an import, also if something else around it has the name", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");

    const file = "src/lib.rs";
    const contents =
      "mod kit { pub fn pick() -> i32 { 1 } }\nfn pick() -> i32 { 2 }\n" +
      "pub fn go() -> i32 { use kit::pick; pick() }\npub fn run() -> i32 { pick() }\n";
    const root = await createTempProjectRoot("cg-rust-through-", [
      { path: "Cargo.toml", contents: MANIFEST },
      { path: file, contents },
    ]);
    const { index } = await coldSnapshot(root, { logLevel: "silent" });
    const wayOf = async (site: Site) => {
      const found = await goToDefinition(index, await requestAt(root, site));
      return found.status === "ok" && [found.definition.range.start.line, found.via?.exportedName];
    };
    expect(await wayOf({ file, line: 3, token: "pick", occurrence: 2 })).toEqual([1, "pick"]);
    expect(await wayOf({ file, line: 4, token: "pick" })).toEqual([2, undefined]);
    const listed = await findReferences(index, await requestAt(root, { file, line: 1, token: "pick" }));
    const ways = listed.status === "ok" && listed.references.map(({ range, via }) => [range.start.line, !!via]);
    expect(ways).toEqual([
      [1, false],
      [3, true],
      [3, true],
    ]);
  });

  it("keeps the name of a function that an import brings together with a module", async () => {
    const [parse] = await probe({
      "src/lib.rs": "mod parse;\nmod user;\npub use parse::/*@parse*/parse;\n",
      "src/parse.rs": "pub const K: i32 = 1;\npub fn /*#parse*/parse() -> i32 { K }\n",
      "src/user.rs": "use crate::/*@parse*/parse;\npub fn go() -> i32 { /*@parse*/parse() + parse::K }\n",
    });
    const sites = parse!.marks.map(({ place }) => place).sort();
    expect(parse!.references).toEqual([{ coverage: "complete", sites }]);
    expect(parse!.renames).toEqual([{ safe: false, sites }]);
  });

  it("takes nothing from a glob that its file cannot see", async () => {
    const [split] = await probe({
      "Cargo.toml": `${MANIFEST}[dependencies]\ngone = "1"\n`,
      "src/lib.rs": "mod kit;\nmod user;\n",
      "src/kit.rs":
        "fn /*#split*/split() {}\npub fn run() { /*@split*/split() }\nmod below { use super::*; fn go() { /*@split*/split() } }\n",
      "src/user.rs": "use crate::kit::*;\nuse gone::*;\npub fn go() { /*@split*/split() }\n",
    });
    const [declared] = split!.marks.map(({ place }) => place);
    expect(split!.gotos).toEqual([declared, declared, declared, "not_found"]);
  });
});

/** The answers for each mark of a program, and the place of the first token with it. */
async function byMark(program: string | Record<string, string>) {
  const found = new Map((await probe(program)).map((each) => [each.name, each]));
  const answer = (name: string) => found.get(name)!;
  return { answer, place: (name: string) => answer(name).marks[0]!.place };
}

describe("Rust names in expression and type positions", () => {
  it("takes an explicit associated constant before a default on a primitive type", async () => {
    const { answer, place } = await byMark(
      "trait Size { const /*#default*/LIMIT: usize = 1; }\nimpl Size for u8 { const /*#own*/LIMIT: usize = 2; }\n" +
        "fn count() -> usize { <u8 as Size>::/*@called*/LIMIT }\n",
    );
    expect(answer("called").gotos).toEqual([place("own")]);
    expect(answer("own").references[0]).toMatchObject({ sites: expect.arrayContaining([place("called")]) });
  });
  it.each([...rustPlaces()])("links $id without losing an edit", async ({ id, files }) => {
    // The alias has the same references, but a rename of the original leaves its spelling alone.
    const aliasesItem = id.endsWith("-as") && !["variant-as", "method-as", "field-as", "trait-as"].includes(id);
    const marked = Object.entries(files).map(([file, text]) => [
      file,
      aliasesItem ? text.replaceAll("Other", "/*@alias*/Other") : text,
    ]);
    const unlisted = ["generic", "type", "lifetime"].includes(id);
    const results = await probe(Object.fromEntries(marked), !unlisted);
    const { marks, gotos, references, renames } = results.find((m) => m.name === "x")!;
    const declaration = marks.find((m) => m.isDeclaration)!.place;
    const alias = results.find((m) => m.name === "alias");
    const sites = marks.map((m) => m.place);
    // A format string cannot carry a mark. Its capture names the constant or the local variable.
    if (id === "capture") sites.push("src/lib.rs:1:52");
    if (id === "local" || id === "parameter") sites.push("src/lib.rs:14:12");
    const targets = marks.map(() => declaration);
    // In a pattern the one token declares a local as well as naming the field.
    if (id === "shorthand") targets[1] = sites[1];
    expect(gotos, id).toEqual(targets);
    const through = alias?.marks ?? [];
    const all = [...sites, ...through.map((m) => m.place)].sort();
    const partial = ["traitType", "doc", "custom"].includes(id);
    expect(references[0], id).toMatchObject({ coverage: partial ? "partial" : "complete", sites: all });
    if (unlisted) return; // Like type parameters in Go, these have no rename handles.
    const fixed = id.startsWith("module-") || id === "label";
    expect(renames[0], id).toMatchObject({ safe: !fixed && !partial, sites: sites.sort() });
  });
});

describe("Rust macro paths", () => {
  it("uses the default export for navigation and keeps both alternatives for edits", async () => {
    const { answer, place } = await byMark({
      "Cargo.toml": `${MANIFEST}[features]\ndefault = ["fast"]\nfast = []\n`,
      "src/lib.rs":
        '#[cfg(not(feature = "fast"))]\n#[macro_export] macro_rules! /*#off*/stamp { () => { 1 } }\n' +
        '#[cfg(feature = "fast")]\n#[macro_export] macro_rules! /*#on*/stamp { () => { 7 } }\n',
      "src/main.rs": "fn main() { let _ = app::/*@shared*/stamp!(); }\n",
    });
    expect(answer("shared").gotos).toEqual([place("on")]);
    for (const name of ["on", "off"]) {
      expect(answer(name).references).toEqual([{ coverage: "complete", sites: [place(name), place("shared")].sort() }]);
      expect(answer(name).renames).toMatchObject([{ safe: false }]);
    }
  });

  it.each([
    "fn f() { missing::stamp!(); }",
    "#[missing::stamp] fn f() {}",
    "#[derive(missing::stamp)] struct Row;",
    "fn f() { wrap!(missing::stamp!()); }",
    "/// [`missing::stamp!`]\nfn f() {}",
  ])("does not dismiss an unread path: %s", async (code) => {
    const { answer } = await byMark({
      "src/lib.rs": "#[macro_export] macro_rules! /*#own*/stamp { () => {} }\n",
      "src/main.rs": `macro_rules! /*#other*/stamp { () => {} }\n${code}\nfn main() {}\n`,
    });
    for (const name of ["own", "other"]) {
      expect(answer(name).references).toMatchObject([{ coverage: "partial" }]);
      expect(answer(name).renames).toMatchObject([{ safe: false }]);
    }
  });

  it("does not turn the receiver declared by a macro into its module", async () => {
    const { answer } = await byMark(
      "macro_rules! make { ($recv:ident) => { fn f(&$recv) -> u8 { $recv.0 } } }\n" +
        "struct Row(u8);\nimpl Row { make!(/*@recv*/self); }\n",
    );
    expect(answer("recv").gotos).toEqual(["not_found"]);
  });

  it("leaves room for equality operators in the list of an implementation", async () => {
    const { answer } = await byMark(
      "struct Row(u8);\nimpl PartialEq for Row { fn /*#op*/eq(&self, other: &Self) -> bool { self.0 == other.0 } }\n" +
        "fn equal(a: Row, b: Row) -> bool { a == b }\n",
    );
    expect(answer("op").references).toMatchObject([{ coverage: "partial" }]);
    expect(answer("op").renames).toMatchObject([{ safe: false }]);
  });

  it.each([...warmBuildsWith(), REOPENED])("follows a moving export: $name", async ({ build }) => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const file = "src/main.rs";
    const root = await createTempProjectRoot("cg-rust-export-", [
      { path: "Cargo.toml", contents: MANIFEST },
      { path: "src/lib.rs", contents: "mod deep;\n" },
      { path: file, contents: "fn main() { let _ = app::stamp!(); }\n" },
    ]);
    const body = "macro_rules! stamp { () => { 1 } }\n";
    const exported = `#[macro_export]\n${body}`;
    const source = path.join(root, "src/deep.rs");
    const use = { file, line: 1, token: "stamp" };
    for (const text of [exported, body, exported, undefined, exported]) {
      if (text) await fs.writeFile(source, text);
      else await fs.unlink(source);
      const published = text === exported;
      const declarations = published ? [{ ...use, file: "src/deep.rs", line: 2 }] : [];
      const probe = { uses: [use], declarations, rename: true, detail: true };
      const warm = await snapshotOf(root, await build(root, {} as BuildReport));
      const result = await probeAnswers(root, warm, probe);
      expect(result).toEqual(await probeAnswers(root, await coldSnapshot(root, { logLevel: "silent" }), probe));
      expect(result.gotos).toEqual([published ? "src/deep.rs:2:14" : "not_found"]);
      const edge = "src/main.rs:main -> src/deep.rs:stamp @";
      expect(result.uses?.includes(edge)).toBe(published);
      if (published) {
        const sites = ["src/deep.rs:2:14", "src/main.rs:1:26"];
        expect(result.references).toEqual([{ coverage: "complete", sites }]);
        expect(result.renames).toMatchObject([{ safe: true, sites }]);
      }
    }
  });
});
describe("declarations for different builds", () => {
  const FEATURE =
    '#[cfg(feature = "fast")]\nfn /*#on*/pick() {}\n#[cfg(not(feature = "fast"))]\nfn /*#off*/pick() {}\n';
  const PAIR = `${FEATURE}pub fn go() { /*@use*/pick() }\n`;
  const manifest = (features: string) =>
    `${MANIFEST}[dependencies]\nfast = { version = "1", optional = true }\n[features]\n${features}\n`;

  // `scripts/accuracy/combos` compiles and runs these programs. Each prints 7, which its usual build declares.
  const forms = Map.groupBy(rustVariants(), ({ id }) => id.split("-")[0]!);
  it.each([...forms])("opens the one of the default features and lists the use for both: %s", async (_, programs) => {
    for (const { id, files } of programs) {
      const marked = Object.entries(files).map(([file, text]) => {
        const usual = text.replace("/*7*/", "/*#usual*/").replace("/*8*/", "/*#other*/");
        return [file, usual.replace("/*use*/", "/*@use*/")];
      });
      const { answer, place } = await byMark(Object.fromEntries(marked));
      expect(answer("use").gotos, id).toEqual([place("usual")]);
      for (const each of ["usual", "other"]) {
        expect(answer(each).references[0], `${id}: ${each}`).toMatchObject({
          sites: expect.arrayContaining([place("use")]),
        });
      }
    }
  });

  it.each([
    ["fast = []", "off"],
    ['default = ["fast"]\nfast = []', "on"],
    ['default = ["more"]\nmore = ["fast"]\nfast = ["more"]', "on"],
    ['default = ["fast"]', "on"],
    ['default = ["dep:fast"]', "off"],
    ['default = ["fast/std"]', "on"],
    ['default = ["fast?/std"]', "off"],
    ['default = ["fast/std"]\nmore = ["dep:fast"]', "off"],
  ])("knows like Cargo what %s turns on", async (features, expected) => {
    const { answer, place } = await byMark({ "Cargo.toml": manifest(features), "src/lib.rs": PAIR });
    expect(answer("use").gotos).toEqual([place(expected)]);
  });

  it("asks the nearest manifest, and takes the first of two that only a flag tells apart", async () => {
    const files = {
      "Cargo.toml": manifest('default = ["fast"]'),
      "inner/Cargo.toml": manifest(""),
      "inner/src/lib.rs": PAIR,
    };
    const inner = await byMark(files);
    expect(inner.answer("use").gotos).toEqual([inner.place("off")]);
    const flag = await byMark(PAIR.replaceAll('feature = "fast"', "fast"));
    expect(flag.answer("use").gotos).toEqual([flag.place("on")]);
  });

  it("follows an edit of the features without reading a source again", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");

    const root = await createTempProjectRoot("cg-rust-features-", [
      { path: "Cargo.toml", contents: manifest("") },
      { path: "src/lib.rs", contents: "mod kit;\npub fn go() { kit::pick() }\n" },
      { path: "src/kit.rs", contents: FEATURE.replaceAll(/fn .*\*\//gu, "pub fn ") },
    ]);
    const uses = [{ file: "src/lib.rs", line: 2, token: "pick" }];
    const probe = { uses, declarations: [], rename: false };
    const options = { logLevel: "silent", threads: 1 } as const;
    for (const build of [...warmBuildsWith(options), REOPENED]) {
      for (const [turn, line] of [4, 2, 4, 2].entries()) {
        await fs.writeFile(path.join(root, "Cargo.toml"), manifest(line === 2 ? 'default = ["fast"]' : ""));
        const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
        expect(cold.gotos).toEqual([`src/kit.rs:${line}:8`]);
        const report: BuildReport = { timings: {} };
        const updated = await build.build(root, report);
        expect(await probeAnswers(root, await snapshotOf(root, updated), probe), build.name).toEqual(cold);
        if (turn) expect(report.files?.cached, build.name).toBe(2);
      }
    }
  });

  it("reads code under a condition like the builds that have it", async () => {
    const { answer, place } = await byMark({
      "src/lib.rs":
        "#[cfg(unix)]\nfn /*#unix*/open() {}\n#[cfg(windows)]\nfn /*#windows*/open() {}\n#[cfg(windows)]\npub fn go() { /*@there*/open() }\npub fn here() { /*@here*/open() }\n" +
        'pub fn run(/*#given*/path: u8) -> u8 {\n    #[cfg(feature = "x")]\n    let /*#again*/path = path + 1;\n    #[cfg(feature = "x")]\n    return /*@with*/path;\n    #[cfg(not(feature = "x"))]\n    /*@without*/path\n}\n',
    });
    const wanted = { there: "windows", here: "unix", with: "again", without: "given" };
    for (const [use, declaration] of Object.entries(wanted))
      expect(answer(use).gotos, use).toEqual([place(declaration)]);
    // No build that has the use has the other one.
    for (const [use, other] of [
      ["there", "unix"],
      ["with", "given"],
      ["without", "again"],
    ] as const) {
      expect(answer(other).references[0], other).not.toMatchObject({ sites: expect.arrayContaining([place(use)]) });
    }
  });

  const on = '#[cfg(feature = "fast")]\n';
  const off = '#[cfg(not(feature = "fast"))]\n';
  const item = (name: string) => `pub fn /*#${name}*/pick() -> i32 { 1 }\n`;
  const base = { "src/lib.rs": `mod base { ${item("off")} }\npub use base::*;\n${on}${item("on")}mod user;\n` };
  const files = { "src/one.rs": item("on"), "src/two.rs": item("off") };
  // With `#[deprecated]` on the declarations, rustc names the same ones in every build.
  const WAYS: Record<string, { files: Record<string, string>; head?: string; use: string }> = {
    "in another file": {
      files: { "src/lib.rs": "mod kit;\nmod user;\n", "src/kit.rs": on + item("on") + off + item("off") },
      use: "crate::kit::$pick()",
    },
    "in a module for each build": {
      files: { "src/lib.rs": `${on}mod imp { ${item("on")} }\n${off}mod imp { ${item("off")} }\nmod user;\n` },
      use: "crate::imp::$pick()",
    },
    "in a file for each build": {
      files: {
        ...files,
        "src/lib.rs": `${on}#[path = "one.rs"]\nmod imp;\n${off}#[path = "two.rs"]\nmod imp;\nmod user;\n`,
      },
      use: "crate::imp::$pick()",
    },
    "passed on by another file": {
      files: {
        ...files,
        "src/lib.rs": `${on}mod one;\n${off}mod two;\n${on}use one::/*@on*/pick;\n${off}use two::/*@off*/pick;\nmod user;\n`,
      },
      use: "crate::$pick()",
    },
    "in a block for each build": {
      files: {
        "src/lib.rs": `pub struct Own;\n${on}impl Own { pub fn /*#on*/pick(&self) -> i32 { 1 } }\n${off}impl Own { pub fn /*#off*/pick(&self) -> i32 { 2 } }\nmod user;\n`,
      },
      use: "crate::Own.$pick()",
    },
    "as a field": {
      files: {
        "src/lib.rs": `pub struct Row {\n${on}pub /*#on*/pick: i32,\n${off}pub /*#off*/pick: i32,\n}\npub fn row() -> Row { loop {} }\nmod user;\n`,
      },
      use: "crate::row().$pick",
    },
    "beside a glob that brings one": { files: base, use: "crate::$pick()" },
    "beside a glob of the file itself": {
      files: { "src/lib.rs": `mod base { ${item("off")} }\nmod user;\n` },
      head: `use crate::base::*;\n${on}${item("on")}`,
      use: "$pick()",
    },
    "through imports of the file itself": {
      files: { ...files, "src/lib.rs": "mod one;\nmod two;\nmod user;\n" },
      head: `${on}use crate::one::/*@on*/pick;\n${off}use crate::two::/*@off*/pick;\n`,
      use: "$pick()",
    },
  };
  it.each(Object.entries(WAYS))("means under a condition the one of the same build: %s", async (_, way) => {
    const as = (name: string) => way.use.replace("$", `/*@${name}*/`);
    const told =
      `${way.head ?? ""}${on}pub fn a() -> i32 { ${as("on")} }\npub fn b() -> i32 {\nlet mut n = 0;\n` +
      `#[cfg(all(unix, not(feature = "fast")))]\n{ n += ${as("off")}; }\nn\n}\n`;
    for (const untold of ["", `pub fn c() -> i32 { ${as("both")} }\n`]) {
      const source = { ...way.files, "Cargo.toml": manifest(""), "src/user.rs": told + untold };
      const { answer, place } = await byMark(source);
      if (untold) expect(answer("both").gotos).toEqual([place("off")]);
      for (const name of ["on", "off"]) {
        const { marks, gotos, references, renames } = answer(name);
        const sites = [...marks, ...(untold ? answer("both").marks : [])].map((mark) => mark.place).sort();
        expect(gotos, name).toEqual(marks.map(() => place(name)));
        expect(references, name).toEqual([{ coverage: "complete", sites }]);
        expect(renames, name).toEqual([{ safe: !untold, sites }]);
      }
    }
  });

  it("reads a file under the condition of its clause, also after an edit of that alone", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");

    const library = (condition: string) => `mod kit;\n${condition}mod user;\n`;
    const root = await createTempProjectRoot("cg-rust-clause-", [
      { path: "Cargo.toml", contents: manifest("") },
      { path: "src/lib.rs", contents: library("") },
      { path: "src/kit.rs", contents: `${on}pub fn pick() {}\n${off}pub fn pick() {}\n` },
      { path: "src/user.rs", contents: "pub fn go() { crate::kit::pick() }\n" },
    ]);
    const declarations = [2, 4].map((line) => ({ file: "src/kit.rs", line, token: "pick" }));
    const probe = { uses: [{ file: "src/user.rs", line: 1, token: "pick" }], declarations, rename: true };
    const options = { logLevel: "silent", threads: 1 } as const;
    for (const build of [...warmBuildsWith(options), REOPENED]) {
      for (const [turn, [condition, line]] of [[on, 2] as const, [off, 4] as const, ["", 4] as const].entries()) {
        await fs.writeFile(path.join(root, "src/lib.rs"), library(condition));
        const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
        expect(cold.gotos).toEqual([`src/kit.rs:${line}:8`]);
        expect(cold.renames.map((rename) => typeof rename === "object" && rename.safe)).toEqual(
          Array(2).fill(!!condition),
        );
        const report: BuildReport = { timings: {} };
        const updated = await build.build(root, report);
        expect(await probeAnswers(root, await snapshotOf(root, updated), probe), build.name).toEqual(cold);
        // No language reads Cargo.toml, and only the disk has a record that it did not change.
        if (turn) expect(report.files?.cached, build.name).toBe(build.name.startsWith("memory") ? 2 : 3);
      }
    }
  });

  it("knows a type that a file imports under a condition beside a glob", async () => {
    const x = '#[cfg(feature = "x")]\n';
    const { answer, place } = await byMark({
      "Cargo.toml": `${MANIFEST}[dependencies]\noutside = "1"\n[features]\nx = []\n`,
      "src/lib.rs": "mod kit;\nmod options;\nmod parts;\nmod user;\n",
      "src/kit.rs":
        "pub struct /*#Proxy*/Proxy;\nimpl /*@Proxy*/Proxy { pub fn /*#connect*/connect(&self) -> i32 { 1 } }\n" +
        "pub struct Row;\nimpl Row { pub fn connect(&self) -> i32 { 2 } pub fn /*#made*/made(_: &str) -> i32 { 3 } }\n",
      "src/parts.rs": "pub struct Part;\n",
      "src/options.rs":
        `use crate::parts::*;\n${x}use crate::kit::/*@Proxy*/Proxy;\n${x}use outside::ServerName;\npub struct Options { pub part: Part }\n` +
        `impl Options { ${x}pub fn proxy(&self) -> Option<&/*@Proxy*/Proxy> { None } }\n${x}pub fn name(it: &str) { ServerName::made(it); }\n`,
      "src/user.rs": `use crate::options::Options;\n${x}pub fn go(it: &Options) -> i32 { it.proxy().unwrap()./*@connect*/connect() }\n`,
    });
    for (const name of ["Proxy", "connect", "made"]) {
      const { marks, gotos, references, renames } = answer(name);
      const sites = marks.map((mark) => mark.place).sort();
      expect(gotos, name).toEqual(marks.map(() => place(name)));
      expect(references, name).toEqual([{ coverage: "complete", sites }]);
      expect(renames, name).toEqual([{ safe: true, sites }]);
    }
  });

  it("claims nothing where no build has both, or where one can take the place of the other", async () => {
    const pair = (one: string, other: string) =>
      `#[cfg(${one})]\n$ /*#one*/pick$ }\n#[cfg(${other})]\n$ /*#other*/pick$ }\n`;
    const functions = pair("unix", "windows").replaceAll("$ }", "() {}").replaceAll("$", "pub fn");
    const apart = await byMark(`${functions}#[cfg(not(any(unix, windows)))]\npub fn go() { /*@use*/pick() }\n`);
    expect(apart.answer("use").gotos).toEqual(["not_found"]);
    const macros = pair("unix", 'feature = "x"').replaceAll("$ }", " { () => {} }").replaceAll("$", "macro_rules!");
    const later = await byMark(`${macros}#[cfg(unix)]\npub fn go() { /*@use*/pick!() }\n`);
    expect(later.answer("use").gotos).toEqual([later.place("one")]);
    for (const { answer } of [apart, later])
      for (const name of ["one", "other"]) expect(answer(name).renames).toMatchObject([{ safe: false }]);
    expect(apart.answer("one").references).toMatchObject([{ coverage: "partial" }]);
  });

  it("reads the conditions of each crate by its own features and its own tests", async () => {
    const pair = (token: string, condition: string) =>
      `#[cfg(${condition})]\npub fn /*#${token}*/${token}() {}\n#[cfg(not(${condition}))]\npub fn /*#no_${token}*/${token}() {}\n`;
    const calls = "kit::/*@fast*/pick(); kit::/*@tested*/mock(); crate::/*@inside*/own();";
    const features = '[features]\ndefault = ["fast"]\nfast = []\n[dependencies]\nkit = { path = "../kit" }\n';
    const { answer, place } = await byMark({
      "Cargo.toml": '[workspace]\nmembers = ["app", "kit"]\n',
      "app/Cargo.toml": `${MANIFEST}${features}`,
      "kit/Cargo.toml": `${MANIFEST.replace("app", "kit")}[features]\nfast = []\n`,
      "kit/src/lib.rs": pair("pick", 'feature = "fast"') + pair("mock", "test"),
      "app/src/lib.rs":
        `${pair("own", "test")}pub fn go() { ${calls} }\n#[cfg(feature = "fast")]\npub fn fast() { ${calls} }\n` +
        `#[cfg(test)]\nmod tests { fn go() { ${calls} } }\n`,
      "app/tests/it.rs": "#[test]\nfn go() { app::/*@outside*/own(); }\n",
    });
    // `cargo test -p app` prints this: only `kit` itself says whether it is fast, and a crate is under test in no other one.
    const uses = (name: string) => answer(name).marks.map((mark) => mark.place);
    const meant = { fast: "no_pick", tested: "no_mock", inside: "own", outside: "no_own" };
    for (const [use, declared] of Object.entries(meant))
      expect(answer(use).gotos, use).toEqual(uses(use).map(() => place(declared)));
    for (const [use, token, coverage] of [
      ["fast", "pick", "complete"] as const,
      ["tested", "mock", "partial"] as const,
    ])
      for (const name of [token, `no_${token}`]) {
        const sites = expect.arrayContaining(uses(use));
        expect(answer(name).references, name).toMatchObject([{ coverage, sites }]);
        expect(answer(name).renames, name).toMatchObject([{ safe: false }]);
      }
  });

  const flagged = (condition: string) =>
    `#[cfg(${condition})]\nfn pick() {}\n#[cfg(not(${condition}))]\nfn pick() { }\n`;
  const imported = (condition: string) =>
    `mod a {\npub fn pick() {} }\nmod b { pub fn pick() {} }\n#[cfg(${condition})]\nuse a::pick;\n#[cfg(not(${condition}))]\nuse b::pick;\n`;
  const sureness: [string, string | Record<string, string>, string][] = [
    ["a compiler flag", `${flagged("loom")}pub fn go() { pick() }`, "low"],
    ["a compiler flag of the code around it", `${flagged("loom")}#[cfg(loom)]\npub fn go() { pick() }`, "high"],
    ["a feature of the manifest", `${flagged('not(feature = "fast")')}pub fn go() { pick() }`, "high"],
    ["a flag against the only one", "#[cfg(loom)]\nfn pick() {}\n#[cfg(not(loom))]\npub fn go() { pick() }", "low"],
    ["a system that has the only one", "#[cfg(windows)]\nfn pick() {}\npub fn go() { pick() }", "high"],
    ["a compiler flag of an import", `${imported("loom")}pub fn go() { pick() }`, "low"],
    ["a feature of an import", `${imported('not(feature = "fast")')}pub fn go() { pick() }`, "high"],
    [
      "an import for code that the default features lack",
      `${imported('not(feature = "fast")')}#[cfg(feature = "fast")]\nmod deep { use super::*; pub fn go() { pick() } }`,
      "low",
    ],
    [
      "a compiler flag in another file",
      {
        "src/a.rs": "\npub fn pick() {}\n",
        "src/b.rs": "\npub fn pick() {}\n",
        "src/lib.rs":
          "mod a;\nmod b;\nmod user;\n#[cfg(loom)]\npub use a::pick;\n#[cfg(not(loom))]\npub use b::pick;\n",
        "src/user.rs": "pub fn go() { crate::pick() }",
      },
      "low",
    ],
  ];
  it.each(sureness)("is as sure of a definition as of its build: %s", async (_, program, confidence) => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");

    const files = Object.entries(typeof program === "string" ? { "src/lib.rs": program } : program);
    const root = await createTempProjectRoot("cg-rust-sure-", [
      { path: "Cargo.toml", contents: manifest("") },
      ...files.map(([path, contents]) => ({ path, contents })),
    ]);
    const [file, contents] = files.at(-1)!;
    const { index } = await coldSnapshot(root, { logLevel: "silent" });
    const site = { file, line: contents.split("\n").length, token: "pick" };
    const answer = await goToDefinition(index, await requestAt(root, site));
    expect(answer).toMatchObject({
      status: "ok",
      definition: { range: { start: { line: 2 } } },
      provenance: { confidence },
    });
    if (answer.status === "ok" && confidence === "low") {
      const { file, range } = answer.definition;
      expect(await findReferences(index, { file, ...range.start })).toMatchObject({
        status: "ok",
        referenceCoverage: { state: "partial" },
      });
    }
  });

  it("follows a build without the declaration to what the module imports", async () => {
    const { answer, place } = await byMark(
      "pub mod base { pub fn /*#base*/pick() -> i32 { 8 } }\npub mod inner {\n  use super::base::*;\n" +
        '  #[cfg(feature = "fast")] pub fn /*#fast*/pick() -> i32 { 7 }\n' +
        '  #[cfg(not(feature = "fast"))] pub mod slow { use super::*; pub fn go() -> i32 { /*@slow*/pick() } }\n' +
        "  #[cfg(test)] mod tests { use super::*; #[test] fn any() { assert!(/*@any*/pick() > 0); } }\n}\n",
    );
    expect(answer("slow").gotos).toEqual([place("base")]);
    expect(answer("any").gotos).toEqual([place("base")]);
    expect(answer("base").references).toEqual([
      { coverage: "complete", sites: [place("base"), place("slow"), place("any")].sort() },
    ]);
    // The use in the tests means either of them.
    for (const name of ["base", "fast"]) expect(answer(name).renames, name).toMatchObject([{ safe: false }]);
  });

  it("takes no implementation for another type argument, and leaves an unknown one open", async () => {
    const { answer } = await byMark(
      "pub struct Repo;\nimpl Repo { pub fn /*#kept*/save(&self) -> i32 { 1 } }\npub struct Other;\npub struct Wrap<T>(pub T);\n" +
        "impl Wrap<Other> { pub fn /*#other*/save(&self) -> i32 { 0 } }\n" +
        "impl std::ops::Deref for Wrap<Repo> { type Target = Repo; fn deref(&self) -> &Repo { &self.0 } }\n" +
        "pub fn known(it: &Wrap<Repo>) -> i32 { it./*@behind*/save() }\n" +
        "pub fn made() -> i32 { let it = Wrap(Repo); it.save() }\n",
    );
    expect(answer("behind").gotos).toEqual(["not_found"]);
    for (const name of ["kept", "other"]) {
      expect(answer(name).references, name).toMatchObject([{ coverage: "partial" }]);
      expect(answer(name).renames, name).toMatchObject([{ safe: false }]);
    }
  });

  it("keeps a variable apart from a module that a block imports under its name", async () => {
    const { answer, place } = await byMark(
      "mod config { pub fn load() -> u32 { 1 } }\npub fn own(/*#own*/config: u32) -> u32 { use crate::config; config::load() + /*@own_use*/config }\n" +
        "pub fn outside(/*#outside*/mem: &[u8]) -> usize { use std::mem; mem::size_of::<u8>() + /*@outside_use*/mem.len() }\n" +
        "pub fn library(/*#library*/ptr: *const u8) { use core::ptr; unsafe { ptr::read(/*@library_use*/ptr) }; }\n" +
        "pub fn rooted(_: ::core::option::Option<u8>) {}\n" +
        "pub fn missing(/*#missing*/gone: u32) -> u32 { use crate::nowhere::gone; gone::load() + /*@missing_use*/gone }\n",
    );
    for (const name of ["own", "outside", "library", "missing"]) {
      const sites = [place(name), place(`${name}_use`)].sort();
      expect(answer(`${name}_use`).gotos).toEqual([place(name)]);
      expect(answer(name).references).toEqual([{ coverage: "complete", sites }]);
      // What comes from outside could have the name as well.
      expect(answer(name).renames).toEqual([{ safe: name === "own", sites }]);
    }
  });
});

describe("one name for a module or a type, a value and a macro", () => {
  // `scripts/accuracy/combos` compiles and runs these programs. Each prints 7 and 3, which the two items give.
  const ways = Map.groupBy(rustNames(), ({ id }) => id.split("-")[2]!);
  it.each([...ways])("gives each use the item that it asks for: %s", async (_, programs) => {
    for (const { id, files } of programs) {
      const main = files["src/main.rs"]!.replaceAll(/\/\*([AB])\*\//gu, "/*#$1*/");
      const marked = main.replaceAll("/*a*/", "/*@A*/").replaceAll("/*b*/", "/*@B*/");
      const { answer } = await byMark({ ...files, "src/main.rs": marked });
      for (const [name, other] of [["A", "B"] as const, ["B", "A"] as const]) {
        const { marks, gotos, references } = answer(name);
        const declared = marks.find(({ isDeclaration }) => isDeclaration)?.place;
        expect(gotos, `${id} ${name}`).toEqual(marks.map(() => declared ?? "not_found"));
        // The library has the other one.
        if (!declared) continue;
        const own = marks.map(({ place }) => place);
        const foreign = answer(other).marks.map(({ place }) => place);
        expect(references, `${id} ${name}`).toEqual([{ coverage: "complete", sites: expect.arrayContaining(own) }]);
        expect(references, `${id} ${name}`).not.toEqual([
          { coverage: "complete", sites: expect.arrayContaining([expect.toBeOneOf(foreign)]) },
        ]);
      }
    }
  });

  const read = (text: string) =>
    byMark({ "Cargo.toml": `${MANIFEST}[dependencies]\noutside = "1"\n`, "src/lib.rs": text });

  const JSON = "pub fn /*#json*/json() {}\n";
  it.each([
    ["a block", `${JSON}pub fn go() { use outside::json; json!(1); /*@use*/json() }\n`],
    ["a test module", `${JSON}mod tests { use super::*; use outside::json; fn go() { json!(1); /*@use*/json() } }\n`],
    ["a file", `mod kit { ${JSON} }\nuse kit::*;\nuse outside::json;\npub fn go() { json!(1); /*@use*/json() }\n`],
  ])("leaves open which of two kinds comes from a package that nobody has read: %s", async (_, text) => {
    const { answer, place } = await read(text);
    expect(answer("use").gotos).toEqual(["not_found"]);
    const doubt = { coverage: "partial", unaccountedOccurrence: place("use") };
    expect(answer("json").references[0]).toMatchObject(doubt);
    expect(answer("json").renames[0]).toMatchObject({ safe: false });
  });

  it.each([
    ["a block", "pub fn /*#own*/max() {}\npub fn go() { use std::cmp::max; /*@use*/max(1, 2); }\n"],
    [
      "a test module",
      "pub fn /*#own*/write() {}\nmod tests { use super::*; use std::fs::write; fn go() { /*@use*/write(1, 2); } }\n",
    ],
    [
      "a type",
      "pub struct /*#own*/Error;\npub fn go() { use std::io::Error; /*@use*/Error::other(1); }\npub fn new() -> /*@own*/Error { /*@own*/Error }\n",
    ],
  ])("takes from the package what the code only asks for in one way: %s", async (_, text) => {
    const { answer } = await read(text);
    expect(answer("use").gotos).toEqual(["not_found"]);
    const sites = answer("own")
      .marks.map((mark) => mark.place)
      .sort();
    expect(answer("own").references).toEqual([{ coverage: "complete", sites }]);
  });

  it.each([
    ["use outside::pick;\nuse kit::/*@pick*/pick;\n", true],
    ["use kit::/*@pick*/pick;\nuse outside::pick;\n", true],
    // The other build can mean the one of the package.
    ["#[cfg(windows)]\nuse outside::pick;\n#[cfg(not(windows))]\nuse kit::/*@pick*/pick;\n", false],
    ["#[cfg(windows)]\nuse outside::*;\n#[cfg(not(windows))]\nuse kit::*;\n", false],
  ])("means the function that it knows, because no module has two of a name: %s", async (imports, safe) => {
    const uses = "pub fn go() { /*@pick*/pick() }\nmod below { use super::*; pub fn go() { /*@pick*/pick() } }\n";
    const { answer, place } = await read(`mod kit { pub fn /*#pick*/pick() {} }\n${imports}${uses}`);
    const { marks, gotos, references, renames } = answer("pick");
    const sites = marks.map((mark) => mark.place).sort();
    expect(gotos).toEqual(marks.map(() => place("pick")));
    expect(references).toEqual([{ coverage: "complete", sites }]);
    expect(renames).toEqual([{ safe, sites }]);
  });
});
