//! An update must give what a fresh build gives, redo little, and leave older generations alone.

use std::sync::Arc;

use super::support::{ask, everything, Fixture};
use crate::engine::generation::Generation;
use crate::engine::update::{Listing, Reading, Update, UpdateError};
use crate::engine::work::{counted, Work};

const WORK: &str = "go 1.22\n\nuse ./app\nuse ./lib\n";
const APP: &str =
    "package main\n\nimport \"example.com/lib\"\n\nfunc main() {\n\ts := lib.New()\n\ts.Get().Show()\n}\n";
const HELPERS: &str = "package main\n\nfunc helper() int { return 1 }\n";
const LIB: &str = "package lib\n\ntype Item struct{}\n\nfunc (i Item) Show() {}\n\ntype Store struct{ base }\n\nfunc New() *Store { return &Store{} }\n";
const BASE: &str = "package lib\n\ntype base struct{}\n\nfunc (b base) Get() Item { return Item{} }\n";
const OTHER: &str = "package lib\n\ntype Card struct{}\n\nfunc (c Card) Show() {}\n\ntype Deck struct{}\n\nfunc (d Deck) Get() Card { return Card{} }\n\nfunc New() Deck { return Deck{} }\n";

fn workspace() -> Fixture {
    Fixture::new(&[
        ("go.work", WORK),
        ("app/go.mod", "module example.com/app\n"),
        ("app/helpers.go", HELPERS),
        ("app/main.go", APP),
        ("lib/base.go", BASE),
        ("lib/go.mod", "module example.com/lib\n"),
        ("lib/lib.go", LIB),
        ("other/go.mod", "module example.com/lib\n"),
        ("other/lib.go", OTHER),
    ])
}

fn show(generation: &Generation) -> [Vec<String>; 3] {
    ["lib.|New", "s.|Get", ").|Show"].map(|quote| ask(generation, "app/main.go", APP, quote))
}

#[test]
fn a_body_edit_moves_targets_without_redoing_their_readers() {
    let mut project = workspace();
    let old = project.now();
    let before = everything(&old);
    assert_eq!(show(&old), [["lib/lib.go:9:6 New"], ["lib/base.go:5:15 Get"], ["lib/lib.go:5:15 Show"]]);
    let edited = LIB.replace("type Item struct{}", "// Item is shown.\n\ntype Item struct{}");
    let new = project.edit("lib/lib.go", Some(&edited));
    assert_eq!((project.last.lowered, project.last.changed_keys, project.last.dropped_results), (1, 0, 1));
    assert_eq!(show(&new), [["lib/lib.go:11:6 New"], ["lib/base.go:5:15 Get"], ["lib/lib.go:7:15 Show"]]);
    assert_eq!(everything(&new), everything(&project.fresh()));
    assert_eq!(everything(&old), before);
}

/// Another file reads what a class from outside was given, so it has to learn when that changes.
#[test]
fn an_edit_of_what_a_constructor_is_given_reaches_the_readers() {
    let user = "import { held } from './kit'\nexport const it = held.get('a').size\n";
    let kit = |given: &str| format!("export class Box {{ size = 1 }}\nexport const held = new Map([['a', {given}]])\n");
    let (one, other) = (kit("1"), kit("new Box()"));
    let mut project = Fixture::new(&[("kit.ts", &one), ("user.ts", user)]);
    for text in [&other, &one] {
        let before = ask(&project.now(), "user.ts", user, "|size");
        let now = project.edit("kit.ts", Some(text));
        assert_ne!(ask(&now, "user.ts", user, "|size"), before);
        assert_eq!(everything(&now), everything(&project.fresh()));
    }
}

/// Every update brings the texts of all manifests.
#[test]
fn a_manifest_is_read_again_only_when_it_says_something_else() {
    let mut project = workspace();
    for (path, text) in [("app/helpers.go", "package main\n"), ("other/go.mod", "module example.com/other\n")] {
        let (now, work) = counted(|| project.edit(path, Some(text)));
        assert_eq!(work.get(&Work::FactsBuilt), Some(&1), "{path}");
        assert_eq!(everything(&now), everything(&project.fresh()), "{path}");
    }
}

