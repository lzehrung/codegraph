//! What a store keeps of a file must come back as it was, and nothing else may come back.

use std::sync::Arc;

use super::accounting::every_source;
use super::support::{ask, everything, file_id, language_of, on_deep_stack, Fixture};
use crate::engine::answers::{graph, Extent};
use crate::engine::arena::Id;
use crate::engine::facts::testing::{with_broken_rule, ROOT_PATH};
use crate::engine::facts::{
    lower, Among, Base, BaseKind, Binder, Bytes, Flags, Language, Lexical, Marks, Opening, Place, ScopeKind, Standing,
    Stored, Tag,
};
use crate::engine::generation::{Generation, Kept};
use crate::engine::mentions::About;
use crate::engine::name::Name;

const MAIL: &str = "export interface Mail { to: string }\n";

#[test]
fn flag_storage_keeps_all_48_bits() {
    let flags = Flags::from_bits((1_u64 << 47) | (1 << 32)) | Flags::EXPORTED;
    let mut bytes = Vec::new();
    (flags, 41_u32).put(&mut bytes);
    assert_eq!(<(Flags, u32)>::take(&mut bytes.as_slice()), Some((flags, 41)));
}

#[test]
fn declaration_flag_bits_are_distinct_and_match_node() {
    let mut seen = 0_u64;
    for &(name, bit) in Flags::DECLARED_BITS {
        assert!(bit < Flags::WIDTH, "{name} exceeds the declaration flag width");
        let mask = 1_u64 << bit;
        assert_eq!(seen & mask, 0, "{name} shares bit {bit}");
        seen |= mask;
    }

    let modules = include_str!("../../../../../src/engine/modules.ts");
    let (_, node_flags) = modules.split_once("export const FLAG = {").unwrap();
    let (node_flags, _) = node_flags.split_once("} as const;").unwrap();
    for entry in node_flags.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let (node_name, mask) = entry.split_once(": 1 << ").unwrap();
        let bit = mask.trim_end_matches(',').parse::<u32>().unwrap();
        let mut rust_name = String::new();
        for letter in node_name.chars() {
            if letter.is_ascii_uppercase() {
                rust_name.push('_');
            }
            rust_name.push(letter.to_ascii_uppercase());
        }
        assert!(bit < u32::BITS && Flags::DECLARED_BITS.contains(&(rust_name.as_str(), bit)), "{entry}");
    }
}

/// The bytes that a store would have for each listed file, in the order of the listing.
pub(super) fn kept(generation: &Generation) -> Vec<Option<Vec<u8>>> {
    generation.listed().iter().map(|id| generation.file(*id).to_bytes()).collect()
}

/// The same as a store hands them out.
fn stored(bytes: &[Option<Vec<u8>>]) -> Vec<Option<Bytes>> {
    bytes.iter().map(|each| each.clone().map(|each| Arc::new(each) as Bytes)).collect()
}

/// The next process: it gets `bytes` in place of the texts, and reads what they leave open.
pub(super) fn reopen(project: &Fixture, bytes: &[Option<Vec<u8>>]) -> (Arc<Generation>, Vec<usize>) {
    let mut next = project.unread();
    let mut started = next.start();
    assert_eq!(started.update.stale().len(), bytes.len());
    started.update.restore(&stored(bytes), 2);
    let stale = started.update.stale().to_vec();
    started.texts = stale.iter().map(|at| started.texts[*at].clone()).collect();
    let (generation, stats) = next.take_over(&started);
    assert_eq!(stats.lowered as usize, stale.len());
    (generation, stale)
}

const FILES: [(&str, &str); 12] = [
    ("go.mod", "module example.com/kit\n"),
    ("fast.go", "//go:build fast\n\npackage kit\n\nfunc speed() int { return 1 }\n"),
    (
        "kit.go",
        "package kit\n\n// Box holds one.\ntype Box struct{ Item }\n\nfunc (b *Box) Get() Item { return b.Item }\n",
    ),
    ("item.go", "package kit\n\ntype Item struct{ Name string }\n\nvar name = new(Box).Get().Name\n"),
    ("lib.ts", "/** Sends it. */\nexport function send(\u{e9}t\u{e9}: string): void {}\nexport * from \"./types\";\n"),
    (
        "load.cjs",
        "const { send } = require(\"./lib\");\nlet data = require(\"./data.json\");\ndata = send;\nexports.own = data;\n",
    ),
    (
        "more.ts",
        "declare module \"./types\" {\n  interface Mail { copy: string }\n}\n\
         export type Both = import(\"./types\").Mail & { id: string };\nexport default { own: 1 };\n",
    ),
    ("post/__init__.py", "send = None\nif not send:\n    from .box import *\nsend\n"),
    (
        "post/box.py",
        "__all__ = ['Mail', 'send']\n\nclass Mail:\n    to: str = ''\n\ndef send(mail: Mail) -> Mail:\n    return mail\n",
    ),
    (
        "post/main.py",
        "import post.box\nfrom post import box\nsend = 1\nfrom .box import *\nfirst, second = (box.Mail(), 2)\n\
         for each in [box.Mail()]:\n    send(each).to\nfirst.to\npost.box.send(first)\n",
    ),
    ("types.ts", MAIL),
    ("use.ts", "import { send, type Mail } from \"./lib\";\nconst mail: Mail = { to: \"a\" };\nsend(mail.to);\n"),
];

