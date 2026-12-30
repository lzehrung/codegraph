import { MANIFEST, projectInput, runJudge } from "../rust/projects.mjs";

// Each row supplies a &Shelf through a different Rust access path. All rows
// use the same ordinary values and a same-named member on a distinct type.
const holders = {
  local: "let entry = Shelf::new(); let selected = &entry;",
  literal: "let entry = Shelf { item: 7, other: 11 }; let selected = &entry;",
  typed: "let entry: Shelf = make(); let selected = &entry;",
  reference: "let entry = Shelf::new(); let borrowed = &entry; let selected = borrowed;",
  mutable: "let mut entry = Shelf::default(); let selected = &mut entry;",
  array: "let entries = [Shelf::new()]; let selected = &entries[0];",
  slice: "let entries: &[Shelf] = &[Shelf::new()]; let selected = &entries[0];",
  vec: "let entries = vec![Shelf::new()]; let selected = entries.first().unwrap();",
  tuple: "let pair = (0, Shelf::new()); let selected = &pair.1;",
  tupleStruct: "let pair = Slot(Shelf::new()); let selected = &pair.0;",
  ownerField: "let room = Room { shelf: Shelf::new() }; let selected = &room.shelf;",
  enum: "let parcel = Parcel::Stored(Shelf::new()); let selected = match &parcel { Parcel::Stored(shelf) => shelf };",
  option: "let parcel = Some(Shelf::new()); let selected = parcel.as_ref().unwrap();",
  result: "let parcel: Result<Shelf, ()> = Ok(Shelf::new()); let selected = parcel.as_ref().unwrap();",
  box: "let entry = Box::new(Shelf::new()); let selected = &*entry;",
  rc: "let entry = std::rc::Rc::new(Shelf::new()); let selected = &*entry;",
  arc: "let entry = std::sync::Arc::new(Shelf::new()); let selected = &*entry;",
  deref: "let entry = Pointer(Shelf::new()); let selected = &*entry;",
  traitObject: "let handle: &dyn Contents = &Slot(Shelf::new()); let selected = handle.contents();",
  opaque: "let handle = opaque(); let selected = handle.contents();",
  closure: "let make = || Shelf::new(); let entry = make(); let selected = &entry;",
  iterator: "let entries = [Shelf::new()]; let selected = entries.iter().next().unwrap();",
};
const uses = {
  field: "selected.item",
  method: "selected.read()",
  qualified: "Shelf::read(selected)",
  trait: "<Shelf as Read>::read(selected)",
  pattern: "{ let Shelf { item, .. } = selected; *item }",
  readClosure: "{ let access = |shelf: &Shelf| shelf.item; access(selected) }",
};
const declarations = `struct Shelf { item: i32, other: i32 }
struct Decoy { item: i32 }
impl Decoy { fn read(&self) -> i32 { self.item } }
impl Shelf {
    fn new() -> Self { Self { item: 7, other: 11 } }
    fn read(&self) -> i32 { self.item }
}
impl Default for Shelf { fn default() -> Self { Self::new() } }
trait Read { fn read(&self) -> i32; }
impl Read for Shelf { fn read(&self) -> i32 { self.item } }
struct Slot(Shelf);
struct Room { shelf: Shelf }
enum Parcel { Stored(Shelf) }
struct Pointer(Shelf);
impl std::ops::Deref for Pointer {
    type Target = Shelf;
    fn deref(&self) -> &Shelf { &self.0 }
}
trait Contents { fn contents(&self) -> &Shelf; }
impl Contents for Slot { fn contents(&self) -> &Shelf { &self.0 } }
fn opaque() -> impl Contents { Slot(Shelf::new()) }
fn make() -> Shelf { Shelf::new() }
`;

