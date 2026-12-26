//! What a store keeps of a file must come back as it was, and nothing else may come back.

use std::sync::Arc;

use super::accounting::every_source;
use super::support::{ask, everything, file_id, language_of, on_deep_stack, Fixture};
use crate::engine::arena::Id;
use crate::engine::facts::testing::with_broken_rule;
use crate::engine::facts::{lower, FileFacts, Opening, Stored};
use crate::engine::generation::{Generation, Kept};

const MAIL: &str = "export interface Mail { to: string }\n";

/// The bytes that a store would have for each listed file, in the order of the listing.
fn kept(generation: &Generation) -> Vec<Option<Vec<u8>>> {
    generation.listed().iter().map(|id| Kept::of(generation.file(*id)).map(|kept| kept.to_bytes())).collect()
}

/// The next process: it gets `bytes` in place of the texts, and reads what they leave open.
fn reopen(project: &Fixture, bytes: &[Option<Vec<u8>>]) -> (Arc<Generation>, Vec<usize>) {
    let mut next = project.unread();
    let mut started = next.start();
    assert_eq!(started.update.stale().len(), bytes.len());
    started.update.restore(&bytes.iter().map(Option::as_deref).collect::<Vec<_>>(), 2);
    let stale = started.update.stale().to_vec();
    started.texts = stale.iter().map(|at| started.texts[*at].clone()).collect();
    let (generation, stats) = next.take_over(&started);
    assert_eq!(stats.lowered as usize, stale.len());
    (generation, stale)
}

const FILES: [(&str, &str); 9] = [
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
    ("types.ts", MAIL),
    ("use.ts", "import { send, type Mail } from \"./lib\";\nconst mail: Mail = { to: \"a\" };\nsend(mail.to);\n"),
];

fn project() -> Fixture {
    Fixture::new(&FILES)
}

/// Every fixture, so that two fields or variants in the wrong order are noticed whichever syntax makes them.
#[test]
fn the_facts_of_every_fixture_come_back_as_they_were() {
    on_deep_stack(|| {
        for path in every_source() {
            let text = std::fs::read_to_string(&path).unwrap();
            let (facts, _) = lower(path.to_str().and_then(language_of).unwrap(), &text);
            let mut bytes = Vec::new();
            facts.put(&mut bytes);
            let mut rest = bytes.as_slice();
            let back = FileFacts::take(&mut rest).unwrap();
            assert!(rest.is_empty());
            assert!(format!("{back:?}") == format!("{facts:?}"), "{}", path.display());
        }
    });
    // Neither language makes one of these.
    for opening in [Opening::MembersOf(Id::new(3)), Opening::ReceiverOfArgument { call: Id::new(300), argument: 1 }] {
        let mut bytes = Vec::new();
        opening.put(&mut bytes);
        assert_eq!(Opening::take(&mut bytes.as_slice()), Some(opening));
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

#[test]
fn a_second_restore_can_fill_an_earlier_hole() {
    let project = project();
    let rows = kept(&project.now());
    let mut next = project.unread();
    let mut started = next.start();
    let first_pass: Vec<_> = rows.iter().enumerate().map(|(at, row)| {
        if at % 2 == 0 { None } else { row.as_deref() }
    }).collect();
    started.update.restore(&first_pass, 1);
    let second_pass: Vec<_> = started.update.stale().iter().map(|at| rows[*at].as_deref()).collect();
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
    assert!(Kept::from_bytes(first).is_some());
    for cut in 0..first.len() {
        assert!(Kept::from_bytes(&first[..cut]).is_none(), "cut at {cut}");
        let mut other = first.clone();
        other[cut] ^= 4;
        assert!(Kept::from_bytes(&other).is_none(), "changed at {cut}");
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