fn opened(generation: &Generation) -> Vec<String> {
    generation.opened().map(|id| generation.file(id).path["/p/".len()..].to_string()).collect()
}

fn project() -> Fixture {
    Fixture::new(&FILES)
}

/// Every fixture, so that two fields or variants in the wrong order are noticed whichever syntax makes them.
#[test]
fn the_facts_of_every_fixture_come_back_as_they_were() {
    on_deep_stack(|| {
        for path in every_source() {
            let text = std::fs::read_to_string(&path).unwrap();
            let (facts, _) = lower(path.to_str().and_then(language_of).unwrap(), path.to_str().unwrap(), &text, None);
            assert!(comes_back(&facts), "{}", path.display());
        }
    });
}

/// Whether all bytes of a value give the same value again.
fn comes_back<T: Stored + std::fmt::Debug>(value: &T) -> bool {
    let mut bytes = Vec::new();
    value.put(&mut bytes);
    let mut rest = bytes.as_slice();
    let back = T::take(&mut rest).unwrap();
    rest.is_empty() && format!("{back:?}") == format!("{value:?}")
}

/// Nobody asks for it in a language where the order of statements means nothing, but every rule goes through the same walk.
#[test]
fn an_import_and_a_base_stand_where_their_statement_does() {
    let lines = |language: Language, source: &str| {
        let (facts, _) = lower(language, "", source, None);
        let line = |place| facts.lines.line_and_column(place).0;
        let imports: Vec<_> = facts.imports.iter().map(|(_, import)| line(import.place)).collect();
        let bases: Vec<_> = facts.bases.iter().map(|base| (line(base.place), facts.scopes[base.scope].kind)).collect();
        (imports, bases)
    };
    let source = "import './a'\nimport {\n  b,\n} from './b'\n\nclass C extends b {}\nconst d = require('./d')\n";
    let (imports, bases) = lines(Language::TypeScript, source);
    assert!(matches!(imports[..], [1, 2..=4, 7]), "{imports:?}");
    assert_eq!(bases, [(6, ScopeKind::Head)]);
    let source = "package kit\n\nimport (\n\t\"fmt\"\n\tother \"os\"\n)\n\ntype Box struct {\n\tfmt.State\n}\n";
    assert_eq!(lines(Language::Go, source), (vec![4, 5], vec![(9, ScopeKind::Type)]));
}

/// Neither language makes these together, and most of them not at all.
#[test]
fn facts_that_no_language_records_yet_come_back_as_they_were() {
    let (mut facts, _) = lower(Language::TypeScript, "", "import { port } from './server'\nstart(port)\n", None);
    let (term, name) = (Id::new(3), facts.imports[Id::new(0)].local);
    facts.imports[Id::new(0)].standing = Standing::Replaced;
    facts.tags = vec![
        (0, Tag { label: name, ..Tag::default() }),
        (7, Tag { parameter: Some(Id::new(300)), marks: Marks::ONLY_NAMED, ..Tag::default() }),
    ];
    let each = vec![Binder::Decl(Id::new(300)), Binder::Import(Id::new(0))];
    let among = facts.among.push(Among { each, is_open: true });
    facts.bases.push(Base { of: ROOT_PATH, kind: BaseKind::Adds, term, at: None, scope: Id::new(0), place: 300 });
    let places = [Place::Argument(term), Place::Also(term)];
    for (each, place) in facts.uses.as_mut_slice().iter_mut().zip(places) {
        each.place = place;
        each.lexical = Lexical::Among(among);
    }
    assert!(comes_back(&facts));
    let argument = Opening::ReceiverOfArgument { call: Id::new(300), argument: 1 };
    for opening in [Opening::MembersOf(term), argument, Opening::Unsaid, Opening::Globs(Id::new(5))] {
        facts.scopes[Id::new(0)].opening = Some(opening);
        assert!(comes_back(&facts));
    }
}

