//! Every name of a text has a role, a reason to have none, or stays an open question that keeps lists incomplete.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tree_sitter::Node;

use super::support::{ask, describe, file_id, language_of, on_deep_stack, place, uses_of, Fixture};
use crate::engine::answers::{is_type, module_references, references, Declared, ModuleName, Purpose, References};
use crate::engine::facts::testing::{parts, read_arms, with_defect, with_rules, with_table, Defect};
use crate::engine::facts::{lower, Decl, Family, FileFacts, Flags, Language, Place, Roles, Term, Usage, LANGUAGES};
use crate::engine::generation::Generation;
use crate::engine::rules::{At, Rules};
use crate::engine::tables::FileId;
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
const TEXT: [&str; 40] = [
    "character_literal_content",
    "comment",
    // The body of a function in SQL. No list of a SQL name is complete as long as nobody reads it.
    "dollar_quoted_string",
    "escape_sequence",
    "escape_string_literal",
    "float",
    "float_literal",
    "format_specifier",
    "hash_bang_line",
    "heredoc_identifier",
    "html_character_reference",
    "html_comment",
    "imaginary_literal",
    "int_literal",
    "integer",
    "interpreted_string_literal",
    "interpreted_string_literal_content",
    "interpolation_format_clause",
    "jsx_text",
    "number",
    "preproc_arg",
    "preproc_endregion",
    "preproc_pragma",
    "preproc_region",
    "raw_string_content",
    "raw_string_literal",
    "string_literal",
    "raw_string_literal_content",
    "regex_flags",
    "regex_pattern",
    "rune_literal",
    "string",
    "string_content",
    "string_fragment",
    "string_literal_content",
    "string_literal_encoding",
    "string_start",
    "template_literal_type",
    "template_string",
    "verbatim_string_literal",
];

/// Tokens of Ruby that are a name with its marks, as `@size`, `:size` and `size?` are.
const RUBY_NAMES: [&str; 7] = [
    "class_variable",
    "constant",
    "global_variable",
    "hash_key_symbol",
    "identifier",
    "instance_variable",
    "simple_symbol",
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
        let is_word = each.is_alphanumeric() || unicode_ident::is_xid_continue(each);
        let is_part = is_word || matches!(each, '_' | '$' | '#' | '\\' | '\u{200c}' | '\u{200d}');
        if joins && (is_part || escapes || closes) {
            found.last_mut().unwrap().end = at + each.len_utf8();
        } else if is_part {
            found.push(at..at + each.len_utf8());
        }
    }
    // A backslash alone only joins two lines.
    found.retain(|word| text[word.clone()] != *"\\");
    found
}

fn is_reserved(leaf: Node, word: &str, language: Language) -> bool {
    let is_name = leaf.kind().ends_with("identifier")
        || ["implicit_parameter", "label_name", "literal_suffix"].contains(&leaf.kind())
        || language == Language::Ruby && RUBY_NAMES.contains(&leaf.kind())
        || language.family() == Family::Scss && matches!(leaf.kind(),
            "class_name" | "id_name" | "variable_name" | "function_name" | "module_name")
        || language == Language::Php && matches!(leaf.kind(), "name" | "variable_name");
    match language.family() {
        Family::Go => leaf.kind() == "fallthrough_statement",
        // `undefined` is a name everywhere but in a type.
        Family::Ecma if leaf.kind() == "undefined" => leaf.parent().is_some_and(|up| up.kind() == "literal_type"),
        Family::Ecma => !is_name && RESERVED.contains(&word),
        Family::Rust => !is_name && !matches!(leaf.kind(), "self" | "crate" | "super"),
        // It calls the method with the name of the one around it.
        Family::Ruby if leaf.kind() == "super" => false,
        Family::Python | Family::CSharp | Family::Jvm | Family::Cpp | Family::Ruby | Family::Terraform | Family::Sql | Family::Zig | Family::Scss | Family::Swift | Family::Php => {
            // The parser skipped what stands directly in an error, or in the file itself.
            let is_skipped = leaf.child_count() > 0 && (leaf.is_error() || leaf.parent().is_none());
            !is_name && !is_skipped
        }
    }
}

