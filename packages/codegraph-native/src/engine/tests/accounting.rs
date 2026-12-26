//! Every name of a text has a role, a reason to have none, or stays an open question that keeps lists incomplete.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::{Path, PathBuf};

use tree_sitter::Node;

use super::support::{ask, describe, language_of, on_deep_stack, place, uses_of, Fixture};
use crate::engine::answers::{references, Declared, Purpose};
use crate::engine::facts::testing::{parts, without_rule};
use crate::engine::facts::{lower, Family, Language, Place};
use crate::engine::generation::Generation;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// Words that name nothing although the grammar wraps them in a token of a kind of their own.
const RESERVED: [&str; 26] = [
    "any",
    "asserts",
    "bigint",
    "boolean",
    "debugger",
    "false",
    "import",
    "never",
    "null",
    "number",
    "object",
    "override",
    "private",
    "protected",
    "public",
    "string",
    "super",
    "symbol",
    "this",
    "true",
    "undefined",
    "unique",
    "unknown",
    "void",
    "is",
    "infer",
];

/// Tokens whose text is no code.
const TEXT: [&str; 21] = [
    "comment",
    "escape_sequence",
    "float_literal",
    "hash_bang_line",
    "html_character_reference",
    "html_comment",
    "imaginary_literal",
    "int_literal",
    "interpreted_string_literal",
    "interpreted_string_literal_content",
    "jsx_text",
    "number",
    "raw_string_literal",
    "raw_string_literal_content",
    "regex_flags",
    "regex_pattern",
    "rune_literal",
    "string",
    "string_fragment",
    "template_literal_type",
    "template_string",
];

/// The words of a text, escapes included.
fn words(text: &str) -> Vec<Range<usize>> {
    let mut found: Vec<Range<usize>> = Vec::new();
    let mut in_escape = false;
    for (at, each) in text.char_indices() {
        let joins = found.last().is_some_and(|word| word.end == at);
        let escapes = joins && text[..at].ends_with("\\u") && each == '{';
        in_escape = escapes || in_escape && each != '}' && joins;
        let closes = joins && each == '}' && text[..at].rfind("\\u{").is_some_and(|open| !text[open..at].contains('}'));
        let is_part = each.is_alphanumeric() || matches!(each, '_' | '$' | '#' | '\\' | '\u{200c}' | '\u{200d}');
        if joins && (is_part || escapes || closes) {
            found.last_mut().unwrap().end = at + each.len_utf8();
        } else if is_part {
            found.push(at..at + each.len_utf8());
        }
    }
    found
}

fn is_reserved(leaf: Node, word: &str, language: Language) -> bool {
    let is_name = leaf.kind().ends_with("identifier") || leaf.kind() == "label_name";
    match language.family() {
        Family::Go => leaf.kind() == "fallthrough_statement",
        // `undefined` is a name everywhere but in a type.
        Family::Ecma if leaf.kind() == "undefined" => leaf.parent().is_some_and(|up| up.kind() == "literal_type"),
        Family::Ecma => !is_name && RESERVED.contains(&word),
    }
}

/// Finds the words that need an account from the text, and only asks the tree what a word belongs to.
fn to_account_for(text: &str, root: Node, language: Language) -> BTreeSet<(usize, usize)> {
    // `<custom-element>` is one name of several words.
    let whole = |word: Range<usize>| {
        let leaf = root.descendant_for_byte_range(word.start, word.end).unwrap().byte_range();
        if text[leaf.clone()].contains('-') && text[leaf.clone()].split('-').all(|part| words(part).len() == 1) {
            leaf
        } else {
            word
        }
    };
    let needs_account = |word: &Range<usize>| {
        let leaf = root.descendant_for_byte_range(word.start, word.end).unwrap();
        let mut around = std::iter::successors(Some(leaf), |node| node.parent());
        if TEXT.contains(&leaf.kind()) || text[word.clone()].starts_with(|first: char| first.is_numeric()) {
            return false;
        }
        let is_keyword = !leaf.is_named() || is_reserved(leaf, &text[word.clone()], language);
        !is_keyword || !leaf.is_named() && around.any(|node| node.is_error())
    };
    words(text).into_iter().filter(needs_account).map(whole).map(|word| (word.start, word.end)).collect()
}

fn source_files(root: &Path, found: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> =
        std::fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
    entries.sort();
    for path in entries {
        let is_hidden = path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.'));
        if path.is_dir() && !is_hidden && !path.ends_with("node_modules") {
            source_files(&path, found);
        } else if path.to_str().and_then(language_of).is_some() {
            found.push(path);
        }
    }
}