#[test]
fn a_project_from_a_store_is_the_one_that_was_read() {
    let mut project = project();
    let (reopened, stale) = reopen(&project, &kept(&project.now()));
    assert!(stale.is_empty());
    assert_eq!(everything(&reopened), everything(&project.now()));
    // A query that reads the text again has to find out whether it is still the same.
    let file = file_id(&reopened, "types.ts");
    assert!(reopened.holds(file, MAIL) && !reopened.holds(file, &MAIL.replace("to", "by")));
    // What was kept of the others still holds after one of them changed.
    let before = kept(&project.now());
    project.edit("types.ts", Some("export interface Mail { to: number; copy: string }\n"));
    let bytes: Vec<_> =
        kept(&project.now()).into_iter().zip(before).map(|(now, old)| if now == old { old } else { None }).collect();
    let (reopened, stale) = reopen(&project, &bytes);
    assert_eq!(stale.len(), 1);
    assert_eq!(everything(&reopened), everything(&project.fresh()));
}

/// Most questions are about few files. All others stay closed, also one that has just been read.
#[test]
fn a_question_opens_only_the_files_that_it_needs() {
    let files = [
        ("box.ts", "export interface Box { size: number }\n"),
        ("lib.ts", "import { Box } from './box'\nexport declare function open(): Box\n"),
        ("other.ts", "import { open } from './lib'\nopen().size\n"),
        ("user.ts", "import { open } from './lib'\nopen().size\n"),
    ];
    let project = Fixture::with_room(&files, false, 0);
    let (reopened, _) = reopen(&project, &kept(&project.now()));
    let size = |generation: &Generation| ask(generation, "user.ts", files[3].1, "open().|size");
    for state in [project.now(), reopened] {
        state.imports(file_id(&state, "other.ts")).unwrap();
        // Which files have a name is known without any of them.
        assert_eq!(state.mentions().of([About::Name(Name::new("size"))]).len(), 3);
        // The graph opens the files for itself.
        assert_eq!(graph(&state, state.listed(), Extent::All, 1).outer_calls.len(), 2);
        assert!(opened(&state).is_empty() && state.settled().is_none());
        assert_eq!(size(&state), ["box.ts:1:24 size"]);
        // What was worked out before stays, so only the two ends of the answer are needed.
        assert_eq!(opened(&state), ["box.ts", "user.ts"]);
        // The next view still has them, and the one after that only what somebody needed in between.
        let next = state.settled().unwrap();
        assert_eq!(opened(&next), ["box.ts", "user.ts"]);
        next.facts(file_id(&next, "user.ts")).unwrap();
        let last = next.settled().unwrap();
        assert_eq!(opened(&last), ["user.ts"]);
        assert_eq!(size(&last), size(&state));
    }
}

/// Whoever has just read files, or edited one of them, asks about them next.
#[test]
fn files_stay_open_while_there_is_room() {
    let files = [("a.ts", "export const a = 1\n"), ("b.ts", "export const b = 2\n"), ("c.ts", "export const c = 3\n")];
    let small = Fixture::new(&files).edit("b.ts", Some("export const b = 4\n"));
    assert_eq!(opened(&small), ["a.ts", "b.ts", "c.ts"]);
    // A question about them uses no further room, and is no reason for a new view.
    assert!(everything(&small).len() > 3 && small.settled().is_none());
    // A view has room for eight files, and an update leaves a fourth of that.
    let eight = 8 * small.head(file_id(&small, "a.ts")).unwrap().bytes_at_rest();
    let mut large = Fixture::with_room(&files, false, eight);
    assert_eq!(opened(&large.now()), ["a.ts", "b.ts"]);
    let edited = large.edit("c.ts", Some("export const c = 5\n"));
    assert_eq!(opened(&edited), ["a.ts", "c.ts"]);
    // What questions have asked for goes on before what was only open.
    edited.facts(file_id(&edited, "b.ts")).unwrap();
    assert_eq!(opened(&large.edit("c.ts", Some("export const c = 6\n"))), ["b.ts", "c.ts"]);
    assert_eq!(everything(&large.now()), everything(&large.fresh()));
}

/// Nobody knows how long an earlier state stays, so what a later one opens must not hang on it.
#[test]
fn each_state_opens_files_for_itself() {
    let mut project = Fixture::with_room(&FILES, false, 0);
    let first = project.now();
    let before = everything(&first);
    let second = project.edit("types.ts", Some("export interface Mail { to: string; copy: string }\n"));
    assert_eq!((first.opened().count(), second.opened().count()), (11, 0));
    assert_eq!(everything(&second), everything(&project.fresh()));
    assert_eq!(everything(&first), before);
}

#[test]
fn a_second_restore_can_fill_an_earlier_hole() {
    let project = project();
    let rows = stored(&kept(&project.now()));
    let mut next = project.unread();
    let mut started = next.start();
    let first_pass: Vec<_> = rows.iter().enumerate().map(|(at, row)| row.clone().filter(|_| at % 2 != 0)).collect();
    started.update.restore(&first_pass, 1);
    let second_pass: Vec<_> = started.update.stale().iter().map(|at| rows[*at].clone()).collect();
    started.update.restore(&second_pass, 1);
    started.texts.clear();
    let (restored, _) = next.take_over(&started);
    assert_eq!(everything(&restored), everything(&project.now()));
}

