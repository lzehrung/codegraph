/**
 * Rust programs that rust-analyzer has answered like the marks say, read by the Rust engine. `/*#name*\/` stands before a
 * declaration and `/*@name*\/` before each other place that a rename of it has to change.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { rustVariants } from "../scripts/accuracy/combos/rust.mjs";
import type { BuildReport } from "../src/index.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, REOPENED, snapshotOf, warmBuildsWith, type Site } from "./helpers/warm-builds.js";

afterEach(() => vi.unstubAllEnvs());

const ITEM =
  "pub struct Item { pub /*#price*/price: u32 }\nimpl Item { pub fn /*#cost*/cost(&self) -> u32 { self./*@price*/price } }\n";
const READ = "./*@price*/price";

const MANIFEST = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n';
const MARK = /\/\*([#@])(\w+)\*\/(\w+)/gu;

const ASSOCIATED =
  "pub trait Shape { type /*#Output*/Output; fn get(&self) -> Self::/*@Output*/Output; }\npub struct Disk;\nimpl Shape for Disk { type /*@Output*/Output = u32; fn get(&self) -> Self::/*@Output*/Output { 1 } }\npub fn run<S: Shape</*@Output*/Output = u32>>(it: S) -> u32 { it.get() }\npub fn of<S: Shape>(it: &S) -> S::/*@Output*/Output { it.get() }\npub fn on(it: &Disk) -> <Disk as Shape>::/*@Output*/Output { it.get() }\n";

const PROGRAMS: Record<string, string | Record<string, string>> = {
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
  "a trait that names itself":
    "pub trait /*#Latch*/Latch { fn new() -> Self; fn same(&self, other: &Self) -> bool; }\npub struct Spin;\nimpl /*@Latch*/Latch for Spin { fn new() -> Self { Spin } fn same(&self, _: &Self) -> bool { true } }\npub fn run<L: /*@Latch*/Latch>(it: &L) -> bool { it.same(&L::new()) }\n",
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

async function probe(program: string | Record<string, string>) {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  vi.stubEnv("CODEGRAPH_RUST_RUSTLANG", "1");
  const files = typeof program === "string" ? { "src/lib.rs": program } : program;
  const all = Object.entries({ "Cargo.toml": MANIFEST, ...files }).map(([path, contents]) => ({ path, contents }));
  const root = await createTempProjectRoot("cg-rust-programs-", all);
  const snapshot = await coldSnapshot(root, { logLevel: "silent" });
  const answers = [...marksOf(files)].map(async ([name, marks]) => {
    const uses = marks.map(({ site }) => site);
    const declarations = marks.filter((mark) => mark.isDeclaration).map(({ site }) => site);
    const { gotos, references, renames } = await probeAnswers(root, snapshot, { uses, declarations, rename: true });
    return { name, gotos, references, renames, marks };
  });
  return await Promise.all(answers);
}

describe("the Rust engine reads Rust like the compiler", () => {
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
    vi.stubEnv("CODEGRAPH_RUST_RUSTLANG", "1");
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

  it("keeps a variable apart from a module that a block imports under its name", async () => {
    const { answer, place } = await byMark(
      "mod config { pub fn load() -> u32 { 1 } }\npub fn own(/*#own*/config: u32) -> u32 { use crate::config; config::load() + /*@own_use*/config }\n" +
        "pub fn outside(/*#outside*/mem: &[u8]) -> usize { use std::mem; mem::size_of::<u8>() + /*@outside_use*/mem.len() }\n",
    );
    for (const name of ["own", "outside"]) {
      const sites = [place(name), place(`${name}_use`)].sort();
      expect(answer(`${name}_use`).gotos).toEqual([place(name)]);
      expect(answer(name).references).toEqual([{ coverage: "complete", sites }]);
      // The import could go on to have the name as well, so nobody offers the rename.
      expect(answer(name).renames).toEqual([{ safe: false, sites }]);
    }
  });
});
