//! What a task costs in counted steps: exact numbers for a few edits, and how the numbers grow with a project.

use std::collections::BTreeSet;

use super::support::{file_id, Fixture};
use crate::engine::answers::{graph, references, Declared, Extent, Purpose};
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

const SHAPES: [Shape; 23] = [
    Shape {
        name: "Go: files of one package",
        edited: "f1.go",
        files: |n| {
            let call = |at| format!("package kit\n\nfunc F{at}() int {{ return F{}() + len(\"\") }}\n", (at + 1) % n);
            each(n, |at| (format!("f{at}.go"), call(at))).collect()
        },
        faster: &[("build", Work::EntriesCopied)],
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
        faster: &[("resolve", Work::ClausesSeen), ("resolve again", Work::ClausesSeen)],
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
        faster: &[
            ("build", Work::EntriesCopied),
            ("resolve", Work::TableReads),
            ("resolve", Work::RowsSeen),
            ("a new name", Work::ReadsCompared),
        ],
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
        faster: &[("resolve", Work::PartsCompared), ("resolve again", Work::PartsCompared)],
    },
    Shape {
        name: "TypeScript: a type and a value for each name",
        edited: "b.ts",
        files: |n| {
            let both = many(n, |at| format!("export const K{at} = 1\nexport type K{at} = 1\n"));
            let names = many(n, |at| format!("K{at}, "));
            vec![file("a.ts", both), file("b.ts", format!("import {{ {names} }} from './a'\nexport {{ {names} }}\n"))]
        },
        faster: &[("resolve", Work::PartsCompared), ("resolve again", Work::PartsCompared)],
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
        faster: &[("build", Work::EntriesCopied), ("resolve", Work::RowsSeen)],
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
        // Each file follows the chain on its own, up to the limit of 64 modules.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen), ("a new name", Work::ReadsCompared)],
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
        // Each import asks one module after the other, up to the same limit.
        faster: &[("resolve", Work::TableReads), ("resolve", Work::RowsSeen), ("a new name", Work::ReadsCompared)],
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
        name: "TypeScript: additions to one module",
        edited: "kit.ts",
        files: |n| {
            let part = |at| format!("import './kit'\ndeclare module './kit' {{ interface Pad {{ a{at}: 1 }} }}\n");
            let kit = file("kit.ts", "export interface Pad {}\nlet pad: Pad\n");
            each(n, |at| (format!("f{at}.ts"), part(at))).chain([kit]).collect()
        },
        faster: &[],
    },
    Shape {
        name: "TypeScript: additions of one name to many modules",
        edited: "k1.ts",
        files: |n| {
            let kit = |at| (format!("k{at}.ts"), "export interface Pad {}\nlet pad: Pad\n".into());
            let part = |at| format!("import './k{at}'\ndeclare module './k{at}' {{ interface Pad {{ a{at}: 1 }} }}\n");
            each(n, kit).chain(each(n, |at| (format!("f{at}.ts"), part(at)))).collect()
        },
        // Each addition looks for the other parts of what it adds to.
        faster: &[("references", Work::FilesSeen), ("rename", Work::FilesSeen)],
    },
    Shape {
        name: "TypeScript: additions of one file",
        edited: "more.ts",
        files: |n| {
            let more = many(n, |at| format!("declare module 'k{at}' {{ interface Pad {{ a{at}: 1 }} }}\n"));
            vec![file("more.ts", format!("export {{}}\n{more}"))]
        },
        // Each addition is sought among all declarations of its file.
        faster: &[
            ("build", Work::PartsCompared),
            ("a comment", Work::PartsCompared),
            ("a new name", Work::PartsCompared),
            ("references", Work::PartsCompared),
            ("rename", Work::PartsCompared),
        ],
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
    let word = if edited.ends_with(".go") { "func" } else { "export function" };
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
fn grows_faster([_, before, after]: [usize; 3]) -> bool {
    after > before * 5 / 2 + 16
}

#[test]
fn twice_the_project_takes_about_twice_the_work() {
    let mut wrong = Vec::new();
    for shape in SHAPES {
        let runs = [25, 50, 100].map(|size| measure(&(shape.files)(size), shape.edited));
        for (at, task) in TASKS.iter().enumerate() {
            let kinds: BTreeSet<Work> = runs.iter().flat_map(|run| run[at].keys().copied()).collect();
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
    let file = file_id(&now, path);
    let decl = now.facts(file).unwrap().decls.ids().next().unwrap();
    let (found, counts) = counted(|| references(&now, Declared { file, decl }, Purpose::Read, 1));
    let mut files: Vec<_> = found.sites.iter().map(|site| site.file).collect();
    files.dedup();
    [files.len(), found.sites.len(), counts[&Work::UsesSeen]]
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
    assert_eq!(asked(&project, "kit/open.go"), [1, 2, 10]);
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
        [0, 0, 4, 49],
        [1, 1, 1, 2],
        [1, 1, 1, 4],
        [1, 1, 1, 2],
        [1, 1, 1, 2],
        // Only the importer looks for the module again, under every path that it could have.
        [0, 0, 1, 78],
        [0, 0, 0, 0],
    ];
    assert_eq!(costs, expected);
    assert_eq!(asked(&project, "kit.ts"), [1, 3, 6]);
}