fn repository(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests").join(path)
}

/// Every source of the fixtures. `CODEGRAPH_ENGINE_CORPORA` adds whole projects, separated by `;`.
pub(super) fn every_source() -> Vec<PathBuf> {
    let mut files = Vec::new();
    for root in ["edge-corpus", "samples", "accuracy"] {
        source_files(&repository(root), &mut files);
    }
    let corpora = std::env::var("CODEGRAPH_ENGINE_CORPORA").unwrap_or_default();
    corpora.split(';').filter(|root| !root.is_empty()).for_each(|root| source_files(Path::new(root), &mut files));
    assert!(files.len() > 200, "the fixtures are not where they were");
    files
}

#[test]
fn every_name_in_a_text_is_accounted_for() {
    let files = every_source();
    on_deep_stack(move || {
        let (mut roles, mut excluded, mut open) = (0, 0, 0);
        for path in &files {
            let language = path.to_str().and_then(language_of).unwrap();
            let text = std::fs::read_to_string(path).unwrap();
            let grammar = language_for_id(language.id()).unwrap();
            let tree = parse_source(&text, language.id(), &grammar).unwrap();
            let (facts, problem) = lower(language, &text);
            assert_eq!(problem, None, "{}", path.display());
            let bytes: Vec<_> =
                text.char_indices().flat_map(|(at, each)| std::iter::repeat_n(at, each.len_utf16())).collect();
            let byte = |at: u32| bytes.get(at as usize).copied().unwrap_or(text.len());
            let mut accounted = BTreeSet::new();
            for (_, each) in facts.uses.iter() {
                let (start, end) = (byte(each.span.start), byte(each.span.end));
                match each.place {
                    Place::Excluded(_) => excluded += 1,
                    Place::Unplaced => open += 1,
                    _ => roles += 1,
                }
                accounted.insert((start, end));
            }
            let expected = to_account_for(&text, tree.root_node(), language);
            let show = |only: Vec<&(usize, usize)>| {
                let at = |&&(start, end): &&(usize, usize)| {
                    format!("{}:{} {}", path.display(), text[..start].matches('\n').count() + 1, &text[start..end])
                };
                only.iter().map(at).collect::<Vec<_>>()
            };
            // The name of a member can be a string, which the walk over the words does not expect, and the parser makes
            // up a name without text where one is missing.
            let is_known = |(start, end): &&(usize, usize)| text[..*start].ends_with(['"', '\'', '`']) || start == end;
            let invented = accounted.difference(&expected).filter(|at| !is_known(at));
            assert_eq!((show(expected.difference(&accounted).collect()), show(invented.collect())), (vec![], vec![]));
        }
        println!("{} files: {roles} roles, {excluded} excluded, {open} open", files.len());
    });
}

/// The declaration of each list and its uses, by place; on request without the lists that are not called complete.
fn lists(generation: &Generation, purpose: Purpose, with_open: bool) -> BTreeMap<String, BTreeSet<String>> {
    let mut lists = BTreeMap::new();
    for &file in generation.listed() {
        for (decl, each) in generation.facts(file).into_iter().flat_map(|facts| facts.decls.iter()) {
            let found = references(generation, Declared { file, decl }, purpose, 1);
            if each.narrows.is_some() || !with_open && !found.doubts.is_empty() {
                continue;
            }
            let used = found.sites.iter().map(|site| {
                let facts = generation.facts(site.file).unwrap();
                place(generation, site.file, facts.uses[site.at].span.start, "")
            });
            lists.insert(place(generation, file, each.span.start, ""), used.collect());
        }
    }
    lists
}

/// What each name leads to, for the names that lead somewhere.
fn targets(generation: &Generation) -> BTreeMap<(String, usize), String> {
    let mut found = BTreeMap::new();
    for &file in generation.listed() {
        let Some(facts) = generation.facts(file) else { continue };
        let results = generation.results(file).unwrap();
        for (id, each) in facts.uses.iter() {
            let target = describe(generation, file, results.uses[id.index()]);
            if target.contains(':') {
                let at = place(generation, file, each.span.start, "");
                let role = (0..).find(|role| !found.contains_key(&(at.clone(), *role))).unwrap();
                found.insert((at, role), target);
            }
        }
    }
    found
}

fn kinds_in(node: Node, kinds: &mut BTreeSet<String>) {
    kinds.insert(node.kind().to_string());
    parts(node).into_iter().for_each(|part| kinds_in(part, kinds));
}