/** Which features the crate has without being asked: `on`, and `inner` through it. */
const FEATURES = `${MANIFEST}
[features]
default = ["on"]
on = ["inner"]
inner = []
off = []
`;
/** Two conditions of which each build meets one, and whether the usual build meets the first. */
const not = (condition, isFirst) => [condition, `not(${condition})`, isFirst];
const either = 'any(feature = "off", feature = "inner")';
const conditions = {
  on: not('feature = "on"', true),
  off: not('feature = "off"', false),
  notOn: ['not(feature = "on")', 'feature = "on"', false],
  notOff: ['not(feature = "off")', 'feature = "off"', true],
  inner: not('feature = "inner"', true),
  any: not(either, true),
  all: not(`all(unix, not(${either}))`, false),
};
/**
 * What two builds declare differently. `A` and `B` stand for their conditions, `a` and `b` for the number of each. `$` marks
 * the use, `$a` and `$b` the declarations that it has in the two builds.
 */
const modules = "mod fast { pub fn $a pick() -> i32 { a } }\nmod slow { pub fn $b pick() -> i32 { b } }";
const shelves = `struct First;
impl First { fn $a pick(&self) -> i32 { a } }
struct Second;
impl Second { fn $b pick(&self) -> i32 { b } }`;
const shown = (code) => `fn shown() -> i32 { ${code} }`;
const files = {
  "src/fast.rs": "pub fn $a pick() -> i32 { a }\n",
  "src/slow.rs": "pub fn $b pick() -> i32 { b }\n",
};
const variants = {
  function: { text: `A fn $a pick() -> i32 { a }\nB fn $b pick() -> i32 { b }\n${shown("$ pick()")}` },
  constant: { text: `A const $a PICK: i32 = a;\nB const $b PICK: i32 = b;\n${shown("$ PICK")}` },
  letAlone: { text: shown("A let $a value = a; B let $b value = b; $ value") },
  letAgain: {
    text: shown(
      "let value = 1; A let $a value = { let more = value; more + a - 1 }; let one = 1; B let $b value = value + b - 1; $ value * one",
    ),
  },
  letOnce: {
    text: `fn over($b value: i32) -> i32 { A let $a value = value + a - b; $ value }\n${shown("over(b)")}`,
  },
  receiver: { text: `${shelves}\n${shown("A let shelf = First; B let shelf = Second; shelf.$ pick()")}` },
  import: { text: `${modules}\nA use fast::pick;\nB use slow::pick;\n${shown("$ pick()")}` },
  importInside: { text: `${modules}\n${shown("A use fast::pick; B use slow::pick; $ pick()")}` },
  importAlias: { text: `${modules}\nA use fast as chosen;\nB use slow as chosen;\n${shown("chosen::$ pick()")}` },
  importAll: { text: `${modules}\nA use fast::*;\nB use slow::*;\n${shown("$ pick()")}` },
  module: {
    text: `A mod chosen { pub fn $a pick() -> i32 { a } }\nB mod chosen { pub fn $b pick() -> i32 { b } }\n${shown("chosen::$ pick()")}`,
  },
  moduleFile: { text: `A mod fast;\nA use fast::pick;\nB mod slow;\nB use slow::pick;\n${shown("$ pick()")}`, files },
  modulePath: {
    text: `A #[path = "fast.rs"] mod chosen;\nB #[path = "slow.rs"] mod chosen;\n${shown("chosen::$ pick()")}`,
    files,
  },
  type: {
    text: `${shelves}\nA type Kind = First;\nB type Kind = Second;\nfn of(kind: Kind) -> i32 { kind.$ pick() }\n${shown("A let kind = First; B let kind = Second; of(kind)")}`,
  },
  field: {
    text: `struct Shelf { A $a item: i32, B $b item: i64 }\n${shown("let shelf = Shelf { item: 7 }; shelf.$ item as i32")}`,
  },
  method: {
    text: `struct Shelf;\nimpl Shelf { A fn $a pick(&self) -> i32 { a } B fn $b pick(&self) -> i32 { b } }\n${shown("Shelf.$ pick()")}`,
  },
  block: {
    text: `struct Shelf;\nA impl Shelf { fn $a pick(&self) -> i32 { a } }\nB impl Shelf { fn $b pick(&self) -> i32 { b } }\n${shown("Shelf.$ pick()")}`,
  },
  trait: {
    text: `trait Pick { fn pick(&self) -> i32; }\nstruct Shelf;\nA impl Pick for Shelf { fn $a pick(&self) -> i32 { a } }\nB impl Pick for Shelf { fn $b pick(&self) -> i32 { b } }\n${shown("Shelf.$ pick()")}`,
  },
};