/// Threads take the largest text first, and nobody can tell from what comes of it: not in a first build, and not in an
/// update of many files.
#[test]
fn several_threads_give_what_one_gives() {
    let mut project = Fixture::new(&[]);
    for calls in [1, 3] {
        for nth in 1..14 {
            let before = nth - 1;
            let body = format!("  f{before}()\n").repeat(nth * calls);
            let text = format!("import {{ f{before} }} from './f{before}'\nexport function f{nth}() {{\n{body}}}\n");
            project.write(&format!("f{nth}.ts"), Some(&text));
        }
        let started = project.start();
        let several = started.update.finish(started.texts.clone(), Vec::new(), 4).unwrap().0;
        let one = project.take_over(&started).0;
        let paths = |of: &Generation| of.listed().iter().map(|id| (*id, of.file(*id).path.clone())).collect::<Vec<_>>();
        assert_eq!(paths(&several), paths(&one));
        assert_eq!(everything(&several), everything(&one));
    }
}

/// The type of a large table counts as unknown, so what it holds is no news to anybody.
#[test]
fn an_edit_inside_a_large_table_changes_nothing_for_others() {
    let table = |last: &str| format!("export const table = [{}{last}]\n", "1, ".repeat(1 << 14));
    let user = "import { table } from './table'\ntable.length\n";
    let mut project = Fixture::new(&[("table.ts", &table("1")), ("user.ts", user)]);
    project.edit("table.ts", Some(&table("'one'")));
    assert_eq!((project.last.lowered, project.last.changed_keys), (1, 0));
}

/// A module shows its own text and the paths that its imports lead to, as they are spelled.
#[test]
fn a_module_is_news_if_its_text_or_the_way_of_an_import_changed() {
    let user = "import { b } from './b'\nimport { late } from './late'\n";
    let files = [("a.ts", user), ("b.ts", "export const b = 1\n"), ("c.ts", "const c = 1\n")];
    let mut project = Fixture::on_disk(&files, true);
    let mut last = project.now();
    let mut news = |now: Arc<Generation>| {
        // Whoever shows a module follows its imports.
        for file in now.listed() {
            now.imports(*file);
        }
        let changed = now.news_since(&last, now.listed().iter().copied());
        last = now;
        changed.iter().map(|file| last.file(*file).path["/p/".len()..].to_string()).collect::<Vec<_>>()
    };
    assert!(news(project.now()).is_empty());
    assert_eq!(news(project.edit("c.ts", Some("const c = 2\n"))), ["c.ts"]);
    assert_eq!(news(project.edit("late.ts", Some("export const late = 1\n"))), ["a.ts", "late.ts"]);
    assert_eq!(news(project.edit("b.ts", Some("export const b = 2\n"))), ["b.ts"]);
    assert_eq!(news(project.rename("b.ts", "B.ts")), ["B.ts", "a.ts", "c.ts", "late.ts"]);
    assert_eq!(news(project.edit("late.ts", None)), ["a.ts"]);
}

#[test]
fn a_signature_edit_redoes_the_readers_of_that_signature_only() {
    let mut project = workspace();
    everything(&project.now());
    let edited = LIB.replace("func New() *Store { return &Store{} }", "func New() Item { return Item{} }");
    let new = project.edit("lib/lib.go", Some(&edited));
    // `helpers.go` and `base.go` read neither `New` nor its result.
    assert_eq!((project.last.changed_keys, project.last.dropped_results), (1, 2));
    assert_eq!(show(&new)[1], ["Unresolved(NoSuchMember)"]);
    assert_eq!(everything(&new), everything(&project.fresh()));
}

