//! What a task costs in counted steps: exact numbers for a few edits, and how the numbers grow with a project.

use std::collections::BTreeSet;

use super::support::{file_id, Fixture};
use crate::engine::answers::{graph, references, Declared, EdgeLabel, Extent, Purpose};
use crate::engine::arena::Id;
use crate::engine::facts::Flags;
use crate::engine::work::{counted, Counts, Work};

type Files = Vec<(String, String)>;

struct Shape {
    name: &'static str,
    /// The file that is edited and asked about.
    edited: &'static str,
    /// A project of a size.
    files: fn(usize) -> Files,
    /// The work that grows faster than the project, by task. Nothing else may, and what no longer does must go.
    faster: &'static [(&'static str, Work)],
}

const TASKS: [&str; 8] =
    ["build", "resolve", "same files", "a comment", "resolve again", "a new name", "references", "rename"];

fn many(count: usize, text: impl Fn(usize) -> String) -> String {
    (0..count).map(text).collect()
}

fn each(count: usize, file: impl Fn(usize) -> (String, String)) -> impl Iterator<Item = (String, String)> {
    (0..count).map(file)
}

fn file(path: &str, text: impl Into<String>) -> (String, String) {
    (path.into(), text.into())
}

const SHAPES: [Shape; 54] = [
    Shape {
        name: "SQL: migrations that replace one function, and a call for each",
        edited: "1_a.sql",
        files: |n| {
            let body = |at| format!("$$ begin return p + {at}; end $$");
            let make = |at| format!("create or replace function f(p int) returns int language plpgsql as {};\n", body(at));
            let call = |at| (format!("q{at}.sql"), "select f(1);\n".to_string());
            each(n, |at| (format!("{}_a.sql", at + 1), make(at))).chain(each(n, call)).collect()
        },
        // Each call looks at every version of the function.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen)],
    },
    Shape {
        name: "SQL: a body with many variables and queries",
        edited: "2_b.sql",
        files: |n| {
            let (vars, steps) = (many(n, |at| format!("v{at} int;\n")), many(n, |at| format!("select id into v{at} from a where id = p;\n")));
            let body = format!("create function f(p int) returns int language plpgsql as $$ declare {vars}begin\n{steps}return p;\nend $$;\n");
            vec![file("1_a.sql", "create table a (id int);\n"), file("2_b.sql", body)]
        },
        faster: &[],
    },
    Shape {
        name: "SQL: migrations of one table, and a query for each",
        edited: "1_a.sql",
        files: |n| {
            let add = |at| format!("alter table bills add column c{at} int;\n");
            let ask = |at| (format!("q{at}.sql"), format!("select b.c{at}, id from bills b;\n"));
            let first = file("1_a.sql", "create table bills (id int);\n");
            std::iter::once(first).chain(each(n, |at| (format!("{}_b.sql", at + 2), add(at)))).chain(each(n, ask)).collect()
        },
        faster: &[],
    },
    Shape {
        name: "SQL: statements that follow each other",
        edited: "1_a.sql",
        files: |n| {
            let one = |at| format!("create table t{at} (id int);\nselect t.id from t{at} t;\ndrop table t{at};\ncreate table t{at} (id int);\n");
            vec![file("1_a.sql", many(n, one))]
        },
        faster: &[],
    },
    Shape {
        name: "Terraform: each module with a file of values",
        edited: "m1/main.tf",
        files: |n| {
            let module =
                |at| (format!("m{at}/main.tf"), "variable \"size\" {}\nlocals {\n  own = var.size\n}\n".into());
            let values = |at| (format!("m{at}/a.tfvars"), format!("size = {at}\ngone = {at}\n"));
            each(n, module).chain(each(n, values)).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Terraform: calls of one module as a whole value",
        edited: "m1/main.tf",
        files: |n| {
            let text = "module \"box\" {\n  source = \"../box\"\n}\noutput \"all\" {\n  value = [module.box, module.box.size]\n}\n";
            let calls = each(n, |at| (format!("m{at}/main.tf"), text.into()));
            calls.chain([file("box/main.tf", "output \"size\" {\n  value = 1\n}\n")]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Terraform: modules in a row",
        edited: "m1/main.tf",
        files: |n| {
            let text = |at: usize| {
                let call = format!("module \"next\" {{\n  source = \"../m{}\"\n  size = var.size\n}}\n", at + 1);
                let own = format!("locals {{\n  l{at} = module.next.size\n}}\n");
                format!("variable \"size\" {{}}\noutput \"size\" {{\n  value = local.l{at}\n}}\n{call}{own}")
            };
            each(n, |at| (format!("m{at}/main.tf"), text(at))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Terraform: one folder with many files",
        edited: "f1.tf",
        files: |n| {
            let text = |at| {
                format!("variable \"v{at}\" {{}}\nlocals {{\n  l{at} = [var.v{}, var.v0, var.gone]\n}}\n", (at + 1) % n)
            };
            each(n, |at| (format!("f{at}.tf"), text(at))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: classes below each other",
        edited: "a1.rb",
        files: |n| {
            let text = |at: usize| {
                let base = if at == 0 { String::new() } else { format!(" < A{}", at - 1) };
                format!("class A{at}{base}\n  L{at} = 1\n  def go = [@far, L{at}, L0, A{at}, GONE]\nend\n")
            };
            each(n, |at| (format!("a{at}.rb"), text(at))).collect()
        },
        // Each class asks all of those above it.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen), ("resolve", Work::PlacesAsked)],
    },
    Shape {
        name: "Ruby: a module that every file opens",
        edited: "a1.rb",
        files: |n| {
            let next = |at| (at + 1) % n;
            let text = |at| {
                format!("module Kit\n  class A{at}\n    def go = [A{0}, Kit::A{0}, Kit, TOP]\n  end\nend\n", next(at))
            };
            each(n, |at| (format!("a{at}.rb"), text(at))).chain([file("top.rb", "TOP = 1\n")]).collect()
        },
        // Each file that opens the module is a part of the answer.
        faster: &[("resolve", Work::RowsSeen)],
    },
    Shape {
        name: "Ruby: a class that includes many modules",
        edited: "a.rb",
        files: |n| {
            let modules = many(12 * n, |at| format!("module I{at}; K{at} = 1; end\n"));
            let includes = many(12 * n, |at| format!("  include I{at}\n"));
            vec![file("a.rb", format!("{modules}class Kit\n{includes}  K0\nend\n"))]
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: many classes below one",
        edited: "base.rb",
        files: |n| {
            let base = "class Base\n  def go = [run, stop, @kept]\n  def stop = 1\nend\n";
            let below = |at| format!("class A{at} < Base\n  def run = stop\n  def mine = run\nend\n");
            each(n, |at| (format!("a{at}.rb"), below(at))).chain([file("base.rb", base)]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: values that come from each other",
        edited: "a.rb",
        files: |n| {
            let methods = many(n, |at| format!("  def m{}(x) = @v{at} = x ? m{at}(x) : @v{}\n", at + 1, at / 2));
            let variables = many(n, |at| format!("v{} = v{at}.twin || Row.new\n", at + 1));
            let calls = many(n, |at| format!("v{at}.m{at}(v{at}).m0\n"));
            vec![file("a.rb", format!("class Row\n  def twin = self\n  def m0(x) = Row.new\n{methods}end\nv0 = Row.new\n{variables}{calls}"))]
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: a variable that every class below writes",
        edited: "base.rb",
        files: |n| {
            let base = "class Base\n  def go = @row.go\n  def self.make = new\nend\n";
            let below =
                |at| format!("class A{at} < Base\n  def initialize = @row = A{at}.make\n  def run = @row.run\nend\n");
            each(n, |at| (format!("a{at}.rb"), below(at))).chain([file("base.rb", base)]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: groups of tests in each other",
        edited: "a.rb",
        files: |n| {
            let group = |at| format!("describe 'a{at}' do\nlet(:x{at}) {{ x0 }}\nit {{ x{at} }}\n");
            vec![file("a.rb", format!("{}{}", many(n, group), "end\n".repeat(n)))]
        },
        // A name is looked for in one group after the other.
        faster: &[
            ("resolve", Work::TableReads),
            ("resolve", Work::RowsSeen),
            ("resolve again", Work::TableReads),
            ("resolve again", Work::RowsSeen),
        ],
    },
    Shape {
        name: "Ruby: groups of tests beside each other",
        edited: "a1.rb",
        files: |n| {
            let text = |at| format!("describe 'a{at}' do\nlet(:one) {{ two }}\nlet(:two) {{ 1 }}\nit {{ one }}\nend\n");
            each(n, |at| (format!("a{at}.rb"), text(at))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Ruby: one large file",
        edited: "a.rb",
        files: |n| {
            let method =
                |at| format!("  def f{at}(a, b: a)\n    c = @c{at} = b\n    a.each {{ |a| c += a }}\n    c\n  end\n");
            vec![file("a.rb", format!("class Kit\n{}end\n", many(n, method)))]
        },
        faster: &[],
    },
    Shape {
        name: "Kotlin: names from a package across a star import",
        edited: "Item1.kt",
        files: |n| {
            let types = each(n, |at| (format!("Item{at}.kt"), format!("package lib\nclass Item{at}\n")));
            let calls = many(n, |at| format!("fun get{at}(x: Item{at}) = x\n"));
            types.chain([file("Use.kt", format!("package app\nimport lib.*\n{calls}"))]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Python: names and then imports of all names",
        edited: "main.py",
        files: |n| {
            let names = many(n, |at| format!("name{at} = {at}\n"));
            let stars = many(n, |at| format!("from m{at} import *\n"));
            let uses = many(n, |at| format!("print(name{at})\n"));
            each(n, |at| (format!("m{at}.py"), format!("other{at} = 1\n")))
                .chain([file("main.py", format!("{names}{stars}{uses}"))])
                .collect()
        },
        // Each name can come from each of the modules.
        faster: &[
            ("resolve", Work::TableReads),
            ("resolve", Work::RowsSeen),
            ("resolve again", Work::TableReads),
            ("resolve again", Work::RowsSeen),
        ],
    },
    Shape {
        name: "Python: lists of names made of two others",
        edited: "a1.py",
        files: |n| {
            let two = |at: usize| {
                let from = |side| format!("import {side}{} as {side}\n", at.max(1) - 1);
                format!("{}{}__all__ = a.__all__ + b.__all__\ndef f{at}(): pass\nf{at}()\n", from("a"), from("b"))
            };
            let text = |at| if at == 0 { "__all__ = []\ndef f0(): pass\nf0()\n".into() } else { two(at) };
            let sides = |side: &'static str| each(n, move |at| (format!("{side}{at}.py"), text(at)));
            sides("a")
                .chain(sides("b"))
                .chain([file("main.py", format!("from a{} import *\nprint(0)\n", n - 1))])
                .collect()
        },
        faster: &[],
    },
    Shape {
        name: "Go: files of one package",
        edited: "f1.go",
        files: |n| {
            let call = |at| format!("package kit\n\nfunc F{at}() int {{ return F{}() + len(\"\") }}\n", (at + 1) % n);
            each(n, |at| (format!("f{at}.go"), call(at))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Go: packages",
        edited: "p1/f.go",
        files: |n| {
            let call =
                |at, next| format!("package p{at}\n\nimport \"m/p{next}\"\n\nfunc F{at}() {{ p{next}.F{next}() }}\n");
            each(n, |at| (format!("p{at}/f.go"), call(at, (at + 1) % n)))
                .chain([file("go.mod", "module m\n")])
                .collect()
        },
        faster: &[],
    },
    Shape {
        name: "Go: one large file",
        edited: "a.go",
        files: |n| {
            let calls = many(n, |at| format!("func F{at}() {{ F{}() }}\n", at * 7 % n));
            vec![file("a.go", format!("package kit\n\n{calls}"))]
        },
        faster: &[],
    },
    Shape {
        name: "Go: one method name in every type",
        edited: "a.go",
        files: |n| {
            let types = many(n, |at| format!("type T{at} struct{{}}\n\nfunc (t T{at}) Run() {{ t.Run() }}\n"));
            vec![file("a.go", format!("package kit\n\n{types}"))]
        },
        faster: &[],
    },
    Shape {
        name: "Go: types in a row",
        edited: "a.go",
        files: |n| {
            let link =
                |at, next| format!("type T{at} struct {{ T{next} }}\n\nfunc (t T{at}) M{at}() {{ t.M{next}() }}\n");
            let last = format!("type T{n} struct{{}}\n\nfunc (t T{n}) M{n}() {{}}\n");
            vec![file("a.go", format!("package kit\n\n{}{last}", many(n, |at| link(at, at + 1))))]
        },
        faster: &[],
    },
    Shape {
        name: "Go: imports of one file",
        edited: "main.go",
        files: |n| {
            let imports = many(n, |at| format!("\t\"m/p{at}\"\n"));
            let calls = many(n, |at| format!("func F{at}() {{ p{at}.Run(); len(\"\") }}\n"));
            let main = file("main.go", format!("package main\n\nimport (\n{imports})\n\n{calls}"));
            let package = |at| (format!("p{at}/f.go"), format!("package p{at}\n\nfunc Run() {{}}\n"));
            each(n, package).chain([main, file("go.mod", "module m\n")]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "Go: one name for each build, and its users",
        edited: "u1.go",
        files: |n| {
            let pad = |at| (format!("f{at}.go"), format!("//go:build t{at}\n\npackage kit\n\nfunc Pad() {{}}\n"));
            let user = |at| (format!("u{at}.go"), format!("package kit\n\nfunc Use{at}() {{ Pad() }}\n"));
            each(n, pad).chain(each(n, user)).collect()
        },
        // Each use looks at the conditions of every declaration.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen)],
    },
    Shape {
        name: "TypeScript: small modules",
        edited: "f1.ts",
        files: |n| {
            let call =
                |at, next| format!("import {{ f{next} }} from './f{next}'\nexport function f{at}() {{ f{next}() }}\n");
            each(n, |at| (format!("f{at}.ts"), call(at, (at + 1) % n))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: one large file",
        edited: "a.ts",
        files: |n| vec![file("a.ts", many(n, |at| format!("export function f{at}() {{ f{}() }}\n", at * 7 % n)))],
        faster: &[],
    },
    Shape {
        name: "TypeScript: one name in every file",
        edited: "f1.ts",
        files: |n| each(n, |at| (format!("f{at}.ts"), format!("export const pad = {at}\npad\n"))).collect(),
        faster: &[],
    },
    Shape {
        name: "TypeScript: parts of one interface",
        edited: "a.ts",
        files: |n| {
            let part = |at| format!("interface B{at} {{}}\nexport interface Pad extends B{at} {{ a{at}: 1 }}\n");
            vec![file("a.ts", many(n, part)), file("b.ts", "import { Pad } from './a'\nlet pad: Pad\npad.a1\n")]
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: a type and a value for each name",
        edited: "b.ts",
        files: |n| {
            let both = many(n, |at| format!("export const K{at} = 1\nexport type K{at} = 1\n"));
            let names = many(n, |at| format!("K{at}, "));
            vec![file("a.ts", both), file("b.ts", format!("import {{ {names} }} from './a'\nexport {{ {names} }}\n"))]
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: one global name, and its users",
        edited: "u1.ts",
        files: |n| {
            let script = |at| (format!("f{at}.ts"), format!("interface Pad {{ a{at}: 1 }}\nlet x{at}: Pad\n"));
            let user = |at| (format!("u{at}.ts"), "export let pad: Pad\n".into());
            each(n, script).chain(each(n, user)).collect()
        },
        // Each use reads every declaration, although two of them settle that nobody knows which is meant.
        faster: &[("resolve", Work::RowsSeen)],
    },
    Shape {
        name: "TypeScript: importers of one module",
        edited: "kit.ts",
        files: |n| {
            let user = |at| (format!("u{at}.ts"), format!("import {{ run }} from './kit'\nrun({at})\n"));
            each(n, user).chain([file("kit.ts", "export function run(a: number) {}\n")]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: a chain of modules",
        edited: "f0.ts",
        files: |n| {
            let link = |at| (format!("f{}.ts", at + 1), format!("export {{ run }} from './f{at}'\n"));
            each(n - 1, link).chain([file("f0.ts", "export function run() {}\n")]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: a chain of modules that pass on everything",
        edited: "f0.ts",
        files: |n| {
            let text = |at| {
                format!("export * from './f{}'\nexport const k{at} = 1\nimport {{ k0 }} from './f{at}'\nk0\n", at - 1)
            };
            each(n - 1, |at| (format!("f{}.ts", at + 1), text(at + 1)))
                .chain([file("f0.ts", "export const k0 = 1\n")])
                .collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: a circle of modules",
        edited: "f1.ts",
        files: |n| {
            let text = |at: usize| {
                format!(
                    "export * from './f{}'\nexport const k{at} = 1\nimport {{ k{} }} from './f{at}'\nk{}\n",
                    (at + 1) % n,
                    at / 2,
                    at / 2
                )
            };
            each(n, |at| (format!("f{at}.ts"), text(at))).collect()
        },
        // Each module asks for a name of its own that stands half a circle away.
        faster: &[("resolve", Work::ClausesSeen)],
    },
    Shape {
        name: "TypeScript: one name behind every star",
        edited: "u1.ts",
        files: |n| {
            let module = |at| (format!("f{at}.ts"), "export const pad = 1\n".into());
            let user = |at| (format!("u{at}.ts"), "import { pad } from './index'\npad\n".into());
            let index = file("index.ts", many(n, |at| format!("export * from './f{at}'\n")));
            each(n, module).chain(each(n, user)).chain([index]).collect()
        },
        // Two of them settle that nobody knows which value is meant, but each could be the only one with a type.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen)],
    },
    Shape {
        name: "TypeScript: a module that names many defaults",
        edited: "u1.ts",
        files: |n| {
            let module = |at| (format!("f{at}.ts"), format!("export default function f{at}() {{}}\n"));
            let user = |at| (format!("u{at}.ts"), format!("import {{ K{at} }} from './index'\nK{at}()\n"));
            let index = file("index.ts", many(n, |at| format!("export {{ default as K{at} }} from './f{at}'\n")));
            each(n, module).chain(each(n, user)).chain([index]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: importers of a module that passes on many others",
        edited: "u1.ts",
        files: |n| {
            let module = |at| (format!("f{at}.ts"), format!("export const k{at} = 1\n"));
            let user = |at| (format!("u{at}.ts"), format!("import {{ k{at} }} from './index'\nk{at}\n"));
            let index = file("index.ts", many(n, |at| format!("export * from './f{at}'\n")));
            each(n, module).chain(each(n, user)).chain([index]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: names that two modules have, behind many stars",
        edited: "u1.ts",
        files: |n| {
            let both = |at| format!("export const k{at} = 1\nexport const k{} = 1\n", (at + 1) % n);
            let module = |at| (format!("f{at}.ts"), both(at));
            let user = |at| (format!("u{at}.ts"), format!("import {{ k{at} }} from './index'\nk{at}\n"));
            let index = file("index.ts", many(n, |at| format!("export * from './f{at}'\n")));
            each(n, module).chain(each(n, user)).chain([index]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: two ways to every module",
        edited: "u1.ts",
        files: |n| {
            let both = |at| format!("export * from './a{at}'\nexport * from './b{at}'\n");
            let side = |at| (format!("{}{}.ts", ["a", "b"][at % 2], at / 2), both(at / 2 + 1));
            let last = ["a", "b"].map(|side| (format!("{side}{}.ts", n / 4), format!("export const {side} = 1\n")));
            let user = |at| (format!("u{at}.ts"), "import { b } from './a0'\nb\n".into());
            each(n / 4 * 2, side).chain(last).chain(each(4, user)).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: classes in a row",
        edited: "a.ts",
        files: |n| {
            let link = |at, next| format!("export class T{at} extends T{next} {{ m{at}() {{ this.m{next}() }} }}\n");
            vec![file("a.ts", format!("{}export class T{n} {{ m{n}() {{}} }}\n", many(n, |at| link(at, at + 1))))]
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: calls in a row",
        edited: "a.ts",
        files: |n| {
            let calls = many(n, |_| ".add()".into());
            vec![file("a.ts", format!("export class Pad {{ add(): Pad {{ return this }} }}\nnew Pad(){calls}\n"))]
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: blocks that add to one module",
        edited: "kit.ts",
        files: |n| {
            let part = |at| {
                format!("import {{ Pad }} from './kit'\ndeclare module './kit' {{ interface Pad {{ a{at}: 1 }} }}\nlet pad: Pad\npad.a{at}\n")
            };
            let kit = file("kit.ts", "export interface Pad {}\nlet pad: Pad\n");
            each(n, |at| (format!("f{at}.ts"), part(at))).chain([kit]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: blocks that add to one name in many modules",
        edited: "k1.ts",
        files: |n| {
            let kit = |at| (format!("k{at}.ts"), format!("export interface Pad {{}}\nlet pad: Pad\npad.a{at}\n"));
            let part = |at| format!("import './k{at}'\ndeclare module './k{at}' {{ interface Pad {{ a{at}: 1 }} }}\n");
            each(n, kit).chain(each(n, |at| (format!("f{at}.ts"), part(at)))).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: blocks of one file",
        edited: "more.ts",
        files: |n| {
            let more = many(n, |at| format!("declare module 'k{at}' {{ interface Pad {{ a{at}: 1 }} }}\n"));
            vec![file("more.ts", format!("export {{}}\n{more}"))]
        },
        faster: &[],
    },
    Shape {
        name: "C: files that include one header",
        edited: "kit.h",
        files: |n| {
            let user = |at| {
                (format!("u{at}.c"), format!("#include \"kit.h\"\nint f{at}(void) {{ return size({at}) + SIZE; }}\n"))
            };
            each(n, user).chain([file("kit.h", "int size(int by);\n#define SIZE 3\n")]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "C++: a chain of headers",
        edited: "h0.h",
        files: |n| {
            let text = |at: usize| {
                format!("#include \"h{}.h\"\nnamespace kit {{ int k{at}(); }}\nint u{at} = kit::k0();\n", at - 1)
            };
            let first = file("h0.h", "namespace kit { int k0(); }\n");
            each(n - 1, |at| (format!("h{}.h", at + 1), text(at + 1))).chain([first]).collect()
        },
        // Each file sees all before it.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen), ("resolve", Work::ClausesSeen)],
    },
    Shape {
        name: "C++: parts of one namespace",
        edited: "h1.hpp",
        files: |n| {
            let part = |at| (format!("h{at}.hpp"), format!("namespace kit {{ int k{at}(int by); }}\n"));
            let includes = many(n, |at| format!("#include \"h{at}.hpp\"\n"));
            let calls = many(n, |at| format!("int u{at} = kit::k{at}({at});\n"));
            each(n, part).chain([file("main.cpp", includes + &calls)]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "C++: one large file",
        edited: "a.cpp",
        files: |n| {
            let calls = many(n, |at| format!("KIT_API int f{at}(int by) KIT_END {{ return f{}(by); }}\n", at * 7 % n));
            vec![file("a.cpp", format!("#define KIT_API\n#define KIT_END\n{calls}"))]
        },
        faster: &[],
    },
    Shape {
        name: "C++: classes in a row",
        edited: "a.hpp",
        files: |n| {
            let link = |at, next| format!("struct T{at} : T{next} {{ void m{at}() {{ this->m{next}(); }} }};\n");
            let links = many(n, |at| link(n - at - 1, n - at));
            vec![file("a.hpp", format!("struct T{n} {{ void m{n}() {{}} }};\n{links}"))]
        },
        faster: &[],
    },
    Shape {
        name: "C++: functions of one name",
        edited: "a.cpp",
        files: |n| {
            let each = many(n, |at| format!("struct T{at} {{}};\nint size(T{at} by) {{ return size(by); }}\n"));
            vec![file("a.cpp", each)]
        },
        // Each use looks at every function.
        faster: &[("resolve", Work::RowsSeen), ("resolve again", Work::RowsSeen)],
    },
    Shape {
        name: "TypeScript: uses of one local name",
        edited: "a.ts",
        files: |n| {
            let uses = many(n, |at| format!("  pad({at})\n"));
            let again = many(n, |_| "function pad(a: number) {}\n".into());
            vec![file("a.ts", format!("{again}export function run() {{\n{uses}}}\n"))]
        },
        faster: &[],
    },
];

/// The work of every task on a project.
fn measure(files: &Files, edited: &str) -> Vec<Counts> {
    let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    let text = &files.iter().find(|(path, _)| path == edited).unwrap().1;
    let first = if edited.ends_with(".go") { text.find("package").unwrap() } else { 0 };
    let comment = format!("{}// new\n{}", &text[..first], &text[first..]);
    let word = match edited.rsplit_once('.').map(|(_, ext)| ext) {
        Some("go") => "func",
        Some("kt") => "fun",
        Some("h" | "hpp" | "cpp") => "void",
        _ => "export function",
    };
    let resolve = |project: &Fixture| {
        let now = project.now();
        graph(&now, now.listed(), Extent::All, 1);
    };
    let (mut project, build) = counted(|| Fixture::new(&listed));
    let mut tasks = vec![
        build,
        counted(|| resolve(&project)).1,
        counted(|| project.build()).1,
        counted(|| project.edit(edited, Some(&comment))).1,
        counted(|| resolve(&project)).1,
        counted(|| project.edit(edited, Some(&format!("{text}\n{word} added() {{}}\n")))).1,
    ];
    let now = project.now();
    let target = file_id(&now, edited);
    let decls = &now.facts(target).unwrap().decls;
    let decl = decls.iter().find(|(_, decl)| !decl.flags.has(Flags::LOCAL)).unwrap().0;
    for file in now.listed() {
        now.results(*file);
    }
    let ask = |purpose| counted(|| references(&now, Declared { file: target, decl }, purpose, 1)).1;
    tasks.extend([Purpose::Read, Purpose::Rename].map(ask));
    tasks
}

/// Whether twice the project takes far more than twice the work. Finding things by halving takes a little more.
pub(super) fn grows_faster([_, before, after]: [usize; 3]) -> bool {
    after > before * 5 / 2 + 16
}

#[test]
fn twice_the_project_takes_about_twice_the_work() {
    let mut wrong = Vec::new();
    for shape in SHAPES {
        let runs = [25, 50, 100].map(|size| measure(&(shape.files)(size), shape.edited));
        for (at, task) in TASKS.iter().enumerate() {
            let known = shape.faster.iter().filter(|(of, _)| of == task).map(|(_, kind)| *kind);
            let kinds: BTreeSet<Work> = runs.iter().flat_map(|run| run[at].keys().copied()).chain(known).collect();
            for kind in kinds {
                let steps = [0, 1, 2].map(|run: usize| runs[run][at].get(&kind).copied().unwrap_or(0));
                if grows_faster(steps) != shape.faster.contains(&(task, kind)) {
                    wrong.push(format!("{}, {task}: {kind:?} {steps:?}", shape.name));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn doubling_stylesheets_doubles_module_work() {
    let reads = |n| {
        let files: Files = each(n, |at| file(&format!("m{at}/_lib.scss"), "@mixin paint { color: red; }"))
            .chain(each(n, |at| file(&format!("m{at}/api.scss"), "@forward 'lib' as ui-*;")))
            .chain(each(n, |at| file(&format!("m{at}/main.scss"), "@use 'api'; @mixin render { @include api.ui-paint; }")))
            .collect();
        let list: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let (edges, counts) = counted(|| {
            let now = Fixture::new(&list).now();
            graph(&now, now.listed(), Extent::All, 1)
        });
        assert_eq!(edges.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls).count(), n);
        counts[&Work::TableReads]
    };
    let one = reads(32);
    let two = reads(64);
    assert!(two <= 2 * one, "{one} -> {two}");
}

#[test]
fn swift_extensions_do_not_scan_other_types_or_parts() {
    let reads = |n| {
        let files: Files = each(n, |at| file(&format!("T{at}.swift"), format!("struct T{at} {{ let key: Int }}")))
            .chain(each(n, |at| file(&format!("E{at}.swift"), format!("extension T{at} {{ func read() -> Int {{ key }} }}"))))
            .chain(each(n, |at| file(&format!("U{at}.swift"), format!("func run{at}(_ x: [T{at}]) -> Int {{ x[0].read() }}"))))
            .collect();
        let list: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let (edges, counts) = counted(|| {
            let now = Fixture::new(&list).now();
            graph(&now, now.listed(), Extent::All, 1)
        });
        assert_eq!(edges.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls).count(), n);
        counts
    };
    let (one, two) = (reads(32), reads(64));
    for work in [Work::TableReads, Work::RowsSeen] {
        assert!(two[&work] <= 2 * one[&work], "{work:?}: {} -> {}", one[&work], two[&work]);
    }
}

#[test]
fn twice_as_many_zig_files_take_at_most_twice_as_many_lookups() {
    let reads = |n| {
        let row = "pub const Row = struct { key: u8, pub fn read(r: *@This()) u8 { return r.key; } };";
        let user = "const R = @import(\"row.zig\").Row; fn run(r: *R) u8 { return r.read(); }";
        let files: Files = each(n, |at| file(&format!("m{at}/row.zig"), row))
            .chain(each(n, |at| file(&format!("m{at}/main.zig"), user)))
            .collect();
        let list: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let (edges, counts) = counted(|| {
            let now = Fixture::new(&list).now();
            graph(&now, now.listed(), Extent::All, 1)
        });
        assert_eq!(edges.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls).count(), n);
        counts[&Work::TableReads]
    };
    let one = reads(32);
    let two = reads(64);
    assert!(two <= 2 * one, "{one} -> {two}");
}

/// Files, and then classes above one, variables, writes, tests and computed names in one function.
#[test]
fn twice_as_much_php_takes_at_most_twice_as_many_lookups() {
    let files = |n| -> Files {
        let row = |at| format!("<?php\nnamespace App;\nclass Row{at} {{ public function read(): self {{ return $this; }} }}\n");
        let user = |at| format!("<?php\nnamespace App;\nfunction go{at}(Row{at} $row) {{ $row->read()->read(); }}\n");
        each(n, |at| (format!("Row{at}.php"), row(at))).chain(each(n, |at| (format!("user{at}.php"), user(at)))).collect()
    };
    let above = |n: usize| -> Files {
        let class = |at| format!("class Row{at} extends Row{} {{}}\n", at + 1);
        let classes: String = (0..n / 2).map(class).collect();
        let calls = "$row->read();\n".repeat(n);
        let base = format!("class Row{} {{ public function read() {{}} }}\n", n / 2);
        vec![file("a.php", &format!("<?php\n{classes}{base}function go(Row0 $row) {{ {calls} }}\n"))]
    };
    let code = |n| -> Files {
        let line = |at| {
            format!(
                "$one = new Row; $own{at} = $one; if ($any instanceof Row) {{ $any->read(); }} $one->read(); $any->$name();\n"
            )
        };
        let lines: String = (0..n).map(line).collect();
        vec![file("a.php", &format!("<?php\nclass Row {{ function read() {{}} }}\nfunction go($any, $name) {{ {lines} }}\n"))]
    };
    // Each use of the variable comes behind one call more that got it, and in the loop behind all of them.
    let passed = |n| -> Files {
        let lines = "$one->read(); take($one); $any->go($one); ".repeat(n);
        let all = format!("$one = new Row; {lines} while ($any) {{ {lines} }}");
        let kit = "class Row { function read() {} }\nfunction take(Row $row) {}\n";
        vec![file("a.php", &format!("<?php\n{kit}function go($any) {{ {all} }}\n"))]
    };
    let inputs: [&dyn Fn(usize) -> Files; 4] = [&files, &above, &code, &passed];
    for (at, input) in inputs.into_iter().enumerate() {
        let cost = |n| {
            let files = input(n);
            let list: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
            let counts = counted(|| {
                let now = Fixture::new(&list).now();
                graph(&now, now.listed(), Extent::All, 1);
            });
            [Work::TableReads, Work::RowsSeen].map(|work| counts.1[&work])
        };
        let (one, two) = (cost(40), cost(80));
        assert!(one.iter().zip(two).all(|(one, two)| two <= 2 * one + 8), "{at}: {one:?} -> {two:?}");
    }
}

#[test]
fn twice_as_many_rust_receivers_take_at_most_twice_as_many_lookups() {
    let reads = |n| {
        let calls = "row.read();\n".repeat(n);
        let source = format!("mod data; use data::Row; fn run(row: Row) {{ {calls} }}");
        let data = "pub struct Row; impl Row { pub fn read(&self) {} }";
        let now = Fixture::new(&[("lib.rs", source.as_str()), ("data.rs", data)]).now();
        let (edges, counts) = counted(|| graph(&now, now.listed(), Extent::All, 1));
        assert!(edges.edges.iter().any(|edge| edge.label == EdgeLabel::Calls));
        counts[&Work::TableReads]
    };
    let one = reads(32);
    let two = reads(64);
    assert!(two <= 2 * one, "{one} -> {two}");
}

/// What an edit costs until every answer is there again: texts read, facts built, files resolved and table reads.
fn cost(project: &mut Fixture, path: &str, text: Option<&str>) -> [usize; 4] {
    let edit = || {
        let now = project.edit(path, text);
        graph(&now, now.listed(), Extent::All, 1);
    };
    let counts = counted(edit).1;
    [Work::FilesRead, Work::FactsBuilt, Work::FilesResolved, Work::TableReads]
        .map(|kind| counts.get(&kind).copied().unwrap_or(0))
}

/// The files with uses of the first declaration of a file, these uses, and all uses that the question visits.
fn asked(project: &Fixture, path: &str) -> [usize; 3] {
    let now = project.now();
    now.mentions();
    let file = file_id(&now, path);
    let decl = now.facts(file).unwrap().decls.ids().next().unwrap();
    let (found, counts) = counted(|| references(&now, Declared { file, decl }, Purpose::Read, 1));
    let mut files: Vec<_> = found.sites.iter().map(|site| site.file).collect();
    files.dedup();
    [files.len(), found.sites.len(), counts[&Work::UsesSeen]]
}

/// Something can want the type of each literal around a key. Asking for them in turn must not ask for the inner ones again.
#[test]
fn a_key_deep_in_literals_costs_little_more_than_a_shallow_one() {
    let steps = |depth: usize| {
        let nested = |size: usize| {
            many(depth, |at| format!("{{ k{at}: ")) + &format!("{{ size: {size} }}{}", " }".repeat(depth))
        };
        let text = format!("export const all = {}\nother({})\n", nested(1), nested(2));
        let now = Fixture::new(&[("a.ts", text.as_str())]).now();
        let file = file_id(&now, "a.ts");
        let facts = now.facts(file).unwrap();
        let decl = facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == "size").unwrap().0;
        let (found, counts) = counted(|| references(&now, Declared { file, decl }, Purpose::Read, 1));
        assert!(found.doubts.is_empty(), "{:?}", found.doubts);
        counts.values().sum::<usize>()
    };
    // Twice the literals in a file with twice the names.
    let [shallow, deep] = [6, 12].map(steps);
    assert!(deep < shallow * 5, "{shallow} {deep}");
}

#[test]
fn an_edit_of_a_go_file_costs_what_depends_on_it() {
    let size = "package kit\n\nfunc size() int { return 1 }\n";
    let mut project = Fixture::new(&[
        ("go.mod", "module m\n"),
        ("app/main.go", "package main\n\nimport \"m/kit\"\n\nfunc main() { kit.Open(); kit.Open() }\n"),
        ("kit/open.go", "package kit\n\nfunc Open() int { return size() }\n"),
        ("kit/size.go", size),
        ("other/lone.go", "package other\n\nfunc Lone() {}\n"),
    ]);
    let mut costs = vec![cost(&mut project, "kit/size.go", Some(size))];
    for text in [
        size.replace("size", "/* new */ size"),
        size.replace("return 1", "return 1 + len(\"\")"),
        size.replace("() int", "(more ...int) int"),
        format!("{size}\nfunc Size() int {{ return 1 }}\n"),
    ] {
        costs.push(cost(&mut project, "kit/size.go", Some(&text)));
    }
    costs.push(cost(&mut project, "kit/size.go", None));
    costs.push(cost(&mut project, "other/lone.go", None));
    let expected = [
        // The first answers of the project.
        [0, 0, 4, 28],
        // A comment, another body, another signature and a new name are news for nobody else.
        [1, 1, 1, 9],
        [1, 1, 1, 10],
        [1, 1, 1, 10],
        [1, 1, 1, 10],
        // Without the file, a name of the package is missing, and the package has another first file for its importer.
        [0, 0, 2, 30],
        [0, 0, 0, 0],
    ];
    assert_eq!(costs, expected);
    assert_eq!(asked(&project, "kit/open.go"), [1, 2, 11]);
}

#[test]
fn an_edit_of_a_module_costs_what_depends_on_it() {
    let size = "export function size() { return 1 }\n";
    let mut project = Fixture::new(&[
        ("app.ts", "import { open } from './kit'\nopen()\nopen()\n"),
        ("kit.ts", "import { size } from './size'\nexport function open() { return size() }\n"),
        ("size.ts", size),
        ("lone.ts", "export function lone() {}\n"),
    ]);
    let mut costs = vec![cost(&mut project, "size.ts", Some(size))];
    for text in [
        size.replace("size", "/* new */ size"),
        size.replace("return 1", "return 1 + Math.PI"),
        size.replace("()", "(...more: number[])"),
        format!("{size}export function more() {{}}\n"),
    ] {
        costs.push(cost(&mut project, "size.ts", Some(&text)));
    }
    costs.push(cost(&mut project, "size.ts", None));
    costs.push(cost(&mut project, "lone.ts", None));
    let expected = [
        [0, 0, 4, 55],
        [1, 1, 1, 2],
        [1, 1, 1, 4],
        [1, 1, 1, 2],
        [1, 1, 1, 2],
        // Only the importer looks for the module again, under every path that it could have.
        [0, 0, 1, 82],
        [0, 0, 0, 0],
    ];
    assert_eq!(costs, expected);
    assert_eq!(asked(&project, "kit.ts"), [1, 3, 8]);
}

/// Data and ignored files stand in no listing. An edit elsewhere is no news about them.
#[test]
fn an_edit_leaves_the_importers_of_a_file_that_nobody_lists() {
    let mut files: Files =
        each(50, |at| (format!("m{at}.ts"), format!("import data from './data.json'\nexport const k{at} = data\n")))
            .chain([
                file("own.ts", "import more from './more.json'\nmore\n"),
                file("lone.ts", "export const one = 1\n"),
            ])
            .collect();
    files.extend([file("data.json", "{}"), file("more.json", "{}")]);
    let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    let mut project = Fixture::new(&listed);
    graph(&project.now(), project.now().listed(), Extent::All, 1);
    let mut costs = [("lone.ts", Some("export const one = 12\n")), ("more.json", None), ("more.json", Some("[]"))]
        .map(|(path, text)| (cost(&mut project, path, text), project.last.kept_results, project.last.dropped_results));
    // An importer that loses its file looks for it under every other path, and finds it again when it comes back.
    assert_eq!(
        costs.each_mut().map(|(cost, kept, dropped)| ([cost[2]], *kept, *dropped)),
        [([1], 51, 1), ([1], 51, 1), ([1], 51, 1)]
    );
    assert!(costs[0].0[3] < 20, "{costs:?}");
}

/// What it costs to ask for the uses of some declarations, by their file and their number there, and to rename them.
fn questions(files: &Files, asked: &[(&str, usize)]) -> Vec<Counts> {
    let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    let now = Fixture::new(&listed).now();
    graph(&now, now.listed(), Extent::All, 1);
    now.mentions();
    let ask = |((path, decl), purpose): ((&str, usize), Purpose)| {
        let target = Declared { file: file_id(&now, path), decl: Id::new(decl) };
        counted(|| references(&now, target, purpose, 1)).1
    };
    let both = asked.iter().flat_map(|each| [(*each, Purpose::Read), (*each, Purpose::Rename)]);
    both.map(ask).collect()
}

#[test]
fn a_question_costs_nothing_for_files_that_have_nothing_to_do_with_it() {
    let go = |n: usize| -> Files {
        // The names are there, and mean something inside a function.
        let other = |at| {
            format!(
                "package p{at}\n\nimport \"m/p{}\"\n\nfunc Lone{at}(Pad int) int {{ Open := Pad; return Open }}\n",
                at + 1
            )
        };
        let kit = [
            file("go.mod", "module m\n"),
            file("kit/pad_linux.go", "package kit\n\nfunc Pad() {}\n"),
            file("kit/pad_windows.go", "package kit\n\nfunc Pad() {}\n"),
            file("kit/open.go", "package kit\n\nfunc Open() { Pad() }\n"),
            // A field whose new name parts two types that meet.
            file("kit/row.go", "package kit\n\ntype Row struct{ Count int }\n\ntype View struct{ Count int }\n"),
            file("kit/into.go", "package kit\n\nfunc into(row Row) View { return View(row) }\n"),
        ];
        each(n, |at| (format!("p{at}/f.go"), other(at))).chain(kit).collect()
    };
    let modules = |n: usize| -> Files {
        let other = |at: usize| {
            let next = at + 1;
            format!(
                "import {{ a{next} as b{next} }} from './f{next}'\nimport * as all{next} from './f{next}'\n\
                 import value{next} from './f{next}'\nexport * from './lost{at}'\nexport * from './f{next}'\n\
                 export {{ b{next} as c{at}, all{next} }}\nexport function a{at}(run) {{ const Pad = run; return Pad }}\n\
                 export default a{at}\ndeclare module './f{next}' {{ interface Part{next} {{ extra: 1 }} }}\n\
                 import('./f{next}').then(all{next}, value{next})\n"
            )
        };
        let kit = [
            file("kit.ts", "export function run() {}\n"),
            file("pad.ts", "export interface Pad {}\n"),
            file("show.ts", "export default function show() {}\n"),
            file("index.ts", "export * from './kit'\nexport { Pad as Pads } from './pad'\n"),
            file(
                "app.ts",
                "import { run as go, Pads } from './index'\nimport see from './show'\ngo(see)\nlet pad: Pads\n",
            ),
            file("more.ts", "import './pad'\ndeclare module './pad' { interface Pad { extra: 1 } }\n"),
        ];
        each(n, |at| (format!("f{at}.ts"), other(at))).chain(kit).collect()
    };
    let zig = |n: usize| -> Files {
        let other = |at| file(&format!("f{at}.zig"), "fn use(run: u8) u8 { return run; }");
        let kit = [
            file("kit.zig", "pub fn run() void {}"),
            file("app.zig", "const start = @import(\"kit.zig\").run; fn use() void { start(); }"),
        ];
        each(n, other).chain(kit).collect()
    };
    let families: [(&dyn Fn(usize) -> Files, &[(&str, usize)]); 3] = [
        (&zig, &[("kit.zig", 0), ("app.zig", 0)]),
        (&go, &[("kit/pad_linux.go", 0), ("kit/open.go", 0), ("kit/row.go", 0), ("kit/row.go", 1)]),
        (&modules, &[("kit.ts", 0), ("pad.ts", 0), ("show.ts", 0)]),
    ];
    for (files, asked) in families {
        assert_eq!(questions(&files(10), asked), questions(&files(40), asked), "{asked:?}");
    }
}

/// Whoever asked before an edit pays for the edited file only when asking again.
#[test]
fn an_edit_costs_the_next_question_one_file() {
    let project = |n: usize| {
        let other = |at| (format!("f{at}.ts"), format!("export function lone{at}() {{}}\nlone{at}()\n"));
        let files: Files = each(n, other).chain([file("kit.ts", "export function run() {}\n")]).collect();
        let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        Fixture::new(&listed)
    };
    let costs = [20, 80].map(|n| {
        let mut project = project(n);
        project.now().mentions();
        // Nobody asks the generation between the two.
        project.edit("f1.ts", Some("import { run } from './kit'\nrun()\n"));
        let now = project.edit("f2.ts", Some("import { run as go } from './kit'\ngo()\n"));
        let mut costs = counted(|| now.mentions()).1;
        assert_eq!(asked(&project, "kit.ts"), [2, 5, 8]);
        // How full a part of the index is depends on chance.
        costs.remove(&Work::KeysCopied);
        costs
    });
    assert_eq!(costs[0], costs[1]);
}