/**
 * Programs whose usual build prints 7. The declaration behind the comment `7` is the one that is used behind `use`.
 * @returns {Generator<{ id: string, files: Record<string, string>, names: string[], runner: string, prints: string }>}
 */
export function* rustVariants() {
  for (const [form, { text, files: others = {} }] of Object.entries(variants)) {
    for (const [name, [first, second, isFirst]] of Object.entries(conditions)) {
      const [a, b] = isFirst ? ["7", "8"] : ["8", "7"];
      const values = {
        A: `#[cfg(${first})]`,
        B: `#[cfg(${second})]`,
        a,
        b,
        "$ ": "/*use*/",
        "$a ": `/*${a}*/`,
        "$b ": `/*${b}*/`,
      };
      const written = (source) => source.replaceAll(/\$[ab]? |\b[ABab]\b/g, (word) => values[word]);
      const main = `${text}\nfn main() {\n    println!("{}:3", shown());\n}\n`;
      const sources = Object.entries({ "src/main.rs": main, ...others }).map(([file, source]) => [
        file,
        written(source),
      ]);
      yield {
        id: `${form}-${name}`,
        files: { "Cargo.toml": FEATURES, ...Object.fromEntries(sources) },
        names: ["changed", "pick", "value"],
        runner: "main",
        prints: "7:3",
      };
    }
  }
}

/**
 * What one name can be at once, because Rust looks for types, values and macros in a space each. `#` stands before the
 * name where it is declared, `@` where it is used, and the use gives `N`. The last three have a name that every module
 * has from the standard library.
 */
const kinds = {
  module: { space: "type", item: "pub mod # NAME { pub fn deep() -> i32 { N } }", use: "@ NAME::deep()" },
  type: {
    space: "type",
    item: "#[allow(non_camel_case_types)] pub struct # NAME {}\nimpl NAME { pub fn deep() -> i32 { N } }",
    use: "@ NAME::deep()",
  },
  function: { space: "value", item: "pub fn # NAME() -> i32 { N }", use: "@ NAME()" },
  constant: { space: "value", item: "#[allow(non_upper_case_globals)] pub const # NAME: i32 = N;", use: "@ NAME" },
  macro: { space: "macro", top: "macro_rules! # NAME { () => { N } }", use: "@ NAME!()" },
  libraryType: { space: "type", name: "String", use: "(@ String::new().len() as i32 + N)" },
  libraryValue: { space: "value", name: "drop", use: "{ @ drop(0); N }" },
  libraryMacro: { space: "macro", name: "vec", use: "@ vec![N][0]" },
};
/** How two items of a name reach a module: what stands around it, which items it has itself, and what it imports. */
const together = {
  own: () => ["", "ONE\nTWO", ""],
  glob: () => ["mod kit {\nONE\nTWO\n}", "", "use super::kit::*;"],
  import: () => ["mod kit {\nONE\nTWO\n}", "", "use super::kit::NAME;"],
  again: () => ["mod kit {\nONE\nTWO\n}\nmod hub { pub use super::kit::NAME; }", "", "use super::hub::NAME;"],
  againAll: () => ["mod kit {\nONE\nTWO\n}\nmod hub { pub use super::kit::*; }", "", "use super::hub::*;"],
};
const apart = {
  importFirst: () => ["mod kit {\nONE\n}", "TWO", "use super::kit::NAME;"],
  importSecond: () => ["mod kit {\nTWO\n}", "ONE", "use super::kit::NAME;"],
  globFirst: () => ["mod kit {\nONE\n}", "TWO", "use super::kit::*;"],
  globSecond: () => ["mod kit {\nTWO\n}", "ONE", "use super::kit::*;"],
  imports: () => ["mod one {\nONE\n}\nmod two {\nTWO\n}", "", "use super::one::NAME;\nuse super::two::NAME;"],
  globs: () => ["mod one {\nONE\n}\nmod two {\nTWO\n}", "", "use super::one::*;\nuse super::two::*;"],
};
/** Where the uses stand: in the module, in one below it, or in a function that has the imports itself. */
const places = {
  here: (items, imports, code) => `mod user {\n${imports}\n${items}\npub fn shown() -> (i32, i32) { ${code} }\n}`,
  below: (items, imports, code) =>
    `mod user {\n${imports}\n${items}\npub mod below {\nuse super::*;\npub fn shown() -> (i32, i32) { ${code} }\n}\npub use below::shown;\n}`,
  inside: (items, imports, code) => `mod user {\n${items}\npub fn shown() -> (i32, i32) {\n${imports}\n${code} }\n}`,
};
const codes = {
  plain: "(FIRST, SECOND)",
  argument:
    'assert_eq!(FIRST, 7); assert!(SECOND == 3); let shown = format!("{}{}", FIRST, SECOND); (FIRST, shown.len() as i32 + 1)',
};

