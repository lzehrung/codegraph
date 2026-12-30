// Every expression is a usize. Keep the question on the same declaration as the expression
// moves into a closure, an arm, a type argument or one of the other syntactic contexts.
import { MANIFEST } from "../rust/projects.mjs";

const items = {
  constant: ["pub const /*#x*/LIMIT: usize = 2;", "LIMIT", "N", true],
  static: ["pub static /*#x*/SCALE: usize = 2;", "SCALE", "N"],
  function: ["pub const fn /*#x*/size() -> usize { 2 }", "size", "N()", true],
  unit: ["pub struct /*#x*/Unit;", "Unit", "std::mem::size_of_val(&N)", true],
  module: ["pub mod /*#x*/sizes { pub const VALUE: usize = 2; }", "sizes", "N::VALUE", true],
  macro: ["#[macro_export] macro_rules! /*#x*/size { () => { 2usize } }", "size", "N!()", true],
  variant: ["pub enum Kind { /*#x*/Small }", "Kind", "N::/*@x*/Small as usize", true],
  method: ["pub struct Row; impl Row { pub const fn /*#x*/size(self) -> usize { 2 } }", "Row", "N./*@x*/size()", true],
  field: ["pub struct Row { pub /*#x*/size: usize }", "Row", "(N { /*@x*/size: 2 })./*@x*/size", true],
  trait: [
    "pub trait Size { const /*#x*/LIMIT: usize = 2; } impl Size for u8 {}",
    "Size",
    "<u8 as N>::/*@x*/LIMIT",
    true,
  ],
};

function places(value, constant) {
  return [
    "let _value = V;",
    "drop(V);",
    "let _ = match 0 { n if n == V => 1, _ => 0 };",
    "let _ = 0..V;",
    "let _ = || V;",
    "let _ = async { V };",
    "let _ = match true { true => V, false => 0 };",
    "let Some(_) = Some(V) else { return };",
    "assert!(V < 3usize);",
    ...(constant ? ["let _ = [0; V];", "let _ = [0u8; 3].get(..V);", "let _ = Buffer::<{ V }>;"] : []),
  ]
    .map((line) => line.replace("V", value))
    .join("\n");
}

/** The marks in these programs are also the inputs to the navigation and rename tests. */
export function* rustPlaces() {
  for (const [kind, [decl, name, use, constant]] of Object.entries(items)) {
    const direct = decl.includes("/*#x*/" + name);
    for (const way of ["own", "crate", "path", "use", "as", "star"]) {
      const local = way === "own" || way === "crate";
      const prefix = { crate: "crate::", path: "probe::" }[way] ?? "";
      const marked = direct ? "/*@x*/" + name : name;
      const imported = way === "as" ? marked + " as Other" : marked;
      const imports = {
        use: "use probe::" + imported + ";",
        as: "use probe::" + imported + ";",
        star: "use probe::*;",
      };
      const head = way === "as" ? "Other" : prefix + marked;
      const expr = use.replace("N", head);
      const source = [
        local ? decl : (imports[way] ?? ""),
        "struct Buffer<const K: usize>;",
        "fn main() {",
        places(expr, constant),
        "}",
        "",
      ].join("\n");
      const files = { "Cargo.toml": MANIFEST, "src/main.rs": source };
      if (!local) files["src/lib.rs"] = decl + "\n";
      yield { id: kind + "-" + way, files };
    }
  }
  const own = {
    local: "fn run() { let /*#x*/count = 2usize;",
    parameter: "fn run(/*#x*/count: usize) {",
    generic: "fn run<const /*#x*/K: usize>() {",
    associated: "struct Row; impl Row { const /*#x*/LIMIT: usize = 2; fn run() {",
    receiver: "struct Row { /*#x*/count: usize } impl Row { fn run(&self) {",
  };
  for (const [kind, intro] of Object.entries(own)) {
    const value =
      { associated: "Self::/*@x*/LIMIT", receiver: "self./*@x*/count", generic: "/*@x*/K" }[kind] ?? "/*@x*/count";
    const lines = ["struct Buffer<const N: usize>;", intro, places(value, kind === "associated" || kind === "generic")];
    if (kind === "local" || kind === "parameter") {
      lines.push("struct Size { count: usize }", "let _ = Size { /*@x*/count };", 'println!("{count}");');
    }
    lines.push(intro.includes("impl") ? "} }" : "}", "");
    yield { id: kind, files: { "Cargo.toml": MANIFEST, "src/lib.rs": lines.join("\n") } };
  }

  // Names in positions where an arbitrary expression cannot stand.
  for (const [id, body] of Object.entries({
    lifetime: "fn pick</*#x*/'a>(s: &/*@x*/'a str) -> &/*@x*/'a str where &/*@x*/'a str: Copy { s }",
    label: "fn go() { /*#x*/'items: loop { if true { break /*@x*/'items; } continue /*@x*/'items; } }",
    type: "fn pick</*#x*/T>(value: /*@x*/T) -> /*@x*/T where /*@x*/T: Copy { value }",
    traitType: "trait Get { type /*#x*/Item; fn get(&self) -> Self::/*@x*/Item; }",
    selfType: "struct /*#x*/Row; impl /*@x*/Row { fn new() -> Self { Self } }",
    pattern: "const /*#x*/LIMIT: usize = 2; fn go(value: usize) -> bool { matches!(value, 0..=/*@x*/LIMIT) }",
    variantPattern: "enum E { /*#x*/Small, Big } fn go(value: E) { if let E::/*@x*/Small = value {} }",
    shorthand: "struct Row { /*#x*/size: usize } fn go(row: Row) -> usize { let Row { /*@x*/size } = row; size }",
    attr: 'macro_rules! /*#x*/title { () => { "Title" } }\n#[doc = /*@x*/title!()] pub struct Widget;',
    doc: "/// See [crate::size].\npub fn run() {}\npub fn /*#x*/size() {}",
    capture: 'const /*#x*/LIMIT: usize = 2; fn go() { println!("{LIMIT}"); }',
    custom: "macro_rules! call { ($e:expr) => { $e } } fn /*#x*/size() {} fn go() { call!(/*@x*/size()); }",
  })) {
    yield { id, files: { "Cargo.toml": MANIFEST, "src/lib.rs": body + "\n" } };
  }
}