/// Finds the words that need an account from the text, and only asks the tree what a word belongs to.
fn to_account_for(text: &str, root: Node, language: Language, path: &Path) -> BTreeSet<(usize, usize)> {
    // A Sass selector is one whole token; an id in CSS has a named child after '#'.
    let selector = |leaf: Node| {
        let is_selector = |n: Node| matches!(n.kind(), "class_selector" | "id_selector" | "placeholder_selector");
        if language == Language::Scss {
            let node = if is_selector(leaf) { leaf } else { leaf.parent()? };
            return (is_selector(node) && node.named_child_count() == 0 && !node.has_error())
                .then(|| node.start_byte() + 1..node.end_byte());
        }
        if matches!(language, Language::Css | Language::LessCss) && leaf.kind() == "id_selector" {
            return leaf.named_child(leaf.named_child_count().checked_sub(1)? as u32)
                .filter(|name| name.kind() == "id_name").map(|name| name.byte_range());
        }
        None
    };
    // `<custom-element>` is one name of several words, and `@class` one with a mark.
    let whole = |word: Range<usize>| {
        let node = root.descendant_for_byte_range(word.start, word.end).unwrap();
        if language.family() == Family::Scss {
            if let Some(range) = selector(node) { return range; }
            // A CSS parser error can split a color into an anonymous hash and a number.
            if node.is_error() && text[word.clone()].starts_with('#') {
                if let Some(hash) = node.descendant_for_byte_range(word.start, word.start + 1).filter(|n| n.kind() == "#") {
                    return hash.byte_range();
                }
            }
            if matches!(node.kind(), "variable_name" | "function_name" | "module_name" | "class_name" | "id_name") {
                return node.byte_range();
            }
        }
        if language == Language::Rust {
            if let Some(parent) = node.parent().filter(|part| matches!(part.kind(), "lifetime" | "label")) {
                return parent.byte_range();
            }
        }
        // `${name}` in a text of PHP
        if let Some(parent) = node.parent().filter(|of| language == Language::Php && of.kind() == "dynamic_variable_name") {
            return parent.byte_range();
        }
        let leaf = node.byte_range();
        if language == Language::Kotlin && text[leaf.clone()].starts_with('`') && text[leaf.clone()].ends_with('`') {
            return leaf;
        }
        if node.kind() == "quoted_identifier" {
            return leaf;
        }
        if language == Language::Ruby && RUBY_NAMES.contains(&node.kind()) {
            return leaf.start + usize::from(node.kind() == "simple_symbol")..leaf.end;
        }
        let is_marked = text[leaf.clone()].starts_with('@') && leaf.start + 1 == word.start;
        let has_parts = text[leaf.clone()].contains('-');
        if is_marked || has_parts && text[leaf.clone()].split('-').all(|part| words(part).len() == 1) {
            leaf
        } else {
            word
        }
    };
    let needs_account = |word: &Range<usize>| {
        let leaf = root.descendant_for_byte_range(word.start, word.end).unwrap();
        let mut around = std::iter::successors(Some(leaf), |node| node.parent());
        // A secondary constructor puts its declaration on a keyword, not an identifier.
        if selector(leaf).is_some() { return true; }
        // `self` in front of `::` names a class.
        if leaf.parent().is_some_and(|of| of.kind() == "relative_scope") {
            return true;
        }
        let secondary = leaf.kind() == "constructor" && leaf.parent().is_some_and(|p| p.kind() == "secondary_constructor");
        if language == Language::Kotlin && (leaf.kind() == "label" || secondary) {
            return true;
        }
        // The anonymous token at the start of this@Owner also names a
        // receiver. Require its own account, separate from the label.
        if language == Language::Kotlin && &text[word.clone()] == "this"
            && around.clone().take(2).any(|node| node.kind() == "this_expression")
        {
            return true;
        }
        // An identifier followed by a rejected combining mark spans a parent
        // expression. Require an account for the whole word even inside a call.
        if language == Language::Kotlin && leaf.has_error() {
            let first = leaf.descendant_for_byte_range(word.start, word.start + 1);
            if first.is_some_and(|part| part.kind() == "identifier" && part.end_byte() < word.end) {
                return true;
            }
        }
        // A lone field of a Zig enum or union can be spelled like a built-in type.
        if language == Language::Zig
            && leaf.kind() == "builtin_type"
            && around.clone().nth(2).is_some_and(|owner| matches!(owner.kind(), "enum_declaration" | "union_declaration"))
            && leaf.parent().is_some_and(|field| field.child_by_field_name("name") == Some(leaf))
        {
            return true;
        }
        if TEXT.contains(&leaf.kind()) || text[word.clone()].starts_with(|first: char| first.is_numeric()) {
            return false;
        }
        let is_keyword = !leaf.is_named() || is_reserved(leaf, &text[word.clone()], language);
        !is_keyword || !leaf.is_named() && around.any(|node| node.is_error())
    };
    // The backslash introducing a Swift key path is punctuation, not
    // the start of an escape inside its first identifier.
    let key_path = |mut word: Range<usize>| {
        if language == Language::Swift && text[word.clone()].starts_with('\\') {
            word.start += 1;
        }
        word
    };
    // In PHP a backslash stands between two names.
    let parts_of = |word: Range<usize>| {
        let mut start = word.start;
        let ends = if language == Language::Php { text[word.clone()].split('\\').collect() } else { vec![&text[word]] };
        ends.into_iter().filter_map(move |part| {
            let own = start..start + part.len();
            start = own.end + 1;
            (!part.is_empty()).then_some(own)
        })
    };
    let mut names: BTreeSet<_> = words(text).into_iter().flat_map(parts_of).map(key_path).filter(needs_account).map(whole)
        .map(|word| (word.start, word.end)).collect();
    if language.family() == Family::Scss {
        // The word walk sees the variable inside a selector pattern, not the pattern itself.
        // A CSS Module also spells names as plain values in a composition.
        let module = path.file_stem().is_some_and(|stem| stem.to_string_lossy().ends_with(".module"));
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            if matches!(node.kind(), "class_selector" | "id_selector" | "placeholder_selector")
                && !node.has_error() && node.named_children(&mut node.walk()).any(|n| n.kind() == "interpolation")
            {
                names.insert((node.start_byte() + 1, node.end_byte()));
            }
            if module && node.kind() == "plain_value" && node.parent().is_some_and(|p| {
                p.named_child(0).is_some_and(|first| first.kind() == "property_name" && &text[first.byte_range()] == "composes")
            }) && &text[node.byte_range()] != "from" {
                names.insert((node.start_byte(), node.end_byte()));
            }
            pending.extend(node.named_children(&mut node.walk()));
        }
    }
    names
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
        let (mut missing, mut invented_names) = (Vec::new(), Vec::new());
        for path in &files {
            let language = path.to_str().and_then(language_of).unwrap();
            // Its rules leave out most of the text on purpose.
            if language == Language::TerraformValues {
                continue;
            }
            let text = std::fs::read_to_string(path).unwrap();
            let language = language.of_text(&text);
            let (id, grammar) = language.grammar().unwrap();
            let (facts, problem) = lower(language, path.to_str().unwrap(), &text, None);
            // Of what a build leaves out, each word is an open name.
            let text = read_arms(language, &text);
            let mut tree = parse_source(&text, id, &grammar).unwrap();
            assert_eq!(problem, None, "{}", path.display());
            // Macros stand as words in a text that the parser got without them.
            let raw = to_account_for(&text, tree.root_node(), language, path);
            if let Some(mended) = language.rules().mended.and_then(|mended| mended(&text, tree.root_node())) {
                tree = parse_source(&mended.text, id, &grammar).unwrap();
            }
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
            let expected = to_account_for(&text, tree.root_node(), language, path);
            let show = |only: Vec<&(usize, usize)>| {
                let at = |&&(start, end): &&(usize, usize)| {
                    format!("{}:{} {}", path.display(), text[..start].matches('\n').count() + 1, &text[start..end])
                };
                only.iter().map(at).collect::<Vec<_>>()
            };
            // The name of a member and the address of a module can be strings, which the walk over the words does not
            // expect, and the parser makes up a name without text where one is missing.
            let is_quoted =
                |start: usize| text.as_bytes()[start.saturating_sub(1)..=start].iter().any(|at| b"\"'`".contains(at));
            // So can a type between quotes, of which each word is a name. In `f"\\u{name}"` the walk sees an escape.
            let is_text = |start: usize, end: usize| {
                let leaf = tree.root_node().descendant_for_byte_range(start, end);
                // A word that means something in other places stands inside of the name that it is here.
                let is_name = |node: Node| {
                    matches!(node.kind(), "identifier" | "implicit_parameter" | "computed_property_name" | "destructor_name")
                        && node.byte_range() == (start..end)
                };
                leaf.is_some_and(|leaf| {
                    matches!(
                        leaf.kind(),
                        "comment" | "block_comment" | "string_content" | "preproc_arg" | "system_lib_string" | "template_literal"
                    )
                        || language == Language::Rust
                            && matches!(leaf.kind(), "doc_comment" | "[" | "?" | "integer_literal")
                        // Most keywords of SQL can be names, and the parser says so only in the node around one. The body of
                        // a function is code in a string.
                        || language == Language::Sql
                            && (leaf.kind().starts_with("kw_") || matches!(leaf.kind(), "dollar_quoted_string" | "string_literal"))
                        || is_name(leaf)
                        || leaf.parent().is_some_and(is_name)
                })
            };
            let is_blank = |start: usize, end: usize| text[start..end].trim().is_empty();
            // The `value` of an accessor, an indexer and an operator have no other place than the word that makes them. Ruby
            // has methods with the name of an operator.
            let makes_value = |start: usize, end: usize| {
                let word = &text[start..end];
                let is_sign = !word.contains(char::is_alphanumeric);
                let is_maker = ["add", "init", "remove", "set", "this", "implicit", "true", "false"].contains(&word);
                language == Language::CSharp && (is_sign || is_maker) || language == Language::Ruby && is_sign
                    || language == Language::Swift && (is_sign || matches!(word, "init" | "deinit" | "subscript"))
            };
            let is_known = |(start, end): &&(usize, usize)| {
                is_blank(*start, *end) || is_quoted(*start) || is_text(*start, *end) || makes_value(*start, *end)
            };
            let invented = accounted.difference(&expected).filter(|at| !is_known(at) && !raw.contains(at));
            missing.extend(show(expected.difference(&accounted).collect()));
            invented_names.extend(show(invented.collect()));
        }
        assert_eq!((missing, invented_names), (vec![], vec![]));
        println!("{} files: {roles} roles, {excluded} excluded, {open} open", files.len());
    });
}