/** Programs that print 7 and 3, which two items of one name give. `/*A*\/` and `/*B*\/` stand before the items, `/*a*\/` and `/*b*\/` before the uses. */
export function* rustNames() {
  let turn = 0;
  const pairs = Object.entries(kinds).flatMap((one) => Object.entries(kinds).map((two) => [one, two]));
  for (const [[first, one], [second, two]] of pairs) {
    const isRepeated = Object.keys(kinds).indexOf(first) >= Object.keys(kinds).indexOf(second);
    if (one.space === two.space || isRepeated || (one.name && two.name)) continue;
    const name = one.name ?? two.name ?? "pick";
    const written = (text, [N, mark, use]) =>
      text.replaceAll("# ", `/*${mark}*/`).replaceAll("@ ", `/*${use}*/`).replaceAll(/\bN\b/g, N);
    const [ONE, FIRST] = [one.item ?? "", one.use].map((text) => written(text, ["7", "A", "a"]));
    const [TWO, SECOND] = [two.item ?? "", two.use].map((text) => written(text, ["3", "B", "b"]));
    const tops = [written(one.top ?? "", ["7", "A", "a"]), written(two.top ?? "", ["3", "B", "b"])];
    let ways = one.item && two.item ? { ...together, ...apart } : together;
    if (!one.item && !two.item) ways = { own: together.own };
    for (const [way, make] of Object.entries(ways)) {
      const [around, items, imports] = make();
      const place = Object.keys(places)[turn % 3];
      const code = Object.keys(codes)[Math.floor(turn / 3) % 2];
      turn += 1;
      const user = places[place](items, imports, codes[code]);
      const values = { ONE, TWO, FIRST, SECOND };
      const main = `${tops.join("\n")}\n${around}\n${user}\nfn main() { let shown = user::shown(); println!("{}:{}", shown.0, shown.1); }\n`;
      yield {
        id: `${first}-${second}-${way}-${place}-${code}`,
        files: {
          "Cargo.toml": MANIFEST,
          "src/main.rs": main
            .replaceAll(/\b(?:ONE|TWO|FIRST|SECOND)\b/g, (word) => values[word])
            .replaceAll("NAME", name),
        },
        names: ["changed", "deep"],
        runner: "main",
        prints: "7:3",
      };
    }
  }
}

