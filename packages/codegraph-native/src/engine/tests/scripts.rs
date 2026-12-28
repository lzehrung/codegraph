//! Files that hold script between other things: what the names around it say about the script, and what others see of
//! such a file as a whole. The format is one of the tests ([`script_in`]).

use super::stored::{kept, reopen};
use super::support::{ask, everything, file_id, listed_as, uses_of, Fixture};
use crate::engine::answers::{module_references, ModuleName, Purpose};
use crate::engine::generation::Generation;

const SUM: &str = "export function total() {}\nexport function other() {}\n";
const CARD: &str =
    "<total count other>\nimport { total } from './sum'\nconst count = total()\nfunction quiet() {}\nquiet()\n";

fn read(generation: &Generation, path: &str, source: &str, quote: &str) -> Vec<String> {
    uses_of(generation, path, source, quote, Purpose::Read)
}

/// The places that write the name of a file, and what is open about them.
fn named(generation: &Generation, path: &str) -> Vec<String> {
    let module = ModuleName { file: file_id(generation, path), import: None };
    listed_as(generation, &module_references(generation, module, 1))
}

#[test]
fn a_name_around_a_script_is_a_doubt_about_what_the_script_binds_to_it() {
    let decoy = "export function total() {}\ntotal()\n";
    let now = Fixture::new(&[("sum.ts", SUM), ("Card.part", CARD), ("decoy.ts", decoy)]).now();
    assert_eq!(read(&now, "Card.part", CARD, "const |count"), ["OpenUse(Unsupported) Card.part:1:8 count"]);
    let sites = ["Card.part:2:10 total", "Card.part:3:15 total", "OpenUse(Unsupported) Card.part:1:2 total"];
    assert_eq!(read(&now, "sum.ts", SUM, "|total"), sites);
    // The script does not bind the name, and nothing there uses it.
    assert!(read(&now, "sum.ts", SUM, "|other").is_empty());
    assert_eq!(read(&now, "Card.part", CARD, "function |quiet"), ["Card.part:5:1 quiet"]);
    assert_eq!(read(&now, "decoy.ts", decoy, "|total"), ["decoy.ts:2:1 total"]);
    // No reader is led to what the name only may be.
    assert_eq!(ask(&now, "Card.part", CARD, "<|total"), ["one of sum.ts:1:17 total"]);

    let renamed = "import { total as sum } from './sum'\n<sum>\n";
    let now = Fixture::new(&[("sum.ts", SUM), ("Card.part", renamed)]).now();
    let sites = ["Card.part:1:10 total", "Card.part:1:19 sum", "OpenUse(Unsupported) Card.part:2:2 sum"];
    assert_eq!(read(&now, "sum.ts", SUM, "|total"), sites);
}

/// `$count` reads what the script has as `count`, called or not. Without that it is something of the language, which is also
/// what makes a variable that starts its own value with it.
#[test]
fn a_name_behind_a_dollar_reads_what_the_script_has() {
    let kit = "export const state = 1\nexport const size = 2\n";
    let others = [("kit.ts", kit), ("global.ts", "var state = 1\n")];
    for (script, is_read) in [
        ("const |state = writable(1)", true),
        ("const |state = writable([])\nconst first = $state[0]", true),
        ("const |state = writable({ get: () => $state })", true),
        ("let { |state = $bindable(1) } = $props()", true),
        ("const |state = $derived(make())", true),
        ("const |state = $states(0)", true),
        ("function |state() {}", true),
        ("const |state = $state(0)", false),
        ("let |state: Row[] = $state.raw<Row[]>([]) as Row[]", false),
        ("let |state = /** @type {Row} */ ($state(0))", false),
        ("let { size, ...|state }: Row = $state()", false),
    ] {
        let outside = format!("<$state>\n{script}\n<>\nconst own = 1\n<p>\n");
        let inside = format!("<$state>\nconst outer = 1\n<>\n{script}\n<p>\n");
        for card in [format!("<$state>\n{script}\n"), outside, inside] {
            let plain = card.replace('|', "");
            let now = Fixture::new(&[("Card.part", &plain), others[0], others[1]]).now();
            let quote = script.split_inclusive(['=', '(']).next().unwrap();
            let expected = if is_read { vec!["OpenUse(Unsupported) Card.part:1:3 state"] } else { Vec::new() };
            assert_eq!(read(&now, "Card.part", &plain, quote), expected, "{card}");
        }
    }
    let imported = "import { state } from './kit'\n<$state>\n";
    let now = Fixture::new(&[("Card.part", imported), others[0]]).now();
    let sites = ["Card.part:1:10 state", "OpenUse(Unsupported) Card.part:2:3 state"];
    assert_eq!(read(&now, "kit.ts", kit, "const |state"), sites);

    // A script without the name says nothing about it anywhere.
    let count = "<$state>\nlet count = $state(0)\nconst f = (state: number) => state + count\n";
    let now = Fixture::new(&[("Card.part", count), others[0], others[1]]).now();
    assert!(read(&now, "kit.ts", kit, "const |state").is_empty());
    assert!(read(&now, "global.ts", others[1].1, "var |state").is_empty());
    assert_eq!(read(&now, "Card.part", count, "(|state: number"), ["Card.part:3:30 state"]);
    // Such a variable can get the name of what makes it.
    let count = "<$state>\nlet count = $state(0)\n";
    let now = Fixture::new(&[("Card.part", count)]).now();
    let target = super::support::declared_in(&now, "Card.part", count, "let |count");
    assert!(crate::engine::answers::rename_references(&now, target, "state", 1).obstacles.is_empty());
}

