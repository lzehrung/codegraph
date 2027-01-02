//! What the engine cannot read is a gap that answers name, never proof that something is missing.

use std::sync::Arc;

use super::support::{ask, describe, everything, file_id, uses_of, Fixture, UNREAD};
use crate::engine::answers::{definition, graph, references, Answer, Declared, Extent, Purpose};
use crate::engine::arena::Id;
use crate::engine::facts::testing::with_broken_rule;
use crate::engine::facts::{lower, Language, LowerError};
use crate::engine::generation::{Generation, Outcome, MOST_OPEN};
use crate::engine::tables::PathRules;
use crate::engine::update::{Listing, Reading, Update};

const KIT: &str = "export function run() {}\nexport function walk() {}\n";

fn nested(opening: &str, closing: &str, depth: usize) -> String {
    format!("{}{}", opening.repeat(depth), closing.repeat(depth))
}

#[test]
fn opaque_go_files_leave_a_doubt_without_spelling_the_name() {
    let def = "package kit\ntype Box struct{}\nfunc (Box) Run() {}\nfunc own() {}\n";
    let near = format!("package kit\nvar N = {}1{}\n", "(".repeat(540), ")".repeat(540));
    let far = near.replace("package kit", "package other");
    let mut project = Fixture::new(&[("kit/box.go", def), ("kit/large.go", &near), ("other/large.go", &far)]);
    let uses = |generation: &Generation, target| uses_of(generation, "kit/box.go", def, target, Purpose::Read);
    assert_eq!(uses(&project.now(), "|Run"), ["UnreadableFile kit/large.go", "UnreadableFile other/large.go"]);
    assert_eq!(uses(&project.now(), "|own"), ["UnreadableFile kit/large.go"]);
    let fixed = project.edit("kit/large.go", Some("package kit\nvar N = 1\n"));
    assert_eq!(uses(&fixed, "|Run"), ["UnreadableFile other/large.go"]);
    assert!(uses(&fixed, "|own").is_empty());
    assert_eq!(everything(&fixed), everything(&project.fresh()));
}