#[test]
fn a_browser_replacement_appears_and_disappears_without_changing_the_importer() {
    let user = "import * as kit from './kit/node'\nkit.run()\n";
    let run = "export function run() {}\n";
    let manifest = "kit/package.json";
    let mut project = Fixture::new(&[("user.js", user), ("kit/node.js", run), ("kit/web.js", run), (manifest, "{}")]);
    let check = |project: &Fixture, want: &[&str]| {
        let warm = project.now();
        let (reopened, stale) = reopen(project, &kept(&warm));
        assert!(stale.is_empty());
        let fresh = everything(&project.fresh());
        for generation in [warm, reopened] {
            assert_eq!(ask(&generation, "user.js", user, "kit.|run()"), want);
            assert_eq!(everything(&generation), fresh);
        }
    };
    let node = "kit/node.js:1:17 run";
    let both = "kit/node.js:1:17 run + kit/web.js:1:17 run";
    let browser = r#"{ "browser": { "./node": "./web" } }"#;
    check(&project, &[node]);
    project.edit(manifest, Some(browser));
    check(&project, &[both]);
    project.edit("other/package.json", Some(browser));
    assert_eq!(project.last.dropped_results, 0, "the other package does not replace this import");
    check(&project, &[both]);
    project.edit("other/package.json", None);
    project.edit(manifest, Some("{}"));
    check(&project, &[node]);
    project.edit(manifest, Some(browser));
    check(&project, &[both]);
}

#[test]
fn a_project_has_the_same_name_in_every_process_with_the_same_texts() {
    let mut project = project();
    let named = project.now().texts();
    assert_eq!(reopen(&project, &kept(&project.now())).0.texts(), named);
    // Its files have other numbers when the first of them came last.
    let [module, first, others @ ..] = &FILES;
    let mut grown = Fixture::new(others);
    grown.edit(module.0, Some(module.1));
    assert_ne!(grown.now().texts(), named);
    assert_eq!(grown.edit(first.0, Some(first.1)).texts(), named);
    // An import looks for the last one, and no listing has it.
    let states = [("types.ts", Some(MAIL)), ("go.mod", Some(module.1)), ("go.work", None), ("data.json", None)];
    for (path, before) in states {
        assert_ne!(project.edit(path, Some("go 1.23\n")).texts(), named, "{path}");
        assert_eq!(project.edit(path, before).texts(), named, "{path}");
    }
}

#[test]
fn damaged_bytes_leave_their_file_to_be_read() {
    let project = project();
    let whole = kept(&project.now());
    let first = whole[0].as_ref().unwrap();
    let is_read = |bytes: &[u8]| Kept::from_bytes(&(Arc::new(bytes.to_vec()) as Bytes)).is_some();
    assert!(is_read(first));
    for cut in 0..first.len() {
        assert!(!is_read(&first[..cut]), "cut at {cut}");
        let mut other = first.clone();
        other[cut] ^= 4;
        assert!(!is_read(&other), "changed at {cut}");
    }
    let mut damaged = whole.clone();
    damaged[0].as_mut().unwrap().truncate(40);
    damaged[3] = None;
    let (reopened, stale) = reopen(&project, &damaged);
    assert_eq!(stale, [0, 3]);
    assert_eq!(everything(&reopened), everything(&project.now()));
}

#[test]
fn a_failure_is_kept_only_if_the_text_is_the_reason() {
    let deep = format!("package kit\n\nvar deep = {}1{}\n", "(".repeat(600), ")".repeat(600));
    let mut project = Fixture::new(&[
        ("deep.go", &deep),
        ("loop.go", "package kit\n\nfunc run() {\nouter:\n\tfor {\n\t\tbreak outer\n\t}\n}\n"),
    ]);
    assert_eq!(kept(&project.now()).iter().map(Option::is_some).collect::<Vec<_>>(), [true, true]);
    let (reopened, _) = reopen(&project, &kept(&project.now()));
    let codes =
        |generation: &Generation| generation.listed().iter().map(|id| generation.file(*id).code()).collect::<Vec<_>>();
    assert_eq!(codes(&reopened), codes(&project.now()));
    assert_ne!(codes(&reopened)[0], 0);

    project.write("loop.go", Some("package kit\n\nfunc run() {\nagain:\n\tfor {\n\t\tbreak again\n\t}\n}\n"));
    let failed = with_broken_rule("labeled_statement", || project.take_over(&project.start()).0);
    assert_eq!(kept(&failed).iter().map(Option::is_some).collect::<Vec<_>>(), [true, false]);
    assert_eq!(failed.unsettled(), 1);
}