#[test]
fn a_name_around_a_script_can_be_a_member() {
    let types = "export interface Item { size: number; label: string; port: number }\nexport const label = 1\n";
    let card = "import type { Item } from './types'\nlet item: Item\n<item.size>\n<<label>\n";
    let now = Fixture::new(&[("types.ts", types), ("Card.part", card)]).now();
    assert_eq!(read(&now, "types.ts", types, "|size"), ["OpenUse(UnknownReceiver) Card.part:3:7 size"]);
    assert_eq!(read(&now, "types.ts", types, "|label:"), ["OpenUse(NoSuchMember) Card.part:4:3 label"]);
    assert!(read(&now, "types.ts", types, "; |port").is_empty());

    // A tag is a key only if the script has one of the name.
    let kit = "export const kit = { label: 2 }\n";
    for (key, is_key) in [("label", true), ("title", false)] {
        let card = format!("<label/>\nimport {{ kit }} from './kit'\nconst own = {{ ...kit, {key}: 1 }}\n");
        let now = Fixture::new(&[("kit.ts", kit), ("Card.part", &card)]).now();
        assert_eq!(!read(&now, "kit.ts", kit, "{ |label").is_empty(), is_key, "{key}");
    }

    // Also one of a literal without a type, but none of a module, unless the script has a module in hand.
    let kit = "export const label = 1\nexport const kit = { label: 2 }\nexport default 1\n";
    let doubt = ["OpenUse(NoSuchMember) Card.part:1:3 label"];
    let page = ("Page.part", "<p>\nconst own = 1\n");
    for (script, is_shown) in [
        ("import { kit } from './kit'\nconst own = [kit, window]", false),
        ("import * as all from './kit'\nconst own = all.kit", false),
        ("import * as all from './kit'\nconst own = { ...all }", true),
        ("import * as all from './index'\nconst own = { ...all }", true),
        ("import * as all from './index'\nimport { kit } from './kit'\nimport Page from './Page.part'\nconst own = { Page }", false),
    ] {
        let card = format!("<<label>\n{script}\n");
        let now = Fixture::new(&[("kit.ts", kit), ("index.ts", "export * from './kit'\n"), ("Card.part", &card), page]).now();
        assert_eq!(read(&now, "kit.ts", kit, "{ |label"), doubt, "{script}");
        assert_eq!(!read(&now, "kit.ts", kit, "const |label").is_empty(), is_shown, "{script}");
    }
    // A file that cannot see the type of the literal has none of its values.
    let now = Fixture::new(&[("kit.ts", kit), ("Card.part", "<<label>\nconst own = 1\n")]).now();
    assert!(read(&now, "kit.ts", kit, "{ |label").is_empty());
    // A clause that gives it another name leaves a rename alone, but not the list.
    let index = "export { label as go } from './kit'\n";
    let card = "<<go>\nimport * as all from './index'\nuse({ ...all })\n";
    let now = Fixture::new(&[("kit.ts", kit), ("index.ts", index), ("Card.part", card)]).now();
    let sites = ["index.ts:1:10 label", "index.ts:1:19 go"];
    let doubt = "OpenUse(NoSuchMember) Card.part:1:3 go";
    assert_eq!(read(&now, "kit.ts", kit, "const |label"), [sites[0], sites[1], doubt]);
    assert_eq!(uses_of(&now, "kit.ts", kit, "const |label", Purpose::Rename), [sites[0]]);

    let card = "<Card label=1 -label own.label>\nimport type { kit } from './kit'\n";
    let now = Fixture::new(&[("kit.ts", kit), ("Card.part", card)]).now();
    assert_eq!(read(&now, "kit.ts", kit, "const |label"), ["OpenUse(UnknownReceiver) Card.part:1:26 label"]);
    let places = ["(NoSuchMember) Card.part:1:7", "(NoSuchMember) Card.part:1:16", "(UnknownReceiver) Card.part:1:26"];
    assert_eq!(read(&now, "kit.ts", kit, "{ |label"), places.map(|place| format!("OpenUse{place} label")));
}