/// Names of the language are the most common ones. Looking for them in the package must not lead to all of its files.
#[test]
fn a_new_file_redoes_only_the_files_that_could_name_something_in_it() {
    let files = [("a.go", "package kit\n\nvar A int = len(\"\")\n"), ("b.go", "package kit\n\nvar B = other\n")];
    let mut project = Fixture::new(&files);
    everything(&project.now());
    project.edit("c.go", Some("package kit\n\nvar C int\n"));
    assert_eq!(project.last.dropped_results, 0);
    // Nobody can read the whole file, and whatever else it declares could be `other`.
    let new = project.edit("d.go", Some("package kit\n\nvar D = (\n"));
    assert_eq!(project.last.dropped_results, 1);
    assert_eq!(ask(&new, "b.go", files[1].1, "|other"), ["Unresolved(IncompleteUnit)"]);
    assert_eq!(everything(&new), everything(&project.fresh()));
}

#[test]
fn manifests_and_missing_files_are_read_like_any_other_entry() {
    let mut project = workspace();
    let first = project.now();
    let moved = project.edit("go.work", Some(&WORK.replace("./lib", "./other")));
    assert_eq!(show(&moved), [["other/lib.go:11:6 New"], ["other/lib.go:9:15 Get"], ["other/lib.go:5:15 Show"]]);
    assert_eq!(everything(&moved), everything(&project.fresh()));
    let alone = project.edit("go.work", None);
    assert_eq!(show(&alone)[0], ["Unresolved(UnknownReceiver)"]);
    // Two directories say that they are the module. Without them nothing leads into the project.
    let manifests = ["lib/go.mod", "other/go.mod"];
    let nobody = manifests.map(|manifest| project.edit(manifest, None));
    assert_eq!(nobody.map(|each| show(&each)[0].join(" ")), ["Unresolved(UnknownReceiver)", "External"]);
    assert_eq!(everything(&project.now()), everything(&project.fresh()));
    for manifest in manifests {
        project.edit(manifest, Some("module example.com/lib\n"));
    }
    let back = project.edit("go.work", Some(WORK));
    assert_eq!(show(&back), show(&first));
    let deleted = project.edit("lib/base.go", None);
    assert_eq!(show(&deleted)[1], ["Unresolved(UnknownReceiver)"]);
    assert_eq!(everything(&deleted), everything(&project.fresh()));
    let restored = project.edit("lib/base.go", Some(BASE));
    assert_eq!(show(&restored), show(&first));
    assert_eq!(everything(&restored), everything(&first));
}

/// Nobody asked the old generation anything before the edit, so it must answer from its own tables afterwards.
#[test]
fn an_old_generation_answers_files_it_had_not_resolved() {
    let mut project = workspace();
    let expected = everything(&project.fresh());
    let old = project.now();
    project.edit("lib/lib.go", Some(&LIB.replace("New", "Make")));
    project.edit("lib/base.go", None);
    assert_eq!(everything(&old), expected);
}

/// Texts that a file takes in turn, nothing for a deleted one.
pub(super) type Variants<'t> = (&'t str, [Option<String>; 4]);

/// Any order of edits, with some generations asked in between and some not, ends where a fresh build starts. Now and
/// then an older generation is asked again and must still say what it said.
pub(super) fn try_edits(mut project: Fixture, variants: &[Variants]) {
    let mut random: u64 = 7;
    let mut kept = Vec::new();
    for step in 0..120 {
        // A fixed linear congruential sequence, so that a failure repeats.
        random = random.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        let (path, texts) = &variants[(random >> 33) as usize % variants.len()];
        let new = project.edit(path, texts[(random >> 41) as usize % 4].as_deref());
        if step % 3 != 0 {
            assert_eq!(everything(&new), everything(&project.fresh()), "after step {step}, {path}");
        }
        if step % 20 == 5 {
            kept.push((everything(&new), new));
        }
    }
    for (answers, generation) in kept {
        assert_eq!(everything(&generation), answers, "generation {}", generation.number);
    }
}