#[test]
fn one_limit_holds_for_every_way_to_nest() {
    let cases = [
        (Language::Go, format!("package a\n\ntype S []S\n\nvar V = S{}\n", nested("{", "}", 540))),
        (Language::Go, format!("package a\n\nfunc f() {}\n", nested("{", "}", 540))),
        (Language::Go, format!("package a\n\nvar V {}int\n", "[]".repeat(540))),
        (Language::TypeScript, format!("const {} = value", nested("[", "]", 540))),
        (Language::TypeScript, format!("const value = {}", nested("[", "]", 540))),
        (Language::TypeScript, format!("const value = {}1{}", "{a:".repeat(540), "}".repeat(540))),
        (Language::TypeScript, format!("let value: {}string{}", "Array<".repeat(540), ">".repeat(540))),
        (Language::TypeScript, format!("value{}", ".next()".repeat(540))),
        (Language::Tsx, format!("const value = {}{}", "<a>".repeat(540), "</a>".repeat(540))),
        (Language::Python, format!("value = {}\n", nested("[", "]", 540))),
        (Language::Python, format!("value: {}int{}\n", "list[".repeat(540), "]".repeat(540))),
        (Language::Python, format!("value = a{}\n", " | a".repeat(540))),
        (Language::Ruby, format!("value = {}\n", nested("[", "]", 540))),
        (Language::Ruby, format!("value{}\n", ".next".repeat(540))),
        (Language::Ruby, format!("{}{}", "module A\n".repeat(540), "end\n".repeat(540))),
        (Language::Terraform, format!("locals {{\n  value = {}\n}}\n", nested("[", "]", 540))),
        (Language::Terraform, format!("locals {{\n  value = {}local.value{}\n}}\n", "local.value[".repeat(540), "]".repeat(540))),
        (Language::Terraform, format!("{}{}", "a {\n".repeat(540), "}\n".repeat(540))),
        (Language::Sql, format!("select {};\n", nested("(", ")", 540))),
        (Language::Sql, format!("select 1{};\n", " from (select 1".repeat(540) + &") t".repeat(540))),
        (Language::Scss, nested(".card {", "}", 20_000)),
        (Language::Scss, format!("$x: {}1{};", "(".repeat(20_000), ")".repeat(20_000))),
        (Language::Swift, format!("let items: {}Item{}\n", "[".repeat(540), "]".repeat(540))),
        (Language::Swift, format!("func read() {{ x{} }}\n", ".next".repeat(540))),
        (Language::Swift, format!("let x = {}row{}\n", "take(".repeat(540), ")".repeat(540))),
        (Language::Php, format!("<?php\n$row = {};\n", nested("[", "]", 540))),
        (Language::Php, format!("<?php\n$row{};\n", "->next()".repeat(540))),
        (Language::Php, format!("<?php\n$row = {}1{};\n", "take(".repeat(540), ")".repeat(540))),
        (Language::Php, format!("<?php\n$row = {}1;\n", "1 . ".repeat(540))),
        (Language::Zig, format!("const t = {}Item;", "[]".repeat(540))),
        (Language::Zig, format!("test {{ _ = x{}; }}", ".next".repeat(540))),
        (Language::CSharp, format!("class C {{ object V = {}1{}; }}\n", "(".repeat(540), ")".repeat(540))),
        (Language::CSharp, format!("class C {{ {}int{} V; }}\n", "List<".repeat(540), ">".repeat(540))),
    ];
    for (language, source) in cases {
        let (facts, problem) = lower(language, "", &source, None);
        assert_eq!((problem, facts.is_opaque), (Some(LowerError::TooDeep), true), "{}", &source[..40]);
        // The same form at a depth that people write.
        let shallow = source.replace(&"{".repeat(540), "{{{").replace(&"}".repeat(540), "}}}");
        assert!(shallow == source || lower(language, "", &shallow, None).1.is_none());
    }
    let large = format!("{KIT}// {}", "x".repeat(8 * 1024 * 1024));
    assert_eq!(lower(Language::TypeScript, "", &large, None).1, Some(LowerError::TooLarge));
}

/// The parser reads it by itself, so the limit of the file says nothing about it.
#[test]
fn a_type_between_quotes_nests_no_deeper_than_the_stack_allows() {
    for form in ["value: \"#\"", "value = cast(\"#\", None)", "T = TypeVar(\"T\", bound=\"#\")"] {
        let used = |written: String| {
            let source =
                format!("from typing import TypeVar, cast\n\nclass Hit: pass\n\n{}\n", form.replace('#', &written));
            uses_of(&Fixture::new(&[("kit.py", &source)]).now(), "kit.py", &source, "|Hit", Purpose::Read)
        };
        let doubts = |written: String| used(written).iter().filter(|each| each.starts_with("OpenUse")).count();
        let (union, group) =
            (|n: usize| format!("{}Hit", "h | ".repeat(n)), |n| format!("{}Hit{}", "(".repeat(n), ")".repeat(n)));
        assert_eq!((used(union(3)).len(), doubts(union(3)), doubts(group(3))), (1, 0, 0), "{form}");
        // Nobody reads these. So the list is not complete.
        assert_eq!((doubts(union(20_000)), doubts(group(200)), doubts("Hit |".into())), (1, 1, 1), "{form}");
    }
}