/// Takes away the rule for one kind of node after the other. The names in it then have no role, so a list may lose its
/// claim to be complete and an answer may be missing, but neither may be wrong.
#[test]
fn a_missing_rule_costs_answers_and_never_makes_a_wrong_one() {
    let mut projects = Vec::new();
    for root in ["edge-corpus/go", "edge-corpus/typescript", "accuracy/go/cases", "accuracy/typescript/cases"] {
        projects.extend(std::fs::read_dir(repository(root)).unwrap().flatten().map(|entry| entry.path()));
    }
    let mut removed = 0;
    let mut wrong = Vec::new();
    for root in projects.iter().filter(|path| path.is_dir()) {
        let mut paths = Vec::new();
        source_files(root, &mut paths);
        let texts: Vec<_> = paths.iter().map(|path| std::fs::read_to_string(path).unwrap()).collect();
        let name = |path: &PathBuf| path.strip_prefix(root).unwrap().to_str().unwrap().replace('\\', "/");
        let names: Vec<_> = paths.iter().map(name).collect();
        let mut files: Vec<_> = names.iter().map(String::as_str).zip(texts.iter().map(String::as_str)).collect();
        let module = std::fs::read_to_string(root.join("go.mod")).unwrap_or_default();
        files.push(("go.mod", &module));
        let mut kinds = BTreeSet::new();
        for (path, text) in files.iter().filter(|(path, _)| *path != "go.mod") {
            let language = language_of(path).unwrap();
            let tree = parse_source(text, language.id(), &language_for_id(language.id()).unwrap()).unwrap();
            kinds_in(tree.root_node(), &mut kinds);
        }
        let whole = Fixture::new(&files).now();
        let purposes = [Purpose::Read, Purpose::Rename];
        let (all_targets, all_lists) = (targets(&whole), purposes.map(|purpose| lists(&whole, purpose, true)));
        for kind in kinds {
            removed += 1;
            let broken = without_rule(&kind, || Fixture::new(&files).now());
            for ((at, _), target) in targets(&broken) {
                let mut meant = (0..).map_while(|role| all_targets.get(&(at.clone(), role)));
                // An overload without its implementation stands for itself, and both have one list.
                let list = |target: &str| all_lists[0].get(&target[..=target.rfind(' ').unwrap()]);
                let is_same = |meant: &String| meant.contains(&target) || list(meant) == list(&target);
                // `:=` assigns to a name of the same block, and nobody knows of one in a statement that is not read.
                let is_reused = kind == "receive_statement" && at.starts_with("short.go:7");
                if !is_reused && !meant.any(is_same) {
                    wrong.push(format!("without {kind}, {at} in {} leads to {target}", root.display()));
                }
            }
            for (purpose, all) in purposes.iter().zip(&all_lists) {
                for (decl, used) in lists(&broken, *purpose, false) {
                    if all.get(&decl).is_none_or(|all| *all != used) {
                        let (at, all) = (root.display(), all.get(&decl));
                        wrong.push(format!("without {kind}, {purpose:?} of {decl} in {at} is {used:?}, not {all:?}"));
                    }
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} wrong answers\n{}", wrong.len(), wrong.join("\n"));
    assert!(removed > 500, "only {removed} rules were taken away");
}

/// The uses of the first declaration behind `|` in the first file.
fn used(files: &[(&str, &str)], quote: &str, purpose: Purpose) -> Vec<String> {
    uses_of(&Fixture::new(files).now(), files[0].0, files[0].1, quote, purpose)
}

#[test]
fn every_way_to_write_a_use_is_found() {
    let cases: [(&str, &str, &str, &[&str]); 11] = [
        (
            "a.ts",
            "function audit(...args: unknown[]) {}\nclass Job { @audit name = 'build' }",
            "|audit(",
            &["2:14 audit"],
        ),
        ("a.ts", "function run() {}\nr\\u0075n()\nr\\u{75}n()", "|run", &["2:1 run", "3:1 run"]),
        (
            "a.ts",
            "class A { run() {} walk() {} }\nnew A()[`run`]()\nnew A()['r\\x75n']()",
            "|run()",
            &["2:10 run", "3:10 run"],
        ),
        ("a.ts", "class A { #key = 1; has(other: object) { return #key in other } }", "|#key = ", &["1:49 #key"]),
        ("a.ts", "function make<T>(value: T) { return value }\nconst one = make<string>", "|make", &["2:13 make"]),
        ("a.ts", "type Row = { id: string }\ntype Id = Row['id']", "|id:", &["2:16 id"]),
        ("a.ts", "namespace Shapes { export type Box = {} }\nlet box = {} as Shapes.Box", "|Box", &["2:24 Box"]),
        ("a.go", "package a\n\ntype Token int\n\ntype _ = Token", "|Token int", &["5:10 Token"]),
        ("a.go", "package a\n\nfunc f(true int) int { return true }", "|true int", &["3:31 true"]),
        ("a.go", "package a\n\nfunc f(string int) int { return string }", "|string int", &["3:33 string"]),
        ("a.go", "package a\n\ntype Token int\n\nvar _ = func(_ Token) {}", "|Token int", &["5:16 Token"]),
    ];
    for (path, text, quote, uses) in cases {
        let expected: Vec<_> = uses.iter().map(|each| format!("{path}:{each}")).collect();
        assert_eq!(used(&[(path, text)], quote, Purpose::Read), expected, "{text}");
        let mut renamed = used(&[(path, text)], quote, Purpose::Rename);
        renamed.retain(|line| !line.starts_with("Member"));
        assert_eq!(renamed, expected, "{text}");
    }
}

#[test]
fn a_name_that_nobody_understands_keeps_lists_open() {
    let broken = [("a.ts", "function run() {}\nfunction walk() {}\nrun(")];
    assert_eq!(used(&broken, "|run()", Purpose::Read), ["SyntaxError a.ts:3:1 run"]);
    // The error is about one name, not about the file.
    assert_eq!(used(&broken, "|walk", Purpose::Read), [""; 0]);
    let user = "import { show } from 'outside'\nimport { Options } from './a'\nshow({ title: 'x', other: 1 })\nconst own = { title: 'y' }\nown.title";
    let options = [("a.ts", "export interface Options { title: string; size: number }"), ("b.ts", user)];
    assert_eq!(used(&options, "|title", Purpose::Read)[0], "OpenUse(UnknownReceiver) b.ts:3:8 title");
    assert_eq!(used(&options, "|size", Purpose::Read), [""; 0]);
    // A file that imports nothing of the type cannot have a value of it.
    let apart = user.replace("'./a'", "'other'");
    assert_eq!(used(&[options[0], ("b.ts", &apart)], "|title", Purpose::Read), [""; 0]);
    let through = [options[0], ("b.ts", &user.replace("'./a'", "'./c'")), ("c.ts", "export * from './a'")];
    assert_eq!(used(&through, "|title", Purpose::Read)[0], "OpenUse(UnknownReceiver) b.ts:3:8 title");
    // The object has the property itself, so its own name for it is no open question.
    assert_eq!(ask(&Fixture::new(&options).now(), "b.ts", user, "own.|title"), ["b.ts:4:15 title"]);
}

/// The key of another literal is a property of its own. The key itself can also be a member of the type that is wanted.
#[test]
fn a_key_of_one_literal_is_no_use_of_another() {
    let kit = "import { take } from 'outside'\nexport const kit = { size: 1 }\ntake({ size: 2 })\n";
    assert_eq!(used(&[("a.ts", kit)], "{ |size: 1", Purpose::Read), [""; 0]);
    assert_eq!(used(&[("a.ts", kit)], "{ |size: 2", Purpose::Read), [""; 0]);
    let typed = [("a.ts", kit), ("b.ts", "export interface Box { size: number }\n")];
    assert_eq!(used(&typed, "{ |size: 2", Purpose::Read), ["OpenUse(UnknownReceiver) a.ts:3:8 size"]);
}

/// A module that nobody can name from here is `External` only when the project proves that it is not its own.
#[test]
fn a_project_that_imports_itself_by_name_leaves_a_doubt() {
    let user = "import * as kit from 'kit'\nimport { stop } from 'other'\nkit.run()\nstop()\nlet it: kit.core.Shape";
    let files = [
        ("src/index.ts", "export function run() {}\nexport function stop() {}\nexport interface Shape {}"),
        ("src/user.ts", user),
        ("package.json", "{ \"name\": \"kit\", \"dependencies\": { \"other\": \"1\" } }"),
    ];
    assert_eq!(used(&files, "|run", Purpose::Read), ["OpenUse(UnknownReceiver) src/user.ts:3:5 run"]);
    assert_eq!(used(&files, "|Shape", Purpose::Read), ["OpenUse(UnknownReceiver) src/user.ts:5:18 Shape"]);
    assert_eq!(used(&files, "|stop", Purpose::Read), [""; 0]);
}