export function* rustPrograms() {
  for (const [holder, setup] of Object.entries(holders)) {
    for (const [use, expression] of Object.entries(uses)) {
      yield {
        id: `${holder}-${use}`,
        files: {
          "Cargo.toml": MANIFEST,
          "src/main.rs": `${declarations}fn main() {
    let decoy = Decoy { item: 3 };
    ${setup}
    println!("{}:{}", ${expression}, decoy.read());
}
`,
        },
        names: ["changed", "item", "other"],
        runner: "main",
        prints: "7:3",
      };
    }
  }
}

export function checkRust(programs) {
  const actual = new Set(programs.map(({ id }) => id));
  for (const { id } of allRustPrograms()) {
    if (!actual.delete(id)) throw new Error(`No runnable Rust program for ${id}`);
  }
  if (actual.size || new Set(programs.map(({ id }) => id)).size !== programs.length) {
    throw new Error("Rust combinations contain unexpected or repeated forms");
  }
}

export function* allRustPrograms() {
  yield* rustPrograms();
  yield* rustVariants();
  yield* rustNames();
}

const BATCH = 24;
const MARK = "@@codegraph-rust-case:";

function runtimeBatch(programs, { start, end }) {
  // The features change nothing for a program that asks for none.
  const files = { "Cargo.toml": FEATURES };
  const cases = [];
  for (let i = start; i < end; i++) {
    // Each program has a folder, in which an included file finds its modules.
    for (const [file, text] of Object.entries(programs[i].files)) {
      if (file.startsWith("src/")) files[`src/case_${i}/${file.slice("src/".length)}`] = text;
    }
    cases.push(`case_${i}`);
  }
  const modules = cases.map((name) => `mod ${name} { include!("${name}/main.rs"); pub(super) fn run() { main(); } }`);
  files["src/main.rs"] = `${modules.join("\n")}
fn main() {
    let cases: &[fn()] = &[${cases.map((name) => `${name}::run`).join(", ")}];
    for (i, run) in cases.iter().enumerate() {
        println!("${MARK}{}:start", i);
        let status = if std::panic::catch_unwind(run).is_ok() { "ok" } else { "panic" };
        println!("${MARK}{}:{}", i, status);
    }
}
`;
  return projectInput({ id: `runtime-${start}-${end}`, files });
}

function outputs(text, count) {
  const parts = text.split(new RegExp(`^${MARK}(\\d+):(start|ok|panic)$`, "m"));
  if (parts.length !== 6 * count + 1) throw new Error("Broken Rust runtime result envelope");
  return Array.from({ length: count }, (_, i) => {
    const [start, begin, output, end, status, spacer] = parts.slice(1 + i * 6, 7 + i * 6);
    if (Number(start) !== i || start !== end || begin !== "start" || spacer.trim()) {
      throw new Error("Rust runtime results are out of order");
    }
    return status === "ok" ? output.replace(/^\n|\n+$/g, "") : undefined;
  });
}

export async function runRust(programs) {
  const result = Array(programs.length);
  let batches = [];
  for (let start = 0; start < programs.length; start += BATCH) {
    batches.push({ start, end: Math.min(programs.length, start + BATCH) });
  }
  while (batches.length) {
    const retry = [];
    for (let i = 0; i < batches.length; i += 16) {
      const current = batches.slice(i, i + 16);
      const answer = await runJudge(
        "runtime",
        current.map((range) => runtimeBatch(programs, range)),
      );
      for (const [n, { start, end }] of current.entries()) {
        const printed = answer.result[n];
        if (printed === null) {
          if (end - start === 1) continue;
          const middle = start + Math.floor((end - start) / 2);
          retry.push({ start, end: middle }, { start: middle, end });
          continue;
        }
        const each = outputs(printed, end - start);
        for (const [j, output] of each.entries()) result[start + j] = output;
      }
    }
    batches = retry;
  }
  return result;
}