/// The declarations of a project with what belongs to each and whether that is claimed to be all, by place, and its
/// modules, by name. A rename claims so of its edits, and those change other declarations as well.
fn lists(generation: &Generation, purpose: Purpose) -> BTreeMap<String, (BTreeSet<String>, bool)> {
    let mut lists = BTreeMap::new();
    let at = |file: FileId, start: u32| place(generation, file, start, "");
    let mut add = |of: String, found: References| {
        let is_claimed = found.is_complete() && found.obstacles.is_empty();
        let used = found.sites.iter().map(|site| {
            let facts = generation.facts(site.file).unwrap();
            at(site.file, facts.uses[site.at].span.start)
        });
        let others = found.twins.iter().filter(|_| purpose == Purpose::Rename);
        let others = others.map(|twin| at(twin.file, twin.get(generation).unwrap().span.start));
        lists.insert(of, (used.chain(others).collect(), is_claimed));
    };
    for &file in generation.listed() {
        let Some(facts) = generation.facts(file) else { continue };
        let is_listed = |each: &Decl| each.narrows.is_none() && !is_nameless(facts, each);
        for (decl, each) in facts.decls.iter().filter(|(_, each)| is_listed(each)) {
            add(at(file, each.span.start), references(generation, Declared { file, decl }, purpose, 1));
        }
        // Nobody asks for a new name of a module.
        if purpose == Purpose::Rename {
            continue;
        }
        let imports: Vec<_> = match facts.language.family() {
            Family::Go => facts.imports.ids().map(Some).collect(),
            Family::Ecma | Family::Python | Family::Rust => vec![None],
            Family::CSharp | Family::Jvm | Family::Cpp | Family::Ruby | Family::Terraform | Family::Sql | Family::Zig | Family::Scss | Family::Swift | Family::Php => Vec::new(),
        };
        for import in imports {
            let found = module_references(generation, ModuleName { file, import }, 1);
            add(format!("module {}{import:?}", at(file, 0)), found);
        }
    }
    lists
}

/// Whether the parser made up the declaration, or a test had it forgotten.
fn is_nameless(facts: &FileFacts, decl: &Decl) -> bool {
    facts.text(decl.name).is_empty()
}

