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
  for (const holder of Object.keys(holders)) {
    for (const use of Object.keys(uses)) {
      const id = `${holder}-${use}`;
      if (!actual.delete(id)) throw new Error(`No runnable Rust program for ${id}`);
    }
  }
  if (actual.size || new Set(programs.map(({ id }) => id)).size !== programs.length) {
    throw new Error("Rust combinations contain unexpected or repeated forms");
  }
}

const BATCH = 24;
const MARK = "@@codegraph-rust-case:";

function runtimeBatch(programs, { start, end }) {
  const files = { "Cargo.toml": MANIFEST };
  const modules = [];
  const cases = [];
  for (let i = start; i < end; i++) {
    const main = programs[i].files["src/main.rs"];
    if (Object.keys(programs[i].files).length !== 2 || typeof main !== "string") {
      throw new Error("Rust combination runner requires a standalone generated program");
    }
    const module = `case_${i}`;
    const file = `${module}.rs`;
    files[`src/${file}`] = main;
    modules.push(`mod ${module} { include!("${file}"); pub(super) fn run() { main(); } }`);
    cases.push(`${module}::run`);
  }
  files["src/main.rs"] = `${modules.join("\n")}
fn main() {
    let cases: &[fn()] = &[${cases.join(", ")}];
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
