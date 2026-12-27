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

#[test]
fn a_name_around_a_script_can_be_a_member() {
    let types = "export interface Item { size: number; label: string; port: number }\nexport const label = 1\n";
    let card = "import type { Item } from './types'\nlet item: Item\n<item.size>\n<<label>\n";
    let now = Fixture::new(&[("types.ts", types), ("Card.part", card)]).now();
    assert_eq!(read(&now, "types.ts", types, "|size"), ["OpenUse(UnknownReceiver) Card.part:3:7 size"]);
    assert_eq!(read(&now, "types.ts", types, "|label:"), ["OpenUse(UnknownReceiver) Card.part:4:3 label"]);
    assert!(read(&now, "types.ts", types, "; |port").is_empty());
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