pub(super) fn texts<const N: usize>(texts: [Option<&str>; N]) -> [Option<String>; N] {
    texts.map(|text| text.map(Into::into))
}

#[test]
fn every_sequence_of_go_edits_equals_a_fresh_build() {
    let variants = [
        ("go.work", texts([Some(WORK), None, Some(&WORK.replace("./lib", "./other")), Some("go 1.22\n")])),
        (
            "lib/base.go",
            texts([Some(BASE), None, Some(&BASE.replace("Item", "*Item")), Some(&BASE.replace("Get", "get"))]),
        ),
        ("lib/lib.go", texts([Some(LIB), Some(&format!("// moved\n{LIB}")), Some(&LIB.replace("New", "Make")), None])),
        (
            "app/helpers.go",
            texts([None, Some(HELPERS), Some(&HELPERS.replace("helper", "lib")), Some("package other\n")]),
        ),
        (
            "other/lib.go",
            texts([Some(OTHER), None, Some(&OTHER.replace("Card", "Item")), Some("package lib\n\nfunc (")]),
        ),
    ];
    try_edits(workspace(), &variants);
}

const PAGE: &str = "import { Base, run as go } from './index'\nimport { tool } from 'kit/tool'\nclass Page extends Base { size: Shared }\nconst page = new Page()\npage.load().show()\ngo(tool, page.size.id)\n";
const INDEX: &str = "export * from './base'\nexport { run } from './run'\n";
const PARTS: &str = "export class Item { show() {} }\nexport class Base { load(): Item { return new Item() } }\n";
const RUN: &str = "export function run(a: unknown, b: number): void {}\n";
const GLOBALS: &str = "interface Shared { id: number }\n";

