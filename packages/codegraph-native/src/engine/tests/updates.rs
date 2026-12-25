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

/// Any order of edits, with some generations asked in between and some not, ends where a fresh build starts.
#[test]
fn every_sequence_of_edits_equals_a_fresh_build() {
    let variants: [(&str, [Option<String>; 4]); 5] = [
        ("go.work", [Some(WORK.into()), None, Some(WORK.replace("./lib", "./other")), Some("go 1.22\n".into())]),
        (
            "lib/base.go",
            [Some(BASE.into()), None, Some(BASE.replace("Item", "*Item")), Some(BASE.replace("Get", "get"))],
        ),
        ("lib/lib.go", [Some(LIB.into()), Some(format!("// moved\n{LIB}")), Some(LIB.replace("New", "Make")), None]),
        (
            "app/helpers.go",
            [None, Some(HELPERS.into()), Some(HELPERS.replace("helper", "lib")), Some("package other\n".into())],
        ),
        (
            "other/lib.go",
            [Some(OTHER.into()), None, Some(OTHER.replace("Card", "Item")), Some("package lib\n\nfunc (".into())],
        ),
    ];
    let mut project = workspace();
    let mut random: u64 = 7;
    for step in 0..120 {
        // A fixed linear congruential sequence, so that a failure repeats.
        random = random.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        let (path, texts) = &variants[(random >> 33) as usize % variants.len()];
        let new = project.edit(path, texts[(random >> 41) as usize % 4].as_deref());
        if step % 3 != 0 {
            assert_eq!(everything(&new), everything(&project.fresh()), "after step {step}, {path}");
        }
    }
}
