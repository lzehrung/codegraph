//! An update must give what a fresh build gives, redo little, and leave older generations alone.

use super::support::{ask, everything, Fixture};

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

fn show(generation: &crate::engine::generation::Generation) -> [Vec<String>; 3] {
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

#[test]
fn manifests_and_missing_files_are_read_like_any_other_entry() {
    let mut project = workspace();
    let first = project.now();
    let moved = project.edit("go.work", Some(&WORK.replace("./lib", "./other")));
    assert_eq!(show(&moved), [["other/lib.go:11:6 New"], ["other/lib.go:9:15 Get"], ["other/lib.go:5:15 Show"]]);
    assert_eq!(everything(&moved), everything(&project.fresh()));
    let alone = project.edit("go.work", None);
    assert_eq!(show(&alone)[0], ["External"]);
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
type Variants<'t> = (&'t str, [Option<String>; 4]);

/// Any order of edits, with some generations asked in between and some not, ends where a fresh build starts. Now and
/// then an older generation is asked again and must still say what it said.
fn try_edits(mut project: Fixture, variants: &[Variants]) {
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

fn texts<const N: usize>(texts: [Option<&str>; N]) -> [Option<String>; N] {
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
        ("package.json", texts([None, Some("kit\n"), Some("other\n@app\n"), Some("")])),
        ("web/page.ts", texts([Some(PAGE), Some(&format!("\n{PAGE}")), Some(&PAGE.replace("extends Base", "")), None])),
    ];
    try_edits(project, &variants);
}