/// Three files nobody can read, each for its own reason.
fn unreadable() -> [(&'static str, String, Outcome); 3] {
    let deep = format!("import {{ run }} from './kit'\nrun()\nconst x = {}\n", nested("[", "]", 540));
    let large = format!("import {{ run }} from './kit'\nrun()\n// {}", "x".repeat(8 * 1024 * 1024));
    [
        ("deep", deep, Outcome::Failed(LowerError::TooDeep)),
        ("large", large, Outcome::Failed(LowerError::TooLarge)),
        ("gone", UNREAD.into(), Outcome::NoText),
    ]
}

#[test]
fn a_file_that_nobody_can_read_keeps_lists_open() {
    for (name, text, outcome) in unreadable() {
        let now = Fixture::new(&[("kit.ts", KIT), ("user.ts", &text)]).now();
        let used = |quote: &str| uses_of(&now, "kit.ts", KIT, quote, Purpose::Read);
        let user = file_id(&now, "user.ts");
        assert_eq!(definition(&now, user, 2, 1), Answer::Unavailable(outcome), "{name}");
        assert_eq!(used("|run").len(), 1, "{name}");
        assert!(used("|run")[0].starts_with("UnreadableFile user.ts"), "{name}");
        // The words of a text are known even if nothing else is, so a list without them stays complete.
        assert_eq!(used("|walk").is_empty(), outcome != Outcome::NoText, "{name}");
        if outcome == Outcome::NoText {
            let nobody = Declared { file: user, decl: Id::new(0) };
            assert!(!references(&now, nobody, Purpose::Read, 1).is_complete());
        }
        assert!(graph(&now, &[user], Extent::All, 1).edges.is_empty());
    }
}

/// Where bytes were replaced, another name can have stood. So whatever else a file with such bytes says about a name, it
/// keeps the list open.
#[test]
fn a_file_with_replaced_bytes_keeps_lists_open() {
    let user = "export function use() { const run = 1; return run }\n";
    let base = Arc::new(Generation::empty(PathRules { root: "/p".into(), fold_case: false }, MOST_OPEN));
    let listing = |signature: &str| {
        let each = |(path, signature): (&str, &str)| Listing {
            path: format!("/p/{path}").into(),
            language: Language::from_id("ts"),
            signature: Some(signature.into()),
        };
        [("kit.ts", "kit"), ("user.ts", signature)].map(each).to_vec()
    };
    let used = |generation: &Generation| uses_of(generation, "kit.ts", KIT, "|run", Purpose::Read);
    let read = |base: &Arc<Generation>, signature: &str, is_utf8: bool| {
        let update = Update::new(base, listing(signature));
        let texts = update.stale().iter().map(|&at| Reading {
            text: Some([KIT, user][at].into()),
            script: None,
            is_signed: true,
            is_utf8: is_utf8 || at == 0,
        });
        Arc::new(update.finish(texts.collect(), Vec::new(), 1).unwrap().0)
    };
    let sound = read(&base, "one", true);
    assert_eq!(used(&sound), [""; 0]);
    // The same text, now from replaced bytes, and back.
    let replaced = read(&sound, "two", false);
    assert_eq!(used(&replaced), ["UnreadableFile user.ts"]);
    let news = |now: &Generation, base: &Generation| {
        [base, now].iter().for_each(|each| assert!(each.listed().iter().all(|id| each.imports(*id).is_some())));
        now.news_since(base, now.listed().iter().copied()).len()
    };
    assert_eq!([news(&replaced, &sound), news(&replaced, &replaced)], [1, 0], "a module says how it was read");
    assert_eq!(used(&read(&replaced, "three", true)), [""; 0]);
}

/// The name itself can have been there, but only in a file whose code can get at the declaration.
#[test]
fn replaced_bytes_are_a_doubt_where_code_can_see_the_declaration() {
    let used = |kit: (&str, &str), others: &[(&str, &str)], quote: &str| {
        let files = [&[("go.mod", "module m\n"), kit], others].concat();
        uses_of(&Fixture::new(&files).now(), kit.0, kit.1, quote, Purpose::Read)
    };
    let (kit, barrel) = (("kit.ts", KIT), ("index.ts", "export * as kit from './kit'\n"));
    for user in ["import { walk } from './kit'", "import { kit } from './index'", "import { some } from './nowhere'"] {
        let user = ("user.ts", &*format!("{user} // \u{FFFD}\n"));
        assert_eq!(used(kit, &[barrel, user], "|run"), ["UnreadableFile user.ts"], "{user:?}");
        // Nobody else sees what the module keeps to itself.
        let own = ("kit.ts", "function own() {}\nown()\nexport function walk() {}\n");
        assert_eq!(used(own, &[barrel, user], "|own() "), ["kit.ts:2:1 own"], "{user:?}");
    }
    // Only the build for browsers leads there.
    let conditions =
        r##"{ "type": "module", "imports": { "#kit": { "browser": "./kit.ts", "default": "./other.ts" } } }"##;
    let user = ("user.ts", "import { walk } from '#kit' // \u{FFFD}\n");
    let files = [("package.json", conditions), ("other.ts", "export let walk = 1\n"), user];
    assert_eq!(used(kit, &files, "|run"), ["UnreadableFile user.ts"]);
    let lone = ("lone.ts", "import { other } from './other' // \u{FFFD}\n");
    assert_eq!(used(kit, &[barrel, lone, ("other.ts", "export let other = 1\n")], "|run"), [""; 0]);
    let kit = ("kit/a.go", "package kit\n\nfunc Run() {}\n\nfunc own() {}\n");
    let (near, far) = (("kit/b.go", "package kit // \u{FFFD}\n"), "package main // \u{FFFD}\n\nimport _ \"m/kit\"\n");
    assert_eq!(used(kit, &[near], "|own"), ["UnreadableFile kit/b.go"]);
    assert_eq!(used(kit, &[("main.go", far)], "|Run"), ["UnreadableFile main.go"]);
    assert_eq!(used(kit, &[("main.go", far)], "|own"), [""; 0]);
    assert_eq!(used(kit, &[("main.go", "package main // \u{FFFD}\n")], "|Run"), [""; 0]);
}

/// Whoever imports a default gives it a name, so nothing in the text spells the one of the declaration.
#[test]
fn a_file_that_nobody_can_read_can_take_a_default_export() {
    let deep = format!("const deep = {}\n", nested("[", "]", 540));
    for (path, kit, user) in [
        ("kit.ts", "export default function |run() {}\n", "import go from './kit'"),
        ("kit.js", "function |run() {}\nmodule.exports = run\n", "const go = require('./kit')"),
        ("kit/index.ts", "export default function |run() {}\n", "import go from './kit'"),
    ] {
        let (source, user) = (kit.replace('|', ""), format!("{user}\n{deep}"));
        let now = Fixture::new(&[(path, &source), ("user.ts", &user), ("lone.ts", &deep)]).now();
        let found = uses_of(&now, path, &source, kit.lines().next().unwrap(), Purpose::Read);
        assert_eq!(found.last().map(String::as_str), Some("UnreadableFile user.ts"), "{kit}");
        assert!(!found.iter().any(|line| line.contains("lone.ts")), "{found:?}");
        // An export with a name is spelled by whoever takes it.
        let named = "export function run() {}\n";
        let own = Fixture::new(&[(path, named), ("user.ts", &user)]).now();
        assert_eq!(uses_of(&own, path, named, "|run", Purpose::Read).len(), 0);
    }
}

#[test]
fn an_escaped_name_is_a_word_of_a_file_that_nobody_can_read() {
    for name in [r"r\u0075n", r"r\u{75}n", r"\u{72}un"] {
        let text = format!("import {{ {name} }} from './kit'\n{name}()\nconst x = {}\n", nested("[", "]", 540));
        let now = Fixture::new(&[("kit.ts", KIT), ("user.ts", &text)]).now();
        assert_eq!(uses_of(&now, "kit.ts", KIT, "|run", Purpose::Read), ["UnreadableFile user.ts:1:10 run"], "{name}");
        assert_eq!(uses_of(&now, "kit.ts", KIT, "|walk", Purpose::Read), [""; 0], "{name}");
    }
}

#[test]
fn a_name_from_a_file_that_nobody_can_read_is_not_declared_outside() {
    let user = "import { stop } from './user'\nstop()\nlet shared: Shared\nlet page: Page\n";
    for (name, text, _) in unreadable() {
        let script = text.replace("import { run } from './kit'", "interface Shared { run(): void }");
        let now = Fixture::new(&[("main.ts", user), ("user.ts", &script)]).now();
        assert_eq!(ask(&now, "main.ts", user, "|stop()"), ["Unresolved(UnknownName)"], "{name}");
        let shared = &ask(&now, "main.ts", user, "|Shared")[0];
        assert!(shared.starts_with("Unresolved"), "{name}: {shared}");
        // Only a file without any text could declare every name.
        let page = if name == "gone" { "Unresolved(IncompleteUnit)" } else { "External" };
        assert_eq!(ask(&now, "main.ts", user, "|Page"), [page], "{name}");
    }
}

/// `Store` gets `Close` from `base`, unless a file of the package declares a nearer one.
#[test]
fn an_unreadable_file_of_a_package_can_hide_a_promoted_method() {
    let store = "package store\n\ntype base struct{}\n\nfunc (b base) Close() {}\n\nfunc (b base) Open() {}\n\ntype Store struct{ base }\n\nfunc use(s Store) {\n\ts.Close()\n\ts.Open()\n}\n";
    let asked = |extra: &str| {
        let now = Fixture::new(&[("store/store.go", store), ("store/extra.go", extra)]).now();
        ["s.|Close", "s.|Open"].map(|quote| ask(&now, "store/store.go", store, quote).join(" "))
    };
    let (close, open) = ("store/store.go:5:15 Close", "store/store.go:7:15 Open");
    assert_eq!(asked("package store\n"), [close, open]);
    let hidden = "Unresolved(MayBeHidden)";
    let deep = format!("// Package store.\npackage store\n\nvar deep = []any{}\n\n", nested("{", "}", 540));
    assert_eq!(asked(&format!("{deep}func (s Store) Close() {{}}\n")), [hidden, open]);
    // The words of a file count for its own package only.
    let other = deep.replace("package store", "package other");
    assert_eq!(asked(&format!("{other}func (s Store) Close() {{}}\n")), [close, open]);
    assert_eq!(asked(UNREAD), [hidden, hidden]);
    assert_eq!(asked("func (s Store) Close() {}\n"), [hidden, hidden]);
    // It could also declare a name that nobody else does.
    let user = "package store\n\nfunc use() { other() }\n";
    let other =
        |extra: &str| ask(&Fixture::new(&[("use.go", user), ("extra.go", extra)]).now(), "use.go", user, "|other");
    assert_eq!(other("package store\n"), ["Unresolved(UnknownName)"]);
    assert_eq!(other(UNREAD), ["Unresolved(IncompleteUnit)"]);
}

#[test]
fn a_manifest_that_nobody_can_read_leaves_imports_open() {
    let main =
        "package main\n\nimport (\n\t\"example.com/lib\"\n\t\"fmt\"\n)\n\nfunc main() { fmt.Println(lib.F()) }\n";
    let lib = ("lib/lib.go", "package lib\n\nfunc F() {}\n");
    let asked = |manifests: &[(&str, &str)]| {
        let files: Vec<_> = [("app/main.go", main), lib].into_iter().chain(manifests.iter().copied()).collect();
        ask(&Fixture::new(&files).now(), "app/main.go", main, "|lib.F").join(" ")
    };
    let work = "use ./app\nuse ./lib\n";
    let modules = [("app/go.mod", "module example.com/app"), ("lib/go.mod", "module example.com/lib")];
    assert_eq!(asked(&modules[..1]), "External");
    assert_eq!(asked(&[("go.work", UNREAD), modules[0]]), "Unresolved(MissingModule)");
    assert_eq!(asked(&[("go.work", work), modules[0], modules[1]]), "package");
    assert_eq!(asked(&[("go.work", work), modules[0], ("lib/go.mod", UNREAD)]), "Unresolved(MissingModule)");
}

#[test]
fn a_defect_costs_one_file_and_not_the_project() {
    let user = "import { run } from './kit'\nrun()\nlabel: for (;;) {}\n";
    let files = [("kit.ts", KIT), ("user.ts", user), ("other.ts", "import { walk } from './kit'\nwalk()\n")];
    let whole = Fixture::new(&files);
    let mut project = whole.clone();
    // The rule breaks in the update that brings the label, and works again for the next one.
    project.edit("user.ts", Some("run()"));
    project.write("user.ts", Some(user));
    let now = with_broken_rule("labeled_statement", || project.start().finish().0);
    let broken = file_id(&now, "user.ts");
    assert_eq!(now.file(broken).outcome, Outcome::Failed(LowerError::Failed));
    assert_eq!(uses_of(&now, "kit.ts", KIT, "|run", Purpose::Read), ["UnreadableFile user.ts:1:10 run"]);
    assert_eq!(uses_of(&now, "kit.ts", KIT, "|walk", Purpose::Read).len(), 2);
    assert_eq!(everything(&project.edit("user.ts", Some(user))), everything(&whole.now()));
}

/// Eighty classes that inherit a member, one after the other, are more than anybody follows.
#[test]
fn a_way_that_is_too_long_ends_in_a_named_doubt() {
    let chain = |length: usize| {
        let classes: String = (0..length).map(|at| format!("class C{at} extends C{} {{}}\n", at + 1)).collect();
        let text = format!("export class C{length} {{ f() {{}} }}\n{classes}new C0().f()\n");
        let now = Fixture::new(&[("a.ts", &text)]).now();
        let doubts = uses_of(&now, "a.ts", &text, "{ |f() {}", Purpose::Read);
        (ask(&now, "a.ts", &text, "new C0().|f()").join(" "), doubts)
    };
    assert_eq!(chain(20).0, "a.ts:1:20 f");
    let (target, doubts) = chain(80);
    assert_eq!(target, "Unresolved(TooFar)");
    assert!(doubts.iter().any(|doubt| doubt == "OpenUse(TooFar) a.ts:82:10 f"), "{doubts:?}");
}

#[test]
fn a_module_of_another_language_is_not_searched_by_the_rules_of_this_one() {
    let user = "import { x } from './util.go'\nx()\n";
    let now = Fixture::new(&[("test.ts", user), ("util.go", "package util\n\nfunc x() {}\n")]).now();
    assert_eq!(ask(&now, "test.ts", user, "|x()"), ["Unresolved(Unsupported)"]);
    let file = file_id(&now, "test.ts");
    let (mut uses, results) = (now.facts(file).unwrap().uses.ids(), now.results(file).unwrap());
    assert!(!uses.any(|id| describe(&now, file, results.of(id)).contains("util.go:")));
}

#[test]
fn only_a_refusal_for_size_or_depth_holds_for_the_same_text() {
    for (name, text, outcome) in unreadable() {
        let project = Fixture::new(&[("user.ts", &text)]);
        // The file is as it was. Only a text that could not be loaded is asked for again.
        assert_eq!(project.start().update.stale().len(), usize::from(outcome == Outcome::NoText), "{name}");
    }
}

/// Neither the same signature nor the same bytes vouch for what a rule that broke left behind.
#[test]
fn what_broke_once_is_read_again() {
    let user = "import { run } from './kit'\nrun()\nlabel: for (;;) {}\n";
    let mut project = Fixture::new(&[("kit.ts", KIT), ("user.ts", "run()")]);
    project.write("user.ts", Some(user));
    let failed = with_broken_rule("labeled_statement", || project.take_over(&project.start()).0);
    assert_eq!(failed.file(file_id(&failed, "user.ts")).outcome, Outcome::Failed(LowerError::Failed));
    let retried = project.build();
    assert_eq!(project.last.lowered, 1);
    assert_eq!(everything(&retried), everything(&project.fresh()));
    // Another signature for the same bytes.
    let listing = [("kit.ts", KIT), ("user.ts", "touched")].map(|(path, signature)| Listing {
        path: format!("/p/{path}").into(),
        language: Some(Language::TypeScript),
        signature: Some(signature.into()),
    });
    let update = Update::new(&failed, listing.to_vec());
    let read = |at: usize| Reading { text: Some([KIT, user][at].into()), script: None, is_signed: true, is_utf8: true };
    let texts = update.stale().iter().map(|&at| read(at));
    let (touched, stats) = update.finish(texts.collect(), Vec::new(), 1).unwrap();
    assert_eq!(stats.lowered, 1);
    assert_eq!(everything(&touched), everything(&project.fresh()));
}