#[test]
fn a_name_that_nobody_can_place_is_a_doubt_about_all_of_its_spelling() {
    let kit = "export interface Kit { run: number }\nexport function run() {}\nexport function other() {}\n";
    let now = Fixture::new(&[("kit.ts", kit), ("Card.part", "<?import run\nconst own = 1\n")]).now();
    for quote in ["{ |run", "function |run"] {
        assert_eq!(read(&now, "kit.ts", kit, quote), ["OpenUse(Unsupported) Card.part:1:10 run"], "{quote}");
    }
    assert!(read(&now, "kit.ts", kit, "|other").is_empty());
}

#[test]
fn a_new_name_that_the_text_around_a_script_uses_is_taken() {
    let card = "<title>\nconst head = 1\nhead\n";
    let now = Fixture::new(&[("Card.part", card)]).now();
    let target = super::support::declared_in(&now, "Card.part", card, "const |head");
    let kinds = |name: &str| {
        let found = crate::engine::answers::rename_references(&now, target, name, 1);
        found.obstacles.iter().map(|each| format!("{:?}", each.kind)).collect::<Vec<_>>()
    };
    assert_eq!(kinds("title"), ["Captured"]);
    assert!(kinds("free").is_empty());
}

#[test]
fn the_default_of_a_file_with_script_is_the_file() {
    let user = "import Card, { helper } from './Card.part'\nhelper()\nexport const all = [Card]\n";
    let more = "export { default as Tile } from './Card.part'\n<Page>\nimport Page from './Page.part'\n";
    let card = "export function helper() {}\n";
    let page = "const own = {}\nexport default own\n";
    let files =
        [("Card.part", card), ("Page.part", page), ("Bare.part", "<p>\n"), ("user.ts", user), ("more.part", more)];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "user.ts", user, "[|Card"), ["module Card.part"]);
    assert_eq!(ask(&now, "user.ts", user, "{ |helper"), ["Card.part:1:17 helper"]);
    let sites = [
        "more.part:1:10 default",
        "more.part:1:21 Tile",
        "more.part:1:34 ./Card.part",
        "user.ts:1:8 Card",
        "user.ts:1:31 ./Card.part",
        "user.ts:3:21 Card",
    ];
    assert_eq!(named(&now, "Card.part"), sites);
    // A default of its own stays what it is.
    assert_eq!(ask(&now, "more.part", more, "import |Page"), ["Page.part:1:7 own"]);
    let uses = ["Page.part:2:16 own", "more.part:3:8 Page", "OpenUse(Unsupported) more.part:2:2 Page"];
    let mut found = read(&now, "Page.part", page, "const |own");
    found.sort();
    let mut wanted = uses.map(String::from).to_vec();
    wanted.sort();
    assert_eq!(found, wanted);

    // The text around a script can use the file that it imports as well, and another file of the name does not count.
    let tile = "<Card>\nimport Card from './Card.part'\n";
    let other = "<Card>\nimport Card from './Bare.part'\n";
    let files = [("Card.part", card), ("Bare.part", "<p>\n"), ("tile.part", tile), ("other.part", other)];
    let now = Fixture::new(&files).now();
    let sites = ["tile.part:2:8 Card", "tile.part:2:19 ./Card.part", "OpenUse(Unsupported) tile.part:1:2 Card"];
    assert_eq!(named(&now, "Card.part"), sites);
}