/// What each name leads to, for the names that lead somewhere.
fn targets(generation: &Generation) -> BTreeMap<(String, usize), String> {
    let mut found = BTreeMap::new();
    for &file in generation.listed() {
        let Some(facts) = generation.facts(file) else { continue };
        let results = generation.results(file).unwrap();
        for (id, each) in facts.uses.iter() {
            let target = describe(generation, file, results.of(id));
            // Whether it can be something else as well is the business of the lists.
            let is_known = |part: &&str| part.contains(':') || part.starts_with("module ");
            let known: Vec<_> = target.split(" + ").filter(is_known).collect();
            let target = known.join(" + ");
            if !target.is_empty() {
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

const PURPOSES: [Purpose; 2] = [Purpose::Read, Purpose::Rename];

fn built(files: &[(String, String)]) -> Arc<Generation> {
    let files: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    Fixture::new(&files).now()
}

/// A small project of the fixtures, with everything that it answers.
struct Whole {
    root: String,
    files: Vec<(String, String)>,
    now: Arc<Generation>,
    targets: BTreeMap<(String, usize), String>,
    lists: [BTreeMap<String, (BTreeSet<String>, bool)>; 2],
}

impl Whole {
    fn new(root: String, files: Vec<(String, String)>) -> Self {
        let now = built(&files);
        let (targets, lists) = (targets(&now), PURPOSES.map(|purpose| lists(&now, purpose)));
        Self { root, files, now, targets, lists }
    }

    /// Every project with a file that the engine reads, whatever the language.
    fn all() -> Vec<Self> {
        let folders = |at: PathBuf| {
            let entries = std::fs::read_dir(at).into_iter().flatten().flatten().map(|entry| entry.path());
            entries.filter(|path| path.is_dir()).collect::<Vec<_>>()
        };
        let cases = folders(repository("accuracy")).into_iter().map(|language| language.join("cases"));
        let roots = folders(repository("edge-corpus")).into_iter().chain(cases).flat_map(folders);
        let read = |root: PathBuf| {
            let mut paths = Vec::new();
            source_files(&root, &mut paths);
            let is_empty = paths.is_empty();
            paths.push(root.join("go.mod"));
            let name = |path: &PathBuf| path.strip_prefix(&root).unwrap().to_str().unwrap().replace('\\', "/");
            let files = paths.iter().map(|path| (name(path), std::fs::read_to_string(path).unwrap_or_default()));
            (!is_empty).then(|| Self::new(root.display().to_string(), files.collect()))
        };
        roots.filter_map(read).collect()
    }

    fn sources(&self) -> impl Iterator<Item = (FileId, Language, &str)> {
        let sources = self.files.iter().filter_map(|(path, text)| Some((path, language_of(path)?, text.as_str())));
        sources.map(|(path, language, text)| (file_id(&self.now, path), language, text))
    }

    /// What the project answers wrongly when it is built without something. An answer may be missing then, and a list may
    /// lose its claim, but nothing else may change, and no list may claim what it did not claim before.
    fn wrong_without(&self, what: &str, broken: &Generation) -> Vec<String> {
        let root = &self.root;
        let mut wrong = Vec::new();
        // Nobody knows then that a module hands out a class in its own place, so the name of that opens the module.
        let hides_values = ["assignment_expression", "expression_statement"].contains(&what);
        for ((at, _), target) in targets(broken) {
            let mut meant = (0..).map_while(|role| self.targets.get(&(at.clone(), role)));
            // An overload without its implementation stands for itself, and both have one list.
            let list = |target: &str| self.lists[0].get(&target[..=target.rfind(' ').unwrap()]);
            let is_module = target.starts_with("module ");
            let is_same = |meant: &String| meant.contains(&target) || !is_module && list(meant) == list(&target);
            // `:=` assigns to a name of the same block, and nobody knows of one in a statement that is not read.
            let is_reused = what == "receive_statement" && at.starts_with("short.go:7");
            // The first write that is read declares a variable, wherever the text says that it has one already.
            let is_write = ["assignment", "function_definition", "global_statement", "nonlocal_statement"]
                .contains(&what)
                && at.contains(".py:");
            let is_reused =
                is_reused || is_write && target.starts_with(at.rsplit_once(':').unwrap().0.split_once(':').unwrap().0);
            // Ruby includes a module with a call, so nobody knows of the module without the rule for calls.
            let is_reused = is_reused || what == "call" && at.contains(".rb:");
            // What can be one of several is an open question.
            let is_reused = is_reused || target.starts_with("one of ");
            if !is_reused && !(is_module && hides_values) && !meant.any(is_same) {
                wrong.push(format!("without {what}, {at} in {root} leads to {target}"));
            }
        }
        for (purpose, all) in PURPOSES.into_iter().zip(&self.lists) {
            // What stands against a rename can hang on a form and not on a name, and is gone with the rule for the form.
            let is_same = |(used, was_claimed): &(BTreeSet<_>, _), now: &BTreeSet<_>, of_module: bool| {
                // `Price.Companion` leads to the class only by the rule for its unnamed companion.
                let is_hidden = what == "companion_object" && now.is_subset(used);
                // The path of an `#include` is a plain string, so nobody knows then that a class stands in another file.
                let is_hidden = is_hidden || what == "preproc_include" && purpose == Purpose::Rename && now.is_empty();
                let is_same = used == now || is_hidden || of_module && hides_values && used.is_subset(now);
                // A text is no name to the parser, so only the rule for it knows that it can be the one of a constant.
                is_same && (*was_claimed || purpose == Purpose::Rename || what == "string")
            };
            for (decl, (used, _)) in lists(broken, purpose).into_iter().filter(|(_, (_, is_claimed))| *is_claimed) {
                let all = all.get(&decl);
                if !all.is_some_and(|all| is_same(all, &used, decl.starts_with("module "))) {
                    wrong.push(format!("without {what}, {purpose:?} of {decl} in {root} is {used:?}, not {all:?}"));
                }
            }
        }
        wrong
    }
}

/// Checks every project, side by side.
fn check_all(projects: Vec<Whole>, wrong: impl Fn(&Whole) -> Vec<String> + Sync) {
    let wrong: Vec<_> = std::thread::scope(|scope| {
        let checks: Vec<_> = projects.iter().map(|project| scope.spawn(|| wrong(project))).collect();
        checks.into_iter().flat_map(|check| check.join().unwrap()).collect()
    });
    assert!(wrong.is_empty(), "{} wrong answers\n{}", wrong.len(), wrong.join("\n"));
}

/// Takes away the rule for one kind of node after the other. The names in it then have no role.
#[test]
fn a_missing_rule_costs_answers_and_never_makes_a_wrong_one() {
    check_all(Whole::all(), |project| {
        let mut kinds = BTreeSet::new();
        for (_, language, text) in project.sources() {
            // No rule belongs to one kind of its nodes.
            if language == Language::TerraformValues {
                continue;
            }
            let language = language.of_text(text);
            let (id, grammar) = language.grammar().unwrap();
            let tree = parse_source(text, id, &grammar).unwrap();
            kinds_in(tree.root_node(), &mut kinds);
        }
        let without = |kind: String| {
            let broken = with_defect(Defect::NoRule(kind.clone()), || built(&project.files));
            project.wrong_without(&kind, &broken)
        };
        kinds.into_iter().flat_map(without).collect()
    });
}

/// Forms that no fixture has, and two members of one name wherever a token declares the nearer one.
const FORMS: [(&str, &str); 7] = [
    ("theme.module.css", ".card { color: red; } @media print { .card { color: black; } }"),
    ("forms.less", "@import 'theme.module.css'; #page > .card { color: red; }"),
    (
        "forms.ts",
        "interface Box { size: number; 'a b': number; open(): void }
let size = 1
export function fill(box: Box): Box {
  ({ size } = box)
  return { ['size']: size, 'a b': 2, 'open'() {} }
}
export function measure(box: Box) {
  const { size = 3 } = box
  return size
}
declare const box: Box
const short = { ...box, size }, plain = { ...box, size: 2 }, computed = { ...box, ['size']: 3 }
short.size + plain.size + computed.size
const method = { ...box, open() {} }
method.open()
class Shelf { size = 1 }
class Shop extends Shelf { constructor(readonly size: number) { super(); this.size } }
",
    ),
    (
        "kit.ts",
        "export interface Page { id: 1 }
export type Alias = { inner: 1 }
export class Shop { size = 1 }
export enum Color { Red }
export namespace Lib { export interface Own { id: 1 } }
export function run(value: string): void {}
",
    ),
    (
        "blocks.ts",
        "declare module './kit' {
  interface Page { far: 1; 'last-name': 1; go(page: Page): void; deep: { low: 1 } }
  export interface Fresh<T> { it: T }
  type Alias = { inner: 1; outer: 1 }
  class Shop { size: number; static make: 1; open(): void }
  abstract class Base { abstract go(): void }
  enum Color { Red, Blue = 1 }
  namespace Lib { interface Own { extra: 1 } const made: 1 }
  function run(value: string): void
  const one: 1, two: { three: 1 }
}
declare global {
  interface Window { app: 1 }
  type Short = { long: 1 }
  var shared: 1
}
export {}
",
    ),
    (
        "user.ts",
        "import { Color, Fresh, Lib, one, Page, run, Shop, two } from './kit'
export function show(page: Page, shop: Shop, own: Lib.Own, fresh: Fresh<Page>) {
  page.far + page.id + page['last-name'] + page.deep.low + own.extra + own.id + Lib.made + two.three + one
  page.go(fresh.it), shop.open(), run('x')
  return shop.size + Shop.make + Color.Blue + Color.Red
}
",
    ),
    (
        "forms.go",
        "package forms

type Repo struct{ ID int }
type Box[T any] struct{ Value T }
type Deep struct{ Repo, Box int }
type Shop struct {
	Repo
	Box[int]
	Deep
}

func id(shop Shop) int { return shop.Repo.ID + shop.Box.Value }
",
    ),
];

/// Takes back every use of every project once, as if a rule had forgotten it. So no list of forms can be out of date: a
/// family whose `roles` do not know one that its rules serve fails here.
#[test]
fn a_forgotten_use_leaves_a_doubt() {
    let mut projects = Whole::all();
    projects.push(Whole::new("FORMS".into(), FORMS.map(|(path, text)| (path.into(), text.into())).into()));
    // Every way in which a call names a parameter.
    let calls = super::calls::PROGRAM.map(|(path, short)| (path.into(), super::order::code(short)));
    projects.push(Whole::new("PROGRAM".into(), calls.into()));
    let found: BTreeSet<_> =
        projects.iter().flat_map(|project| project.sources().map(|(_, each, _)| each.id())).collect();
    assert_eq!(found, LANGUAGES.map(|each| each.id()).into(), "a language has no project among the fixtures");
    check_all(projects, wrong_when_forgotten);
}

fn wrong_when_forgotten(project: &Whole) -> Vec<String> {
    let mut wrong = Vec::new();
    for (file, language, text) in project.sources() {
        let facts = project.now.facts(file).unwrap();
        let source: Arc<str> = text.into();
        for (_, each) in facts.uses.iter() {
            // Without its name a type would have no members either, and those are not taken back here.
            let is_type = matches!(each.place, Place::Declaration(decl) if is_type(facts.decls[decl].kind));
            // The same goes for what another name stands for.
            let is_type = is_type || matches!(each.place, Place::Declaration(decl) if facts.decls[decl].flags.has(Flags::ALIAS));
            if is_type || matches!(each.place, Place::Excluded(_) | Place::Unplaced) {
                continue;
            }
            let (start, role) = (each.span.start, Roles::of(each.place, &facts.decls));
            // `Kit::SIZE = 1` declares the name in `Kit`, wherever it stands. Without a role, it can be a name of the scopes
            // around it, and nobody knows of `Kit`.
            let is_behind = text.get(..start as usize).is_some_and(|before| before.ends_with("::"));
            if language == Language::Ruby && is_behind && matches!(each.place, Place::Declaration(_)) {
                continue;
            }
            // The same for a text that can be the name of a constant: `class_name: "Row"`.
            let is_text = language == Language::Ruby && each.usage == Usage::Type;
            if is_text && matches!(each.place, Place::Member(of) if facts.terms[of] == Term::Unknown) {
                continue;
            }
            let defect = Defect::Forgets { source: source.clone(), start, role };
            let broken = with_defect(defect, || built(&project.files));
            let what = format!("{role:?} at {}", place(&project.now, file, start, ""));
            wrong.extend(project.wrong_without(&what, &broken));
        }
    }
    wrong
}

/// Takes away what the family says about one place after the other.
#[test]
fn a_place_that_nobody_describes_leaves_doubts() {
    check_all(Whole::all(), |project| {
        let rules = project.sources().next().unwrap().1.rules();
        let without = |at: At| {
            let reach = rules.reach.iter().copied().filter(|(each, _)| *each != at).collect::<Vec<_>>();
            let broken = with_table(Rules { reach: reach.leak(), ..*rules }, || built(&project.files));
            project.wrong_without(&format!("{at:?}"), &broken)
        };
        rules.reach.iter().flat_map(|(at, _)| without(*at)).collect()
    });
}

/// The uses of the first declaration behind `|` in the first file.
fn used(files: &[(&str, &str)], quote: &str, purpose: Purpose) -> Vec<String> {
    uses_of(&Fixture::new(files).now(), files[0].0, files[0].1, quote, purpose)
}

/// `object[flag ? "one" : "two"]` and `Pick<Type, "one">` name a member that nobody works out. The string is no use, but it is
/// a doubt for whatever the object has under this name, and for everything if nobody knows the object. Everywhere else a
/// string is a value.
#[test]
fn a_string_that_can_be_the_name_of_a_member_is_a_doubt() {
    let kit = "export interface Row { id: number; 'last-name': string }\nexport function id() {}\n";
    let head = "import * as kit from './kit'\ndeclare const row: kit.Row, flag: boolean, find: (key: string) => 'id'\n";
    let doubts = |path: &str, line: &str, quote: &str| {
        let user = format!("{head}{line}\n");
        let uses = used(&[("kit.ts", kit), (path, &user)], quote, Purpose::Read);
        uses.iter().filter(|each| each.starts_with("OpenUse(")).count()
    };
    // For the two members and the function.
    let names = [
        ("type A = kit.Row['id' | 'last-name']", [true, true, false]),
        ("type A<K> = kit.Row[K extends string ? 'id' : 'last-name']", [true, true, false]),
        ("type A = Pick<kit.Row, 'id' | ('last-name')>", [true, true, false]),
        ("const a = { [flag ? 'id' : 'last-name']: 1 }", [true, true, false]),
        ("const { [flag ? 'id' : 'last-name']: a } = row", [true, true, false]),
        ("class A { [flag ? 'id' : 'last-name'] = 1 }", [true, true, false]),
        ("row[flag ? 'id' : 'last-name']", [true, true, false]),
        ("row[(flag && 'last-name') || 'id']", [true, true, false]),
        ("row[find('x') ?? 'last-name' ?? 'id' as 'id']", [true, true, false]),
        ("function go(it) { return it[flag ? 'id' : 'last-name'] }", [true, true, true]),
        ("kit[flag ? 'id' : 'name']", [false, false, true]),
        ("const own = { id: 1, 'last-name': 2 }\nown[flag ? 'id' : 'last-name']", [false, false, false]),
        ("declare const map: Map<string, number>\nmap[flag ? 'id' : 'last-name']", [false, false, false]),
        ("const { [flag ? 'id' : 'last-name']: a } = { id: 1, 'last-name': 2 }", [false, false, false]),
        ("type Own = { id: 1; 'last-name': 2 }\ntype A = Own['id' | 'last-name']", [false, false, false]),
        ("function go(it: kit.Row | { id: 1 }) { return it[flag ? 'id' : 'last-name'] }", [true, true, true]),
    ];
    for (line, expected) in names {
        for quote in ["|id:", "|last-name", "|id()"] {
            let uses = used(&[("kit.ts", kit), ("user.ts", &format!("{head}{line}\n"))], quote, Purpose::Read);
            assert_eq!(uses.len(), doubts("user.ts", line, quote), "a string is a use in {line}");
        }
        let found = || ["|id:", "|last-name", "|id()"].map(|quote| doubts("user.ts", line, quote) > 0);
        assert_eq!(found(), expected, "{line}");
        // It stays one if nobody reads the form around it.
        for kind in ["subscript_expression", "lookup_type", "generic_type", "lexical_declaration", "class_declaration"]
        {
            let found = with_defect(Defect::NoRule(kind.into()), found);
            assert!(found.iter().zip(expected).all(|(found, expected)| *found || !expected), "{line} without {kind}");
        }
    }
    let own = [
        ("kit.ts", "export * as all from './kit'\n"),
        ("user.ts", "import * as kit from './kit'\nkit[1 ? 'all' : '']\n"),
    ];
    assert_eq!(ask(&Fixture::new(&own).now(), "user.ts", own[1].1, "'|all"), ["one of module kit.ts"]);
    // The same goes for an object of the file itself, also inside a function.
    for (around, line) in [(["", ""], 2), (["function go(flag) {\n", "}\n"], 3)] {
        let lists = around.join("const lists = { one: [], two: [] }\nlists[flag ? 'one' : 'two'].push(1)\n");
        for (quote, at) in [("|one:", "15 one"), ("|two:", "23 two")] {
            let expected = format!("OpenUse(Unsupported) own.js:{line}:{at}");
            assert_eq!(used(&[("own.js", &lists)], quote, Purpose::Read), [expected]);
        }
    }
    let values = [
        "const a: 'id' | 'last-name' = 'id'",
        "row[find('id')]",
        "row[row.id + 'id']",
        "row[find('x') === 'id' ? 0 : 1]",
        "type A = Set<{ kind: 'id' }>",
        "type A = Set<(kind: 'id') => 'last-name'>",
        "declare module 'id' {}",
        "import data from './data.json' with { type: 'id' }",
    ];
    for line in values {
        let found = ["|id:", "|last-name", "|id()"].map(|quote| doubts("user.ts", line, quote));
        assert_eq!(found, [0; 3], "{line}");
    }
    assert_eq!(doubts("user.js", "const { a } = require('id')", "|id:"), 0);
}

#[test]
fn every_way_to_write_a_use_is_found() {
    let cases: [(&str, &str, &str, &[&str]); 12] = [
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
        // Only the word before a parameter of a constructor makes it a field.
        ("a.ts", "class Job { run(readonly name: string) { return name } }", "|name:", &["1:49 name"]),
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

/// The compiler takes the key of a second literal for the one of the first if something wants a value of its type. Otherwise
/// each of them has a property of its own.
#[test]
fn a_literal_whose_type_is_wanted_shares_its_keys() {
    let take = "import { options, make } from './kit'\nfunction take(some: TYPE) {}\ntake({ size: 2 })\n";
    let typed = |ty: &str| take.replace("TYPE", ty);
    let kits = [
        "export const options = { size: 1 }\n",
        "export const options = { inner: { size: 1 } }\n",
        "export const options = create({ size: 1 })\n",
        "export const options = one ? { size: 1 } : [{ size: 1 }]\n",
        "export function make() {\n  const made = { size: 1 }\n  return made\n}\n",
        "export const options = { outer: { inner: { size: 1 } } }\n",
        "export const options = { make() {\n  return { size: 1 }\n} }\n",
        "export const options = { outer: { ...(one ? { size: 1 } : {}) } }\n",
        "export const options = { made: run(() => {\n  const made = { size: 1 }\n  return made\n}) }\n",
    ];
    let rows = [
        (kits[0], typed("Partial<typeof options>"), true),
        (kits[0], typed("ReturnType<typeof make>"), false),
        (kits[0], typed("object"), false),
        (kits[1], typed("typeof options"), true),
        (kits[1], typed("typeof options.inner"), true),
        (kits[2], typed("typeof options"), true),
        (kits[2], typed("object") + "options.start()\n", false),
        (kits[2], typed("object") + "options({ size: 3 })\n", true),
        (kits[3], typed("typeof options"), true),
        (kits[4], typed("ReturnType<typeof make>"), true),
        (kits[4], typed("object") + "make()\n", false),
        (kits[5], typed("typeof options"), true),
        (kits[5], typed("typeof make"), false),
        (kits[6], typed("typeof options"), true),
        (kits[7], typed("typeof options"), true),
        (kits[7], typed("object"), false),
        (kits[8], typed("typeof options"), true),
        ("let options = { size: 1 }\noptions = { size: 2 }\n", String::new(), true),
        ("let options = { size: 1 }\nother = { size: 2 }\n", String::new(), false),
        ("function take(options = { size: 1 }) {}\ntake({ size: 2 })\n", String::new(), true),
        ("const [state, setState] = useState({ size: 1 })\nsetState({ size: 2 })\n", String::new(), true),
        ("const [state, setState] = useState({ size: 1 })\nother({ size: 2 })\n", String::new(), false),
    ];
    for (kit, user, is_wanted) in rows {
        let found = used(&[("kit.ts", kit), ("use.ts", &user)], "|size", Purpose::Read);
        assert_eq!(found.iter().any(|each| each.starts_with("OpenUse(")), is_wanted, "{kit}{user}{found:?}");
    }
}

#[test]
fn a_name_that_nobody_understands_keeps_lists_open() {
    let broken = [("a.ts", "function run() {}\nfunction walk() {}\nrun(")];
    assert_eq!(used(&broken, "|run()", Purpose::Read), ["SyntaxError a.ts:3:1 run"]);
    // The error is about one name, not about the file.
    assert_eq!(used(&broken, "|walk", Purpose::Read), [""; 0]);
    // To read on, the parser puts a `?.` between the two and makes the second a member.
    let guessed = [("a.ts", "function walk() {}\nlet in_use = 1\ndescribe_the_state()in_use")];
    assert_eq!(used(&guessed, "|in_use = ", Purpose::Read), ["SyntaxError a.ts:3:21 in_use"]);
    assert_eq!(used(&guessed, "|walk", Purpose::Read), [""; 0]);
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
    // Any object can be the one that holds the names of all scripts.
    let scripts = [("app.js", "var app = 1, page = 2\n"), ("b.js", "function go(host) { return host.app }\n")];
    assert_eq!(used(&scripts, "|app", Purpose::Read), ["OpenUse(UnknownReceiver) b.js:1:33 app"]);
    assert_eq!(used(&scripts, "|page", Purpose::Read), [""; 0]);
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

/// A file can only have a value of a type that it gets by an import, or that another file gives away without one.
#[test]
fn a_value_comes_by_an_import_or_from_a_file_that_gives_it_away() {
    let kit = ("kit.ts", "export interface Box { size: number }\nexport declare function make(): Box\n");
    let user = ("user.ts", "import { pick } from 'outside'\npick((it) => it.size)\n");
    let seen = |more: &[(&str, &str)], purpose| used(&[&[kit, user], more].concat(), "|size", purpose);
    let doubt = ["OpenUse(UnknownReceiver) user.ts:2:17 size"];
    let apart =
        [("own.ts", "import type { Box } from './kit'\nexport type Own = Box\n"), ("one.d.ts", "declare var one: 1\n")];
    assert_eq!(seen(&apart, Purpose::Read), [""; 0]);
    // Typed code can have the value as `any`, which the compiler does not follow and a new name still breaks.
    assert_eq!(seen(&apart, Purpose::Rename), doubt);
    let deep = format!("export const deep = {}{}", "[".repeat(5000), "]".repeat(5000));
    let space = "import type { Box } from './kit'\nexport namespace Own { export type A = Box }\n";
    let ways: [&[(&str, &str)]; 8] = [
        &[("all.d.ts", "declare var own: import('./kit').Box\n")],
        &[("all.ts", "import type { Box } from './kit'\ndeclare global { type Own = Box }\n")],
        &[("all.ts", "import type { Box } from './kit'\ndeclare module 'outside' { interface Own { it: Box } }\n")],
        &[("all.d.ts", "export { Box } from './kit'\nexport as namespace Kit\n")],
        &[("own.ts", &space.replace("Own", "JSX"))],
        &[("own.ts", space), ("jsx-runtime.ts", "export type { Own as JSX } from './own'\n")],
        &[("own.ts", space), ("jsx-runtime.ts", "export * as JSX from './own'\n")],
        &[("deep.ts", &deep)],
    ];
    for way in ways {
        assert_eq!(seen(way, Purpose::Read), doubt, "{}", way[0].0);
    }
    // A block can use what the module exports to which it adds.
    let block = "export {}\ndeclare module './kit' { interface More { one: Box['size']; two: ReturnType<typeof make>['size'] } }\n";
    let inside = ["more.ts:2:53 size", "OpenUse(UnknownReceiver) more.ts:2:91 size"];
    assert_eq!(seen(&[("more.ts", block)], Purpose::Read), inside);
    // A type from outside can hold what every file gets, and a class from outside hands on what it is given.
    let window = [
        ("all.ts", "import type { Box } from './kit'\ndeclare global { interface Window { own: Box } }\n"),
        ("page.ts", "export const own = document.body.size\n"),
    ];
    assert_eq!(seen(&window, Purpose::Read)[0], "OpenUse(UnknownReceiver) page.ts:1:34 size");
    let map = "import type { Box } from './kit'\nexport const read = (it: Box) => new Map([['a', it]]).get('a').size\n";
    assert_eq!(seen(&[("map.ts", map)], Purpose::Read), ["OpenUse(UnknownReceiver) map.ts:2:64 size"]);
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

#[test]
fn static_imports_search_by_name() {
    use crate::engine::work::{counted, Work};

    for extension in [false, true] {
        let steps = [150, 300, 600].map(|size| {
            let mut source = String::new();
            for n in 0..size {
                source.push_str(&format!("using static C{n};\n"));
            }
            source.push_str("class Site { void Run() {\n");
            let (receiver, param) = if extension { ("value.", "this int value") } else { ("", "") };
            source.push_str("int value = 2;\n");
            for n in 0..size {
                source.push_str(&format!("{receiver}F{n}();\n"));
            }
            source.push_str("} }\n");
            for n in 0..size {
                source.push_str(&format!("static class C{n} {{ public static void F{n}({param}) {{}} }}\n"));
            }
            let now = Fixture::new(&[("site.cs", &source)]).now();
            let (_, counts) = counted(|| now.results(file_id(&now, "site.cs")).unwrap());
            let call = format!("\n{receiver}|F0();");
            assert_eq!(ask(&now, "site.cs", &source, &call), [format!("site.cs:{}:38 F0", 2 * size + 4)]);
            counts[&Work::TableReads] + counts[&Work::RowsSeen] + counts.get(&Work::PartsCompared).copied().unwrap_or(0)
        });
        assert!(steps[0] > 0 && steps.windows(2).all(|pair| pair[1] <= 2 * pair[0]), "{extension}: {steps:?}");
    }
}

#[test]
fn duplicate_names_search_the_asking_build_directory() {
    use crate::engine::work::{counted, Work};
    let call = "package app; import lib.Config; class Main { int port() { return Config.port(); } }";
    let config = "package lib; public class Config { public static int port() { return 1; } }";
    let steps = [20, 40].map(|size| {
        let sources: Vec<_> = (0..size)
            .flat_map(|i| [
                (format!("m{i}/.build-directory"), ""),
                (format!("m{i}/app/Main.java"), call),
                (format!("m{i}/lib/Config.java"), config),
            ]).collect();
        let listed: Vec<_> = sources.iter().map(|(file, text)| (file.as_str(), *text)).collect();
        let now = Fixture::new(&listed).now();
        let (_, work) = counted(|| {
            for i in 0..size {
                let file = format!("m{i}/app/Main.java");
                assert_eq!(ask(&now, &file, call, "Config.|port"), [format!("m{i}/lib/Config.java:1:54 port")]);
            }
        });
        work[&Work::TableReads] + work[&Work::RowsSeen] + work[&Work::PartsCompared]
    });
    assert!(steps[0] > 0 && steps[1] * 10 <= steps[0] * 23, "{steps:?}");
}