#[test]
fn every_sequence_of_typescript_edits_equals_a_fresh_build() {
    let mut project = Fixture::new(&[
        ("web/base.ts", PARTS),
        ("web/globals.ts", GLOBALS),
        ("web/index.ts", INDEX),
        ("web/page.ts", PAGE),
        ("web/run.ts", RUN),
    ]);
    let now = project.now();
    let at = |quote: &str| ask(&now, "web/page.ts", PAGE, quote);
    assert_eq!(at("page.|load"), ["web/base.ts:2:21 load"]);
    assert_eq!(at(").|show"), ["web/base.ts:1:21 show"]);
    assert_eq!(at("|go(tool"), ["web/run.ts:1:17 run"]);
    assert_eq!(at("size.|id"), ["web/globals.ts:1:20 id"]);
    assert_eq!(at("{ |tool }"), ["External"]);
    everything(&now);
    let body = PARTS.replace("return new Item()", "const item = new Item(); return item");
    project.edit("web/base.ts", Some(&body));
    // Nobody else reads what stands inside a function.
    assert_eq!((project.last.changed_keys, project.last.dropped_results, project.last.kept_results), (0, 1, 4));
    let variants = [
        // Another base, a member that moves up, and a syntax error.
        ("web/base.ts", texts([Some(PARTS), None, Some(&PARTS.replace("load", "open")), Some("export class Base {")])),
        // Without the star, with a name that comes from two modules, and with an alias.
        (
            "web/index.ts",
            texts([
                Some(INDEX),
                Some("export { run } from './run'\n"),
                Some("export * from './base'\nexport * from './run'\nexport * from './other'\n"),
                Some("export { Item as Base } from './base'\nexport { default as run } from './run'\n"),
            ]),
        ),
        (
            "web/run.ts",
            texts([Some(RUN), None, Some("export default function run() {}\n"), Some("module.exports = 1\n")]),
        ),
        // A script becomes a module, and a second script declares the same global name.
        ("web/globals.ts", texts([Some(GLOBALS), None, Some(&format!("{GLOBALS}export {{}}\n")), Some("")])),
        ("web/more.ts", texts([None, Some(GLOBALS), Some("interface Shared { size: number }\n"), None])),
        ("web/other.ts", texts([None, Some(RUN), Some(PARTS), Some("import('./base')\n")])),
        ("web/index.js", texts([None, Some("export const Base = 1\n"), None, None])),
        (
            "package.json",
            texts([
                None,
                Some(r#"{ "name": "app", "exports": "./web/base.ts" }"#),
                Some(r##"{ "imports": { "#base": "./web/base.ts" } }"##),
                Some("{"),
            ]),
        ),
        ("node_modules", texts([None, Some("/p"), Some(""), Some("/p/web")])),
        (
            "tsconfig.json",
            texts([
                None,
                Some(r#"{ "extends": "./tsconfig.base.json" }"#),
                Some(r#"{ "compilerOptions": { "paths": { "@/*": ["./web/*", "./far/*"] } } }"#),
                Some("{"),
            ]),
        ),
        (
            "tsconfig.base.json",
            texts([None, Some(r#"{ "compilerOptions": { "baseUrl": "web" } }"#), Some("{}"), Some("[")]),
        ),
        ("far/more.ts", texts([None, Some("export class Base {}\n"), Some("module.exports = { Base: 1 }\n"), Some("")])),
        ("web/mapped.ts", texts([
            Some("import { Base } from '@/more'\nimport { Base as Item } from 'base'\nnew Base(new Item())\n"),
            Some("import { Base } from 'app'\nimport { Item } from '#base'\nnew Base(new Item())\n"),
            Some("import { Item } from './index'\ndeclare module './index' { interface Item { more: 1 } }\nlet item: Item\nitem.more\n"),
            None,
        ])),
        // Files that nobody lists come and go with those that import them.
        ("web/base.json", texts([None, Some("{}"), Some("[]"), None])),
        ("ignored/base.ts", texts([None, Some(PARTS), Some("export {}\n"), None])),
        ("web/beside.ts", texts([
            Some("import { Base } from './base'\nimport more from '../ignored/base'\nnew Base(more)\n"),
            Some("import data from './base.json'\nimport { Base } from '../ignored/base'\nnew Base(data)\n"),
            Some("export * from '../ignored/base'\n"),
            None,
        ])),
        ("web/page.ts", texts([Some(PAGE), Some(&format!("\n{PAGE}")), Some(&PAGE.replace("extends Base", "")), None])),
    ];
    try_edits(project, &variants);
}

/// Each pair differs in one thing that another file can see. Files that were resolved before the edit must hear of it,
/// in both directions.
fn try_differences(name: &str, others: &[(&str, &str)], pairs: &[(&str, &str)]) {
    for (one, other) in pairs {
        for (before, after) in [(one, other), (other, one)] {
            let files: Vec<_> = others.iter().copied().chain([(name, *before)]).collect();
            let mut project = Fixture::new(&files);
            everything(&project.now());
            let new = project.edit(name, Some(after));
            // What a module passes on has no rows. Whoever asked for a name of it is asked again.
            let is_heard = project.last.changed_keys > 0 || project.last.dropped_results > 1;
            assert!(is_heard, "nobody hears that\n{before}\nbecomes\n{after}");
            assert_eq!(everything(&new), everything(&project.fresh()), "{before}\nbecomes\n{after}");
        }
    }
}

#[test]
fn whatever_another_typescript_file_can_see_of_a_declaration_is_compared() {
    let user = "import * as lib from './lib'\nimport it, { one, Two } from './lib'\nlib.one.id\nlib.one.at.id\none().id\none(it).then\none[0].id\nnew one().id\nit.id\nclass Mine extends Two { run() { this.id; this.more.id } }\nlet two: Two\ntwo.id\ntwo.more.id\nMine.make().id\nlib.Two.make().id\nlib.inner.deep.id\nlet part: lib.A\npart.id\n";
    let kit = "export interface A { id: number; more: B }\nexport interface B { id: string; more: A }\nexport class C { id = 1; at = new D(); static make(): D { return new D() } }\nexport class D { id = 2; more = 1 }\nexport namespace N { export interface A { id: boolean } }\n";
    let globals = "interface G { id: number }\ninterface H { id: string }\n";
    let from = "import { A, B, C, D, N } from './kit'\n";
    let lib = |rest: &str| format!("{from}{rest}\n");
    // Each row is one difference: of a written type, of how a name in it is bound, of a signature, a base or an export.
    let rows = [
        ["export let one: A", "export let one: B"],
        ["export let one: N.A", "export let one: A"],
        ["export let one: A['more']", "export let one: A"],
        [
            "interface P { v: { id: 1 } } interface Q { p: P } export let one: Q.p",
            "interface P { v: { id: 1 } } interface Q { p: P } export let one: Q['p']",
        ],
        ["export let one: G", "export let one: H"],
        ["export let one: G", "interface G { id: 1 } export let one: G"],
        ["export let one: C", "export let one = C"],
        ["export let one = new C()", "export let one = C"],
        ["export let one: A[]", "export let one: A"],
        ["export let one: Promise<A>", "export let one: Promise<B>"],
        ["export let one: () => A", "export let one: A"],
        ["export let one: typeof C", "export let one: C"],
        ["export let one = { id: 1 }", "export let one = { at: { id: 1 } }"],
        ["export let one = 1", "export let one = { id: 1 }"],
        ["export function one(): A { throw 1 }", "export function one(): B { throw 1 }"],
        ["export function one(): A { throw 1 }", "export function one<A>(): A { throw 1 }"],
        ["export function one(a?: A) { return a }", "export function one(a: A) { return a }"],
        ["export function one(a: A) { return a }", "export function one(...a: A[]) { return a }"],
        ["export function one(a: A) { return a }", "export let one = (a: A) => a"],
        [
            "export const one = new C(); export class Two { id = 1 }",
            "export const one = new C(); export class Two { at = 1 }",
        ],
        ["export class Two { id: A }", "export class Two { static id: A }"],
        ["export class Two extends C {}", "export class Two extends D {}"],
        ["export class Two extends C {}", "export class Two implements C {}"],
        ["export interface Two { id: 1 }", "export class Two { id: 1 }"],
        ["export type Two = A", "export type Two = B"],
        ["export class Two { static make(): C { throw 1 } }", "export class Two { static make(): D { throw 1 } }"],
        ["let one = new C(); export { one }", "let one = new C(); export { one as two }"],
        ["export * from './kit'", "export * from './globals'"],
        ["export { A as Two } from './kit'", "export { B as Two } from './kit'"],
        ["export * as inner from './kit'", "export namespace inner { export let deep: A }"],
        ["export namespace inner { export let deep: A }", "export namespace inner { export let deep: B }"],
        [
            "export namespace inner { interface A { id: 1 } export let deep: A }",
            "export namespace inner { export let deep: A }",
        ],
        ["export let one: A", "export let one: A; one("],
    ];
    let pairs: Vec<_> = rows.iter().map(|[one, other]| (lib(one), lib(other))).collect();
    let pairs: Vec<_> = pairs.iter().map(|(one, other)| (one.as_str(), other.as_str())).collect();
    try_differences("lib.ts", &[("user.ts", user), ("kit.ts", kit), ("globals.ts", globals)], &pairs);
}

#[test]
fn whatever_another_go_file_can_see_of_a_declaration_is_compared() {
    let user = "//go:build fast\n\npackage lib\n\nimport \"example.com/lib\"\n\nfunc use(two Two) {\n\tOne.ID = 1\n\tOne().ID = 1\n\tOne[0].ID = 1\n\ta, b := One()\n\ta.ID, b.ID = 1, 1\n\ttwo.ID = 1\n\ttwo.Run().ID = 1\n\t_ = Two{ID: 1}\n\tlib.One.ID = 1\n}\n";
    let kit = "package lib\n\ntype A struct{ ID int }\n\nfunc (a A) Run() B { return B{} }\n\ntype B struct{ ID string }\n\nfunc (b B) Run() A { return A{} }\n";
    let rows = [
        ["var One A", "var One B"],
        ["var One A", "var One *A"],
        ["var One A", "var One []A"],
        ["var One = A{}", "var One = B{}"],
        ["var One map[string]A", "var One map[A]B"],
        ["var One = A{}.Run()", "var One = B{}.Run()"],
        ["func One() A { panic(1) }", "func One() B { panic(1) }"],
        ["func One() (A, B) { panic(1) }", "func One() (B, A) { panic(1) }"],
        ["func One(a A) A { return a }", "func One(a ...A) A { return a[0] }"],
        ["type Two = A", "type Two A"],
        ["type Two struct{ A }", "type Two struct{ B }"],
        ["type Two struct{ A }", "type Two struct{ a A }"],
        ["type Two struct{ ID int }", "type Two interface{ ID() }"],
        [
            "type Two struct{}\n\nfunc (t Two) Run() A { panic(1) }",
            "type Two struct{}\n\nfunc (t Two) Run() B { panic(1) }",
        ],
        ["type Two struct{}\n\nfunc (t Two) Run() A { panic(1) }", "type Two struct{}\n\nfunc Run() A { panic(1) }"],
        ["type Two struct{ ID int }", "type Two struct{ ID int"],
    ];
    let mut pairs: Vec<_> = rows
        .iter()
        .map(|[one, other]| (format!("package lib\n\n{one}\n"), format!("package lib\n\n{other}\n")))
        .collect();
    // The build of a file and its package are seen as well.
    let one = "package lib\n\nvar One A\n";
    pairs.push((one.into(), format!("//go:build !fast\n\n{one}")));
    pairs.push((format!("//go:build fast\n\n{one}"), format!("//go:build !fast\n\n{one}")));
    pairs.push((one.into(), one.replace("package lib", "package other")));
    let pairs: Vec<_> = pairs.iter().map(|(one, other)| (one.as_str(), other.as_str())).collect();
    let module = "module example.com\n";
    try_differences("lib/lib.go", &[("lib/user.go", user), ("lib/kit.go", kit), ("go.mod", module)], &pairs);
}

/// Where two spellings are one file, a new spelling moves the file in path order and shows in every answer.
#[test]
fn another_spelling_of_a_path_is_an_edit() {
    let main = "package main\n\nimport \"example.com/lib\"\n\nfunc main() { lib.F() }\n";
    let files = [
        ("go.mod", "module example.com\n"),
        ("lib/a.go", "package lib\n\nfunc F() {}\n"),
        ("lib/b.go", "package lib\n\nfunc G() {}\n"),
        ("main.go", main),
    ];
    // A file that is no test any more, or stands before the others now, can be the one that an import shows.
    for (from, to) in [("lib/b.go", "lib/B.go"), ("lib/a.go", "lib/a_test.go"), ("lib/a.go", "lib/Z.go")] {
        let mut project = Fixture::on_disk(&files, true);
        let before = everything(&project.now());
        let old = project.now();
        let new = project.rename(from, to);
        assert_eq!(everything(&new), everything(&project.fresh()), "{from} becomes {to}");
        assert_eq!(everything(&old), before);
        let back = project.rename(to, from);
        assert_eq!(everything(&back), before, "{to} becomes {from}");
    }
    let mut project = Fixture::on_disk(&[("lib/A_Test.go", files[1].1), files[0], files[2], files[3]], true);
    everything(&project.now());
    let new = project.rename("lib/A_Test.go", "lib/A_test.go");
    assert_eq!(everything(&new), everything(&project.fresh()));
}

/// Two updates start from one state, finish in the other order, and neither shows in the other or in the state itself.
#[test]
fn updates_of_one_state_do_not_see_each_other() {
    let project = workspace();
    let base = project.now();
    let before = everything(&base);
    let (mut left, mut right) = (project.clone(), project.clone());
    left.write("lib/lib.go", Some(&LIB.replace("New", "Make")));
    left.write("app/left.go", Some("package main\n\nfunc left() { helper() }\n"));
    right.write("lib/base.go", None);
    right.write("app/right.go", Some("package main\n\nfunc right() { helper() }\n"));
    let (first, second) = (left.start(), right.start());
    let (second, _) = second.finish();
    let (first, _) = first.finish();
    assert_eq!(everything(&first), everything(&left.fresh()));
    assert_eq!(everything(&second), everything(&right.fresh()));
    assert_eq!(everything(&base), before);
    // Whichever of them counts as the newest, the next update starts well.
    for mut next in [left, right] {
        assert_eq!(everything(&next.edit("lib/base.go", Some(BASE))), everything(&next.fresh()));
    }
}

#[test]
fn an_update_that_cannot_finish_leaves_its_base_alone() {
    let mut project = workspace();
    let base = project.now();
    let before = everything(&base);
    project.write("lib/lib.go", Some(&LIB.replace("New", "Make")));
    let started = project.start();
    assert_eq!(started.texts.len(), 1);
    let text = started.texts[0].clone();
    let wrong = [vec![], vec![text.clone(), text]];
    for texts in wrong {
        assert_eq!(started.update.finish(texts, Vec::new(), 1).err(), Some(UpdateError::WrongTexts));
    }
    let listing = Listing { path: "/p/lib/lib.go".into(), language: None, signature: None };
    let twice = Update::new(&base, vec![listing.clone(), listing]);
    assert_eq!(twice.finish(Vec::new(), Vec::new(), 1).err(), Some(UpdateError::Repeated));
    assert_eq!(everything(&base), before);
    assert_eq!(everything(&started.finish().0), everything(&project.fresh()));
}

/// The signature is taken before the text is read. A file that changes in between must not pass for what it was when it
/// changes back.
#[test]
fn a_text_that_is_not_what_its_signature_names_is_read_again() {
    let mut project = workspace();
    let edited = LIB.replace("New", "Make");
    project.write("lib/lib.go", Some(&edited));
    let mut started = project.start();
    started.texts[0] = Reading { text: Some(LIB.to_string()), script: None, is_signed: false, is_utf8: true };
    let (raced, _) = project.take_over(&started);
    assert_ne!(everything(&raced), everything(&project.fresh()));
    // Nothing is written in between, and still the file is read again.
    assert_eq!(everything(&project.build()), everything(&project.fresh()));
    assert_eq!(project.last.lowered, 1);
    project.build();
    assert_eq!(project.last.lowered, 0);
}

/// Numbers of deleted files are not dragged along for ever, and generations that use them keep working.
#[test]
fn a_project_that_lost_most_of_its_files_starts_over() {
    let extra: Vec<_> =
        (0..200).map(|index| (format!("app/x{index}.go"), format!("package main\n\nfunc x{index}() {{}}\n"))).collect();
    let mut project = workspace();
    extra.iter().for_each(|(path, text)| project.write(path, Some(text)));
    let full = project.edit("app/last.go", Some("package main\n\nfunc last() { x7() }\n"));
    assert!(full.numbers().len() > 200);
    let before = everything(&full);
    extra.iter().for_each(|(path, _)| project.write(path, None));
    let small = project.edit("app/x7.go", Some("package main\n\nfunc x7() {}\n"));
    assert_eq!(everything(&small), everything(&project.fresh()));
    let next = project.edit("app/helpers.go", Some(HELPERS));
    assert!(next.numbers().len() < 20, "{} numbers", next.numbers().len());
    assert_eq!(everything(&next), everything(&project.fresh()));
    assert_eq!(everything(&full), before);
}