#[test]
fn an_edit_around_a_script_is_one_of_the_file() {
    let mut project =
        Fixture::new(&[("sum.ts", SUM), ("Card.part", CARD), ("user.ts", "import Card from './Card.part'\n")]);
    let first = project.now();
    let quiet = CARD.replace("<total count other>", "<count>");
    let steps = [
        Some(quiet.clone()),
        Some(CARD.to_string()),
        // The same script at the same place, with other names beside it.
        Some(CARD.replace("<total count other>", "<count total quiet>")),
        None,
        Some(CARD.to_string()),
        Some("<count>\nexport default 1\n".to_string()),
    ];
    for step in steps {
        let now = project.edit("Card.part", step.as_deref());
        assert_eq!(everything(&now), everything(&project.fresh()), "{step:?}");
        if let Some(text) = &step {
            let file = file_id(&now, "Card.part");
            assert!(now.holds(file, text) && !now.holds(file, "<other>\n"));
        }
        let (reopened, stale) = reopen(&project, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(everything(&reopened), everything(&now), "{step:?}");
        let notes = |generation: &Generation| {
            let facts = |file| generation.facts(file).and_then(|facts| facts.note.clone());
            generation.listed().iter().map(|file| facts(*file)).collect::<Vec<_>>()
        };
        assert_eq!(notes(&reopened), notes(&now));
        assert_eq!(notes(&now).iter().flatten().count(), usize::from(step.is_some()));
    }
    assert_eq!(read(&first, "Card.part", CARD, "const |count"), ["OpenUse(Unsupported) Card.part:1:8 count"]);
}

/// Nobody can say what stands in a script that is nested too deep, nor what the names around it have to do with it.
#[test]
fn a_script_that_nobody_can_read_leaves_the_words_of_the_whole_file() {
    super::support::on_deep_stack(|| {
        let deep = format!("<total>\nconst it = {}1{}\n", "[".repeat(2000), "]".repeat(2000));
        let now = Fixture::new(&[("sum.ts", SUM), ("Card.part", &deep)]).now();
        assert_eq!(read(&now, "sum.ts", SUM, "|total"), ["UnreadableFile Card.part:1:2 total"]);
        assert!(read(&now, "sum.ts", SUM, "|other").is_empty());
    });
}

/// Two scripts of one file. The second one sees the names of the first, and can use them again for something else.
const PAIR: &str = "export const title = 1\nexport const heading = title\nconst shared = 2\n<>\nconst title = 3\n\
    const inside = title + shared\n<title heading>\n";
/// The same with the second one in front.
const TURNED: &str = "<p>\n<>\nconst title = 3\nconst inside = title + shared\n<title heading>\n\
    export const title = 1\nexport const heading = title\nconst shared = 2\n";
const TITLE: &str = "import { title } from './Card.part'\ntitle\n";

#[test]
fn a_part_of_a_script_has_names_of_its_own() {
    for card in [PAIR, TURNED] {
        let spot = |quote: &str| {
            let at = card.find(&quote.replace('|', "")).unwrap() + quote.find('|').unwrap();
            let start = card[..at].rfind('\n').map_or(0, |end| end + 1);
            format!("Card.part:{}:{}", card[..at].matches('\n').count() + 1, at - start + 1)
        };
        let now = Fixture::new(&[("Card.part", card), ("user.ts", TITLE)]).now();
        let (outer, own) = ("export const |title", "const |title = 3");
        assert_eq!(ask(&now, "Card.part", card, "heading = |title"), [format!("{} title", spot(outer))]);
        assert_eq!(ask(&now, "Card.part", card, "inside = |title"), [format!("{} title", spot(own))]);
        let sites =
            [format!("{} title", spot("heading = |title")), "user.ts:1:10 title".into(), "user.ts:2:1 title".into()];
        assert_eq!(read(&now, "Card.part", card, outer), sites);
        // The text around both sees the part first, and then the rest.
        let sites = [spot("inside = |title"), format!("OpenUse(Unsupported) {}", spot("<|title"))];
        assert_eq!(read(&now, "Card.part", card, own), sites.map(|site| format!("{site} title")));
        assert_eq!(read(&now, "Card.part", card, "const |shared"), [format!("{} shared", spot("+ |shared"))]);
        let around = format!("OpenUse(Unsupported) {} heading", spot("<title |heading"));
        assert_eq!(read(&now, "Card.part", card, "const |heading"), [around]);

        let is_free = |quote: &str, name: &str| {
            let target = super::support::declared_in(&now, "Card.part", card, quote);
            crate::engine::answers::rename_references(&now, target, name, 1).obstacles.is_empty()
        };
        let (shared, inside) = ("const |shared", "const |inside");
        for (quote, name) in [(own, "inside"), (own, "shared"), (own, "heading"), (outer, "heading")] {
            assert!(!is_free(quote, name), "{quote} to {name}");
        }
        assert!(!is_free(shared, "title") && !is_free(shared, "inside") && !is_free(inside, "title"));
        assert!(is_free(own, "free") && is_free(outer, "free") && is_free(shared, "free"));
    }
}

#[test]
fn nothing_outside_sees_what_a_part_of_a_script_declares() {
    let card = "export const run = () => inside + late\n<>\nlet card\ncard = new Card()\ncard.open()\n\
        if (1) { var late = 1 }\nlate\nconst inside = go()\nfunction go() { return inside }\nclass Card { open() {} }\n<p>\n";
    let now = Fixture::new(&[("Card.part", card)]).now();
    for (quote, expected) in [
        ("=> |inside", "External"),
        ("+ |late", "External"),
        ("= |go()", "Card.part:9:10 go"),
        ("card.|open", "Card.part:10:14 open"),
    ] {
        assert_eq!(ask(&now, "Card.part", card, quote), [expected], "{quote}");
    }
    assert_eq!(read(&now, "Card.part", card, "const |inside"), ["Card.part:9:24 inside"]);
    assert_eq!(read(&now, "Card.part", card, "var |late"), ["Card.part:7:1 late"]);
}

#[test]
fn a_part_of_a_script_exports_its_own_declarations() {
    let card = "const size = 0\n<>\nexport let label = 1\nconst wide = 2\nexport { wide as width, size }\n\
        export interface Row { id: number }\n<p>\n";
    let user = "import { label, width, size, type Row } from './Card.part'\nlabel + width\nsize\n\
        export const read = (row: Row) => row.id\n";
    // Who writes a component as a tag can set what it exports. Who only has such a name says nothing about it.
    let page = "<Card label=1>\nimport Card from './Card.part'\n<<label>\n";
    let now = Fixture::new(&[("Card.part", card), ("user.ts", user), ("Page.part", page)]).now();
    for (quote, expected) in [
        ("\n|label", "Card.part:3:12 label"),
        ("+ |width", "Card.part:4:7 wide"),
        ("\n|size", "Card.part:1:7 size"),
        ("row.|id", "Card.part:6:24 id"),
    ] {
        assert_eq!(ask(&now, "user.ts", user, quote), [expected], "{quote}");
    }
    let sites = ["Card.part:5:10 wide", "Card.part:5:18 width", "user.ts:1:17 width", "user.ts:2:9 width"];
    assert_eq!(read(&now, "Card.part", card, "const |wide"), sites);
    let sites = ["user.ts:1:10 label", "user.ts:2:1 label", "OpenUse(NoSuchMember) Page.part:1:7 label"];
    assert_eq!(read(&now, "Card.part", card, "let |label"), sites);
}

#[test]
fn an_edit_of_the_parts_of_a_script_leaves_nothing_behind() {
    let mut project = Fixture::new(&[("Card.part", PAIR), ("user.ts", TITLE)]);
    let joined = PAIR.replace("<>", "<p>");
    for step in [joined.as_str(), TURNED, "<p>\n", PAIR, joined.as_str(), PAIR] {
        let now = project.edit("Card.part", Some(step));
        assert_eq!(everything(&now), everything(&project.fresh()), "{step}");
        let (reopened, stale) = reopen(&project, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(everything(&reopened), everything(&now), "{step}");
    }
}
