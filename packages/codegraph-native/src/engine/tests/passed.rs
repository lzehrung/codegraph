//! Names that modules pass on: where they come from, and who hears of an edit on their way.

use std::sync::LazyLock;

use super::support::{ask, everything, file_id, uses_of, Fixture};
use super::updates::{texts, try_edits};
use crate::engine::answers::{definition, references, Answer, Declared, DoubtKind, ModuleName, Purpose};
use crate::engine::arena::Id;
use crate::engine::facts::FileFacts;
use crate::engine::generation::Generation;
use crate::engine::name::{HashedSet, Name};
use crate::engine::tables::{Clause, FileId, Given, Modules, News, Passed, Passes, PathRules, Reader, Stars, Tables};

const USER: &str = "import { x } from './index'\nx()\n";
const X: &str = "export function x() {}\n";

/// What `x` leads to that a user takes from `index.ts`.
fn meant(files: &[(&str, &str)]) -> String {
    let files = [files, &[("user.ts", USER)]].concat();
    ask(&Fixture::new(&files).now(), "user.ts", USER, "|x()").join(" ")
}

#[test]
fn a_name_is_what_the_nearest_clause_says() {
    let (own, far) = ("export function x() {}\nexport * from './far'\n", ("far.ts", X));
    let star = "export * from './own'\n";
    assert_eq!(meant(&[("index.ts", own), far]), "index.ts:1:17 x");
    assert_eq!(meant(&[("index.ts", star), ("own.ts", own), far]), "own.ts:1:17 x");
    // A second way to what the nearer clause hides.
    let both = "export * from './own'\nexport * from './far'\n";
    assert_eq!(meant(&[("index.ts", both), ("own.ts", own), far]), "Ambiguous(SeveralMembers)");
    // Two ways to one declaration, and two declarations.
    let forks =
        [("index.ts", "export * from './a'\nexport * from './b'\n"), ("a.ts", "export { x } from './far'\n"), far];
    assert_eq!(meant(&[&forks[..], &[("b.ts", "export * from './far'\n")]].concat()), "far.ts:1:17 x");
    assert_eq!(meant(&[&forks[..], &[("b.ts", X)]].concat()), "Ambiguous(SeveralMembers)");
    // A clause settles what the stars leave open.
    let settled = "export * from './a'\nexport * from './b'\nexport { x } from './b'\n";
    assert_eq!(meant(&[("index.ts", settled), ("a.ts", X), ("b.ts", X)]), "b.ts:1:17 x");
    // A star leaves out the default export, and whatever has no clause at all.
    let default = "import x from './index'\nx()\n";
    let files =
        [("index.ts", "export * from './a'\n"), ("a.ts", "export default function x() {}\n"), ("user.ts", default)];
    assert_eq!(ask(&Fixture::new(&files).now(), "user.ts", default, "|x()"), ["Unresolved(UnknownName)"]);
    assert_eq!(meant(&files[..2]), "Unresolved(UnknownName)");
    assert_eq!(meant(&[("index.ts", "export { default as x } from './a'\n"), files[1]]), "a.ts:1:25 x");
}

#[test]
fn a_way_can_be_as_long_as_the_project() {
    for passed_on in ["export *", "export { x }"] {
        let mut files: Vec<_> =
            (1..600).map(|at| (format!("{at}.ts"), format!("{passed_on} from './{}'\n", at + 1))).collect();
        files.push(("600.ts".into(), X.into()));
        files.push(("index.ts".into(), format!("{passed_on} from './1'\n")));
        let files: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        assert_eq!(meant(&files), "600.ts:1:17 x");
    }
    // Every name behind many stars is found.
    let modules: Vec<_> = (0..200).map(|at| (format!("m{at}.ts"), format!("export const k{at} = 1\n"))).collect();
    let stars: String = (0..200).map(|at| format!("export * from './m{at}'\n")).collect();
    let user: String = (0..200).map(|at| format!("import {{ k{at} }} from './index'\nk{at};\n")).collect();
    let mut files: Vec<_> = modules.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    files.extend([("index.ts", stars.as_str()), ("user.ts", user.as_str())]);
    let now = Fixture::new(&files).now();
    for at in [0, 63, 64, 199] {
        assert_eq!(ask(&now, "user.ts", &user, &format!("|k{at};")), [format!("m{at}.ts:1:14 k{at}")]);
    }
}

/// Modules that pass on each other have the same names, whichever of them is asked first and in whatever order the
/// clauses stand.
#[test]
fn a_circle_of_modules_has_one_answer() {
    let user = |from: &str| format!("import {{ x, y, z, gone }} from './{from}'\nx(); y(); z(); gone()\n");
    let users = ["a", "b", "c"].map(user);
    let show = |stars: [&str; 3]| {
        let own = [
            "export function x() {}\nexport function z() {}\n",
            "export function y() {}\n",
            "export function z() {}\n",
        ];
        let texts: [String; 3] = std::array::from_fn(|at| {
            let each: String = stars[at].chars().map(|star| format!("export * from './{star}'\n")).collect();
            format!("{}{each}", own[at])
        });
        let files = [("a.ts", texts[0].as_str()), ("b.ts", &texts[1]), ("c.ts", &texts[2])];
        let named = ["ua.ts", "ub.ts", "uc.ts"].into_iter().zip(users.iter().map(String::as_str));
        let files: Vec<_> = files.into_iter().chain(named).collect();
        let now = Fixture::new(&files).now();
        let of = |(path, text): (&str, &String)| {
            ["|x()", "|y()", "|z()", "|gone()"].map(|each| ask(&now, path, text, each).join(" "))
        };
        ["ua.ts", "ub.ts", "uc.ts"].into_iter().zip(&users).map(of).collect::<Vec<_>>()
    };
    let (x, y, a, c) = ("a.ts:1:17 x", "b.ts:1:17 y", "a.ts:2:17 z", "c.ts:1:17 z");
    let (both, nothing) = ("Ambiguous(SeveralMembers)", "Unresolved(UnknownName)");
    let expected = [[x, y, a, nothing], [x, y, both, nothing], [x, y, c, nothing]];
    for stars in [["b", "ac", "b"], ["b", "ca", "b"], ["bc", "ac", "ab"], ["cb", "ca", "ba"], ["ab", "bac", "cb"]] {
        assert_eq!(show(stars), expected, "{stars:?}");
    }
    assert_eq!(show(["b", "c", "a"]), [[x, y, a, nothing], [x, y, c, nothing], [x, y, c, nothing]]);
    // Clauses that take one name from each other lead nowhere.
    let round = [("index.ts", "export { x } from './a'\n"), ("a.ts", "export { x } from './index'\n")];
    assert_eq!(meant(&round), nothing);
}

/// Why nobody knows a name does not depend on who asked before, although a walk through a circle then finds its ends in
/// another order.
#[test]
fn a_circle_has_one_doubt_whoever_asks_first() {
    let user = |from: &str| format!("import {{ x }} from './{from}'\nx()\n");
    let users = [("one.ts", user("p")), ("two.ts", user("r"))];
    let clause = |from: &str| format!("export {{ x }} from './{from}'\n");
    let (q, s, lost, open) = (clause("r"), clause("p"), clause("missing"), clause("open"));
    let files = [
        ("p.ts", "export * from './q'\nexport * from './lost'\n"),
        ("q.ts", &q),
        ("r.ts", "export * from './s'\nexport * from './far'\n"),
        ("s.ts", &s),
        ("lost.ts", &lost),
        ("far.ts", &open),
        ("open.ts", "export * from './gone'\n"),
        (users[0].0, &users[0].1),
        (users[1].0, &users[1].1),
    ];
    let asked = |order: [usize; 2]| {
        let now = Fixture::new(&files).now();
        let mut found = order.map(|at| (at, ask(&now, users[at].0, &users[at].1, "|x()")));
        found.sort();
        found
    };
    assert_eq!(asked([0, 1]), asked([1, 0]));
    assert_eq!(asked([0, 1])[0].1, ["Unresolved(MissingModule)"]);
}

/// Nothing of an earlier state may hold a name in a circle after the declaration is gone.
#[test]
fn a_name_that_disappears_is_gone_from_every_circle() {
    let user = |from: &str| format!("import {{ x }} from './{from}'\nx()\n");
    let (first, second) = (user("a"), user("b"));
    for (a, b) in [
        ("export * from './b'\n", "export * from './a'\nexport * from './c'\n"),
        ("export * from './b'\nexport * from './c'\n", "export * from './a'\n"),
        ("export { x } from './b'\n", "export * from './a'\nexport * from './c'\n"),
    ] {
        let mut project =
            Fixture::new(&[("a.ts", a), ("b.ts", b), ("c.ts", X), ("one.ts", &first), ("two.ts", &second)]);
        let show = |project: &Fixture| {
            let now = project.now();
            assert_eq!(everything(&now), everything(&project.fresh()));
            [("one.ts", &first), ("two.ts", &second)].map(|(path, text)| ask(&now, path, text, "|x()").join(" "))
        };
        let (there, gone) = (["c.ts:1:17 x"; 2], ["Unresolved(UnknownName)"; 2]);
        assert_eq!(show(&project), there);
        project.edit("c.ts", Some("export function y() {}\n"));
        assert_eq!(show(&project), gone, "{a}{b}");
        project.edit("c.ts", Some(X));
        assert_eq!(show(&project), there);
        // Without the star, and without the module.
        project.edit("b.ts", Some("export * from './a'\n"));
        show(&project);
        project.edit("b.ts", Some(b));
        assert_eq!(show(&project), there);
        project.edit("c.ts", None);
        assert_ne!(show(&project), there);
    }
}

/// An edit at the far end of a chain redoes the edited file and whoever takes a name that changed.
#[test]
fn an_edit_far_away_is_news_only_for_those_who_take_the_name() {
    let end = "export function x() {}\nexport function y() {}\n";
    let mut project = Fixture::new(&[
        ("index.ts", "export * from './a'\nexport { size } from './size'\n"),
        ("a.ts", "export * from './b'\nexport * from './more'\n"),
        ("b.ts", "export * from './a'\nexport { x, y as why } from './end'\n"),
        ("end.ts", end),
        ("more.ts", "export const more = 1\n"),
        ("size.ts", "export const size = 1\n"),
        ("x.ts", USER),
        ("why.ts", "import { why } from './index'\nwhy()\n"),
        ("more-user.ts", "import { more } from './index'\nmore\n"),
        ("lost.ts", "import { lost } from './index'\nlost()\n"),
    ]);
    let mut edit = |path: &str, text: &str| {
        everything(&project.now());
        let now = project.edit(path, Some(text));
        let dropped = project.last.dropped_results;
        assert_eq!(everything(&now), everything(&project.fresh()), "{path}: {text}");
        dropped
    };
    // A body, and a name that nobody asks for.
    assert_eq!(edit("end.ts", &end.replace("x() {}", "x() { return 1 }")), 1);
    assert_eq!(edit("end.ts", &format!("{end}export function z() {{}}\n")), 1);
    // One that somebody missed.
    assert_eq!(edit("more.ts", "export const more = 1\nexport const lost = 2\n"), 2);
    assert_eq!(edit("more.ts", "export const more = 1\n"), 2);
    // A new clause in the middle, first for one name and then for all of another module.
    let middle = "export * from './a'\nexport { x, y as why } from './end'\n";
    assert_eq!(edit("b.ts", &format!("{middle}export {{ size as lost }} from './size'\n")), 2);
    assert_eq!(edit("b.ts", middle), 2);
    assert_eq!(edit("b.ts", &format!("{middle}export * from './size'\n")), 1);
    // The name now comes from a nearer place, and later from two.
    assert_eq!(edit("more.ts", "export const more = 1\nexport const why = 2\n"), 2);
    // Whatever the middle takes by name is read where it is declared, by the clause and by the user.
    assert_eq!(edit("end.ts", "export function y() {}\n"), 3);
}

/// Where an import leads can change without an edit of its file. Whoever asks for the uses of a declaration has to hear of
/// that, also if something else already looked at the import.
#[test]
fn a_module_that_appears_is_known_to_those_who_ask_for_uses() {
    let (kit, user) = ("export function run() {}\n", "import { all } from './index'\nconsole.log(all)\n");
    let mut project = Fixture::new(&[
        ("index.ts", "export * from './near'\nexport * as all from './kit'\n"),
        ("near.ts", X),
        ("user.ts", user),
        ("x.ts", USER),
    ]);
    everything(&project.now());
    for text in [Some(kit), None, Some(kit)] {
        project.edit("kit.ts", text);
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "{text:?}");
    }
    let run = Declared { file: file_id(&project.now(), "kit.ts"), decl: Id::new(0) };
    let found = references(&project.now(), run, Purpose::Rename, 1);
    let kinds: Vec<_> = found.obstacles.iter().map(|doubt| doubt.kind).collect();
    assert_eq!(kinds, [DoubtKind::HandedOn], "a function that somebody can reach through `all`");
}

/// The stars behind two clauses can lead to one module. Each clause still stands for a module of its own.
#[test]
fn two_clauses_whose_stars_meet_are_two() {
    let files = [
        ("index.ts", "export * from './a'\nexport * from './b'\n"),
        ("a.js", "module.exports = require('./x')\n"),
        ("b.js", "module.exports = require('./z')\n"),
        ("x.ts", "export * from './kit'\n"),
        ("z.ts", "export * from './kit'\n"),
        ("kit.ts", X),
        ("one.ts", "import all = require('./index')\nall\n"),
        ("two.ts", "import all = require('./b')\nall\n"),
    ];
    let [one, two] = [files[6], files[7]];
    let asked = |order: [(&str, &str); 2]| {
        let now = Fixture::new(&files).now();
        let mut found = order.map(|(path, text)| (path.to_string(), ask(&now, path, text, "|all\n")));
        found.sort();
        found.map(|(_, found)| found.join(" "))
    };
    let expected = ["Ambiguous(SeveralMembers)", "module z.ts"];
    assert_eq!(asked([one, two]), expected);
    assert_eq!(asked([two, one]), expected);
}

/// What a file keeps about the way of a name does not depend on who went a part of it before. Otherwise an edit elsewhere
/// would find another way to the same place, and renew the file for nothing.
#[test]
fn a_new_name_elsewhere_renews_nobody() {
    let names: Vec<_> = (0..12).map(|at| format!("n{at}")).collect();
    let all = |each: &dyn Fn(&String) -> String| names.iter().map(each).collect::<String>();
    let kit = all(&|name| format!("export function {name}() {{}}\n"));
    let index = all(&|name| format!("export {{ {name}, {name} as a_{name}, {name} as b_{name} }} from './near'\n"));
    let taken = all(&|name| format!("a_{name}, b_{name}, {name}, "));
    let user = format!("import {{ {taken} }} from './index'\n{}", all(&|name| format!("{name}(a_{name}, b_{name})\n")));
    let mut project = Fixture::new(&[
        ("kit.ts", &kit),
        ("near.ts", "export * from './kit'\n"),
        ("index.ts", &index),
        // The first by path, so that it asks before the module does that passes the names on.
        ("a.ts", &user),
        ("pad.ts", ""),
    ]);
    for text in ["export const pad = 1\n", "export const other = 1\n"] {
        everything(&project.now());
        project.edit("pad.ts", Some(text));
        assert_eq!(project.last.dropped_results, 1, "{text}");
    }
}

/// What a script module gives by the value that it exports goes through clauses and stars like a name.
#[test]
fn the_value_of_a_script_module_is_passed_on() {
    let whole = ("lib.js", "function x() {}\nmodule.exports = { x }\n");
    let star = ("index.ts", "export * from './lib'\n");
    assert_eq!(meant(&[star, whole]), "lib.js:1:10 x");
    let taken = ("lib.js", "module.exports = require('./far')\n");
    let far = ("far.js", "class Far { x() {} }\nmodule.exports = new Far()\n");
    assert_eq!(meant(&[star, taken, far]), "far.js:1:13 x");
    assert_eq!(meant(&[star, taken, ("far.js", "exports.x = 1\n")]), "far.js:1:9 x");
    let spread = ("lib.js", "module.exports = { y: 1, ...require('./far') }\n");
    assert_eq!(meant(&[star, spread, ("far.js", "exports.x = 1\n")]), "far.js:1:9 x");
    // Two modules that take in each other hold nothing that neither has.
    let round = [
        star,
        ("lib.js", "module.exports = { ...require('./far') }\n"),
        ("far.js", "module.exports = { ...require('./lib') }\n"),
    ];
    assert_eq!(meant(&round), "Unresolved(UnknownName)");
    // Names behind a star that leads nowhere can be any.
    let open = ("lib.js", "export * from './missing'\n");
    assert_eq!(meant(&[star, open]), "Unresolved(IncompleteUnit)");
    assert_eq!(
        meant(&[("index.ts", "export * from './lib'\nexport * from './far'\n"), open, ("far.js", X)]),
        "far.js:1:17 x"
    );
}

/// A name of a script module can be given two values, and nobody knows which one counts.
#[test]
fn a_name_with_two_values_is_open() {
    let one = ("one.ts", "export function x() {}\nexport function y() {}\n");
    let open = "Ambiguous(SeveralMembers)";
    let lib = |text: &str| meant(&[("index.js", text), one]);
    let given = "const { x, y } = require('./one')\nif (y) exports.x = y\nelse exports.x = x\n";
    assert_eq!(lib(given), open);
    assert_eq!(lib("function own() {}\nexports.x = own\nexports.x = require('./one').y\n"), open);
    assert_eq!(lib("let { x } = require('./one')\nif (!x) x = () => {}\nexports.x = x\n"), open);
    // The same value twice, and the line that compilers write first.
    assert_eq!(lib("const { x } = require('./one')\nexports.x = x\nexports.x = x\n"), "one.ts:1:17 x");
    assert_eq!(lib("exports.x = void 0\nconst { y } = require('./one')\nexports.x = y\n"), "one.ts:2:17 y");
    // The same through a module that passes the name on.
    let star = [("index.ts", "export * from './lib'\n"), ("lib.js", given), one];
    assert_eq!(meant(&star), open);
    // Overloads are one function, and a type is no second value.
    let overloads = "export default function x(a: string): void\nexport default function x(a: number): void\nexport default function x() {}\n";
    let user = "import x from './index'\nx('')\n";
    let now = Fixture::new(&[("index.ts", overloads), ("user.ts", user)]).now();
    assert_eq!(ask(&now, "user.ts", user, "|x('')"), ["index.ts:3:25 x"]);
}

const WEB: &str = "export function run() {}\nexport default function build() {}\n";
const NODE: &str = "export function run() {}\nexport function only() {}\nexport default function make() {}\n";
/// Leads browsers to `web.js` and everybody else to `node.js`.
const BY_BUILD: &str =
    r##"{ "type": "module", "imports": { "#kit": { "browser": "./web.js", "default": "./node.js" } } }"##;

/// A clause can lead every build to a module of its own. The name means something in each of them, whatever way it takes.
#[test]
fn a_name_from_another_module_in_each_build_means_all_of_them() {
    let user = "import { run, only, gone } from './index'\nrun(); only(); gone()\n";
    let project = |others: &[(&'static str, &'static str)]| {
        let mut files = vec![("package.json", BY_BUILD), ("node.js", NODE), ("web.js", WEB), ("user.js", user)];
        files.retain(|(path, _)| others.iter().all(|(other, _)| other != path));
        files.extend_from_slice(others);
        Fixture::new(&files)
    };
    let of =
        |now: &Generation| ["|run()", "|only()", "|gone()"].map(|quote| ask(now, "user.js", user, quote).join(" "));
    let (both, only) = ("node.js:1:17 run + web.js:1:17 run", "node.js:2:17 only");
    let (nothing, open) = ("Unresolved(UnknownName)", "Ambiguous(SeveralMembers)");
    let (star, near) = (("index.js", "export * from '#kit'\n"), ("near.js", "export * from '#kit'\n"));
    let more = "export * from './more'\nexport * from '#kit'\n";
    for (others, expected) in [
        (&[star][..], [both, only, nothing]),
        (&[("index.js", "export * from './near'\n"), near], [both, only, nothing]),
        (&[("index.js", "export { run, only } from '#kit'\n")], [both, only, nothing]),
        (&[("index.js", "import { run, only } from '#kit'\nexport { run, only }\n")], [both, only, nothing]),
        // One of the modules leads back.
        (&[star, ("web.js", "export function run() {}\nexport * from './index'\n")], [both, only, nothing]),
        // Another star has the name as well, or another name.
        (&[("index.js", more), ("more.js", X), ("web.js", WEB)], [both, only, nothing]),
        (&[("index.js", more), ("more.js", "export function run() {}\n")], [open, only, nothing]),
        // A nearer clause hides what the star has.
        (&[("index.js", "export function run() {}\nexport * from '#kit'\n")], ["index.js:1:17 run", only, nothing]),
        (
            &[
                ("index.js", "export * from './near'\nexport * from './other'\n"),
                ("near.js", "export function run() {}\nexport * from './deep'\n"),
                ("deep.js", "export * from '#kit'\n"),
                ("other.js", "export {}\n"),
            ],
            ["near.js:1:17 run", only, nothing],
        ),
        // Beside a star that leads nowhere, a name that nobody has can be there.
        (
            &[("index.js", "export * from './nowhere'\nexport * from '#kit'\n")],
            [both, only, "Unresolved(IncompleteUnit)"],
        ),
    ] {
        assert_eq!(of(&project(others).now()), expected, "{others:?}");
    }
    // Both lists have every use, also under other names, and neither name is free.
    let renamed = "import make from '#kit'\nimport { go } from './index'\ngo(make)\n";
    let now = project(&[("index.js", "export { run as go } from '#kit'\n"), ("user.js", renamed)]).now();
    for (path, text) in [("node.js", NODE), ("web.js", WEB)] {
        let uses = uses_of(&now, path, text, "|run", Purpose::Read);
        assert_eq!(uses, ["index.js:1:10 run", "index.js:1:17 go", "user.js:2:10 go", "user.js:3:1 go"], "{path}");
        let default = if path == "node.js" { "|make" } else { "|build" };
        assert_eq!(uses_of(&now, path, text, default, Purpose::Read), ["user.js:1:8 make", "user.js:3:4 make"]);
        let shared = uses_of(&now, path, text, "|run", Purpose::Rename);
        assert!(shared.iter().any(|line| line == "SharedToken index.js:1:10 run"), "{shared:?}");
    }
    // A module that hands on all names, and one that is loaded as a value, are another one in each build as well.
    let whole = "import * as all from './index'\nimport('#kit').then(all)\n";
    let now = project(&[star, ("user.js", whole)]).now();
    let against = uses_of(&now, "web.js", WEB, "|run", Purpose::Rename);
    assert_eq!(against, ["HandedOn user.js:2:9 #kit"]);
    let now = project(&[star, ("user.js", "import * as all from './index'\nuse(all)\n")]).now();
    assert_eq!(uses_of(&now, "web.js", WEB, "|run", Purpose::Rename), ["HandedOn user.js:2:5 all"]);
}

/// A name can stand for a module that is another one in each build. Whoever has the name means something in each of them,
/// also behind a clause that hands it on, and no single module can change alone.
#[test]
fn a_clause_hands_on_the_module_of_every_build() {
    let row = "import * as kit from '#kit'\n";
    let (named, all) = (format!("{row}export {{ kit }}\n"), "export * as kit from '#kit'\n".to_string());
    let (default, script) = (format!("{row}export default kit\n"), "const kit = require('#kit')\nexports.kit = kit\n");
    for index in [&*named, &all, &default, script] {
        let take = if index == default { "import kit" } else { "import { kit }" };
        let user = format!("{take} from './index'\nkit.run()\nconst {{ run }} = kit\n");
        let files =
            [("package.json", BY_BUILD), ("node.js", NODE), ("web.js", WEB), ("index.js", index), ("user.js", &user)];
        let now = Fixture::new(&files).now();
        let Answer::Module(shown, ..) = definition(&now, file_id(&now, "user.js"), 2, 1) else { panic!("{index}") };
        assert_eq!(shown, ModuleName { file: file_id(&now, "node.js"), import: None }, "{index}");
        for (path, text) in [("node.js", NODE), ("web.js", WEB)] {
            let uses = ["user.js:2:5 run", "user.js:3:9 run"];
            assert_eq!(uses_of(&now, path, text, "|run", Purpose::Read), uses, "{path} behind {index}");
            let against = uses_of(&now, path, text, "|run", Purpose::Rename);
            let is_shared = uses.iter().all(|at| against.contains(&format!("SharedToken {at}")));
            assert!(is_shared, "{path} behind {index}: {against:?}");
        }
    }
    // The file that imports it knows each. Behind a value of it there is one of them, and nobody knows which.
    let index = format!("{row}kit.run()\nexport function get() {{ return kit }}\n");
    let user = "import { get } from './index'\nget().run()\n";
    let files =
        [("package.json", BY_BUILD), ("node.js", NODE), ("web.js", WEB), ("index.js", &*index), ("user.js", user)];
    let now = Fixture::new(&files).now();
    for (path, text) in [("node.js", NODE), ("web.js", WEB)] {
        let uses = ["index.js:2:5 run", "OpenUse(UnknownReceiver) user.js:2:7 run"];
        assert_eq!(uses_of(&now, path, text, "|run", Purpose::Read), uses, "{path}");
    }
}

/// In one build the module is none of the project, and what its functions hand back can be whatever they were given.
#[test]
fn an_outside_module_of_one_build_can_hand_back_what_it_gets() {
    let manifest = r##"{ "type": "module", "imports": { "#kit": { "browser": "outside", "default": "./node.ts" } }, "dependencies": { "outside": "1" } }"##;
    let node = "export class Box { save() {} }\nexport function wrap(value: unknown): Box { return new Box() }\n";
    let own = "class Own { save() {} }\n";
    for (user, at) in [
        (format!("import {{ wrap }} from '#kit'\n{own}wrap(new Own()).save()\n"), "3:17"),
        (format!("import * as kit from '#kit'\n{own}kit.wrap(new Own()).save()\n"), "3:21"),
    ] {
        let now = Fixture::new(&[("package.json", manifest), ("node.ts", node), ("user.ts", &user)]).now();
        let uses = uses_of(&now, "user.ts", &user, "|save", Purpose::Read);
        assert_eq!(uses, [format!("OpenUse(UnknownReceiver) user.ts:{at} save")]);
    }
}

#[test]
fn every_sequence_of_edits_to_builds_equals_a_fresh_build() {
    let user = |from: &str| {
        format!("import make, {{ run, only as one, more }} from '{from}'\nimport * as all from '{from}'\nrun(one, more, make, all.run, all)\n")
    };
    let users = ["./index", "./near", "#kit"].map(user);
    let clauses = "export * from './near'\nexport { run as more } from '#kit'\n";
    let files = [
        ("package.json", BY_BUILD),
        ("node.js", NODE),
        ("web.js", WEB),
        ("index.js", clauses),
        ("near.js", "export * from '#kit'\nexport * from './far'\n"),
        ("far.js", "export function more() {}\n"),
        ("a.js", &*users[0]),
        ("b.js", &*users[1]),
        ("c.js", &*users[2]),
    ];
    let swapped = BY_BUILD.replace("web.js", "far.js");
    let one = BY_BUILD.replace("./web.js", "./none.js");
    let variants = [
        ("package.json", texts([Some(BY_BUILD), Some(&swapped), Some(&one), None])),
        (
            "web.js",
            texts([Some(WEB), None, Some("export * from './index'\nexport function only() {}\n"), Some("export {}\n")]),
        ),
        ("node.js", texts([Some(NODE), Some("export { run, make as default } from './far'\n"), None, Some(NODE)])),
        (
            "near.js",
            texts([
                Some(files[4].1),
                Some("export * from '#kit'\n"),
                Some("import make, { run } from '#kit'\nexport { run as only, make as default }\n"),
                None,
            ]),
        ),
        (
            "far.js",
            texts([
                Some(files[5].1),
                Some("export function run() {}\nexport function make() {}\n"),
                Some("module.exports = require('#kit')\n"),
                None,
            ]),
        ),
        (
            "index.js",
            texts([Some(clauses), Some("export * from '#kit'\nexport * from './near'\n"), None, Some("export {}\n")]),
        ),
    ];
    try_edits(Fixture::new(&files), &variants);
}

/// Names that a user asks for in vain can be behind a star that leads nowhere, also behind one of several, and also when
/// the star comes with an edit.
#[test]
fn a_star_that_leads_nowhere_leaves_every_name_open() {
    let gone = "import { gone } from './index'\ngone()\n";
    let (star, both) = ("export * from './a'\n", "export * from './a'\nexport * from './b'\n");
    let (nothing, open) = ("Unresolved(UnknownName)", "Unresolved(IncompleteUnit)");
    for index in [star, both] {
        let mut project = Fixture::new(&[("index.ts", index), ("a.ts", X), ("b.ts", "export {}\n"), ("user.ts", gone)]);
        let show = |project: &Fixture| {
            assert_eq!(everything(&project.now()), everything(&project.fresh()));
            ask(&project.now(), "user.ts", gone, "|gone()").join(" ")
        };
        assert_eq!(show(&project), nothing);
        project.edit("index.ts", Some(&format!("{index}export * from './nowhere'\n")));
        assert_eq!(show(&project), open);
        project.edit("index.ts", Some(index));
        assert_eq!(show(&project), nothing);
        project.edit("b.ts", Some("export * from './nowhere'\n"));
        assert_eq!(show(&project), if index == both { open } else { nothing });
    }
}

/// An edit of a name in the middle of a way, which neither the user nor the declaration spells.
#[test]
fn an_edit_in_the_middle_of_a_way_is_heard() {
    // The user asks first, so that no file on the way has asked for a part of it.
    let show = |project: &Fixture| {
        let found = ask(&project.now(), "user.ts", USER, "|x()").join(" ");
        assert_eq!(everything(&project.now()), everything(&project.fresh()));
        found
    };
    // Behind the place where two ways part.
    let middle = "export { q as y, q as z } from './d'\n";
    let mut project = Fixture::new(&[
        ("index.ts", "export * from './a'\nexport * from './b'\n"),
        ("a.ts", "export { y as x } from './c'\n"),
        ("b.ts", "export { z as x } from './c'\n"),
        ("c.ts", middle),
        ("d.ts", "export function q() {}\nexport function r() {}\n"),
        ("user.ts", USER),
    ]);
    assert_eq!(show(&project), "d.ts:1:17 q");
    project.edit("c.ts", Some("export { q as y, r as z } from './d'\n"));
    assert_eq!(show(&project), "Ambiguous(SeveralMembers)");
    // Only the conditions of the package change, and with them the module of one build.
    let index = ("index.ts", "export * from '#kit'\n");
    let manifest = BY_BUILD.replace("node.js", "one.ts").replace("web.js", "two.ts");
    let files = [("package.json", &*manifest), index, ("one.ts", X), ("two.ts", X), ("three.ts", X), ("user.ts", USER)];
    let mut project = Fixture::new(&files);
    assert_eq!(show(&project), "one.ts:1:17 x + two.ts:1:17 x");
    project.edit("package.json", Some(&manifest.replace("two.ts", "three.ts")));
    assert_eq!(show(&project), "one.ts:1:17 x + three.ts:1:17 x");
    // In a circle.
    let mut project = Fixture::new(&[
        ("index.ts", "export { a as x } from './one'\n"),
        ("one.ts", "export { b as a } from './two'\n"),
        ("two.ts", "export { a as b } from './one'\n"),
        ("user.ts", USER),
    ]);
    assert_eq!(show(&project), "Unresolved(UnknownName)");
    project.edit("two.ts", Some("export function b() {}\n"));
    assert_eq!(show(&project), "two.ts:1:17 b");
}

/// Which names a star takes can be all that an edit changes, as `__all__` does in Python. No clause says so.
#[test]
fn an_edit_is_heard_that_only_changes_what_a_star_takes() {
    static NONE: LazyLock<HashedSet<Name>> = LazyLock::new(HashedSet::default);
    static HIDDEN: LazyLock<HashedSet<Name>> = LazyLock::new(|| HashedSet::from_iter([Name::new("x")]));
    /// The first module passes on names of the second, which has `x` and `y`.
    struct Two([Passes; 2], Passed);
    impl Modules for Two {
        fn passes(&self, module: FileId) -> &Passes {
            &self.0[module.index()]
        }

        fn passed(&self) -> &Passed {
            &self.1
        }

        fn facts(&self, _: FileId) -> Option<&FileFacts> {
            None
        }
    }
    let state = |kept: &'static HashedSet<Name>| {
        let star = Passes::new(Vec::new(), Stars { all_of: vec![FileId(1)], kept: Some(kept), ..Stars::NONE });
        let own = ["x", "y"].map(|name| (Name::new(name), Clause::Own));
        Two([star, Passes::new(own.into(), Stars { kept: Some(&NONE), ..Stars::NONE })], Passed::default())
    };
    let (before, after) = (state(&NONE), state(&HIDDEN));
    let tables = Tables::new(PathRules::default());
    let mut news = News::default();
    (0..2).for_each(|at| news.note(before.passes(FileId(at)), after.passes(FileId(at))));
    let still_holds = |module: u32, name: &str| {
        let reader = Reader::new(&tables, &before);
        reader.ends(Given { module: FileId(module), name: Name::new(name) });
        news.leaves(&reader.into_reads(), &after)
    };
    // The star still takes the other name, and whoever asks the second module itself hears of nothing.
    assert_eq!([still_holds(0, "x"), still_holds(0, "y"), still_holds(1, "x")], [false, true, true]);
}

/// Modules without anything but clauses, and what the language makes of them.
struct Clauses {
    own: Vec<&'static str>,
    /// A name, and the module and name that it stands for.
    taken: Vec<(&'static str, usize, &'static str)>,
    stars: Vec<usize>,
}

const NAMES: [&str; 4] = ["x", "y", "z", "default"];

impl Clauses {
    fn random(below: &mut impl FnMut(usize) -> usize, count: usize) -> Self {
        let (mut own, mut taken) = (Vec::new(), Vec::new());
        for name in NAMES {
            match below(6) {
                0 => own.push(name),
                1 => taken.push((name, below(count), NAMES[below(4)])),
                _ => {}
            }
        }
        Self { own, taken, stars: (0..below(4)).map(|_| below(count)).collect() }
    }

    fn text(&self) -> String {
        let own = self.own.iter().map(|name| match *name {
            "default" => "export default function own() {}\n".to_string(),
            name => format!("export function {name}() {{}}\n"),
        });
        // Both ways to write it, by turns.
        let taken = self.taken.iter().map(|(name, module, from)| match module % 2 {
            0 => format!("export {{ {from} as {name} }} from './m{module}'\n"),
            _ => format!("import {{ {from} as t_{name} }} from './m{module}'\nexport {{ t_{name} as {name} }}\n"),
        });
        own.chain(taken).chain(self.stars.iter().map(|module| format!("export * from './m{module}'\n"))).collect()
    }
}

/// `ResolveExport` of ECMA-262. An error is a name that comes from two places.
fn resolve_export(
    modules: &[Clauses],
    at: (usize, &'static str),
    set: &mut Vec<(usize, &'static str)>,
) -> Result<Option<(usize, &'static str)>, ()> {
    if set.contains(&at) {
        return Ok(None);
    }
    set.push(at);
    let (module, name) = at;
    if modules[module].own.contains(&name) {
        return Ok(Some(at));
    }
    if let Some((_, from, known)) = modules[module].taken.iter().find(|(given, ..)| *given == name) {
        return resolve_export(modules, (*from, known), set);
    }
    let mut found = None;
    for star in modules[module].stars.iter().filter(|_| name != "default") {
        let next = resolve_export(modules, (*star, name), set)?;
        if found.is_some() && next.is_some() && found != next {
            return Err(());
        }
        found = found.or(next);
    }
    Ok(found)
}

#[test]
fn random_modules_give_what_the_language_says_also_after_edits() {
    let mut random: u64 = 7;
    let mut below = |limit: usize| {
        random = random.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (random >> 33) as usize % limit
    };
    let user = |at: usize| format!("import d, {{ x, y, z }} from './m{at}'\nx(); y(); z(); d()\n");
    for _ in 0..60 {
        let count = 2 + below(6);
        let mut modules: Vec<_> = (0..count).map(|_| Clauses::random(&mut below, count)).collect();
        let files = modules.iter().enumerate().map(|(at, module)| (format!("m{at}.ts"), module.text()));
        let files: Vec<_> = files.chain((0..count).map(|at| (format!("u{at}.ts"), user(at)))).collect();
        let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let mut project = Fixture::new(&listed);
        for _ in 0..8 {
            let now = project.now();
            for (at, name) in (0..count).flat_map(|at| NAMES.map(|name| (at, name))) {
                let quote = if name == "default" { "|d()".to_string() } else { format!("|{name}()") };
                let found = ask(&now, &format!("u{at}.ts"), &user(at), &quote).join(" ");
                let expected = match resolve_export(&modules, (at, name), &mut Vec::new()) {
                    Ok(Some((module, name))) => format!("m{module}.ts ") + if name == "default" { "own" } else { name },
                    Ok(None) => "Unresolved(UnknownName)".into(),
                    Err(()) => "Ambiguous(SeveralMembers)".into(),
                };
                // Without the line and the column.
                let found = found
                    .split_once(':')
                    .map_or(found.clone(), |(path, rest)| format!("{path} {}", rest.rsplit(' ').next().unwrap()));
                let texts: Vec<_> = modules.iter().map(Clauses::text).collect();
                assert_eq!(found, expected, "{name} of m{at} in {texts:#?}");
            }
            let edited = below(count);
            modules[edited] = Clauses::random(&mut below, count);
            project.edit(&format!("m{edited}.ts"), Some(&modules[edited].text()));
        }
    }
}

#[test]
fn every_sequence_of_edits_to_clauses_equals_a_fresh_build() {
    let user = |from: &str| {
        format!("import {{ x, y as why, z }} from './{from}'\nimport all from './{from}'\nimport * as ns from './{from}'\nx(why, z, all, ns.x, ns.y)\n")
    };
    let users = ["index", "a", "b", "c"].map(user);
    let mut files = vec![
        ("index.ts", "export * from './a'\nexport * from './b'\n"),
        ("a.ts", "export * from './b'\nexport * from './c'\nexport const y = 1\n"),
        ("b.ts", "export * from './a'\nexport { x as z } from './c'\n"),
        ("c.ts", X),
        ("d.ts", "export * from './index'\nexport { why as y } from './b'\n"),
    ];
    let paths = ["user1.ts", "user2.ts", "user3.ts", "user4.ts"];
    files.extend(paths.into_iter().zip(users.iter().map(String::as_str)));
    let c = "import { x, y } from './a'\nexport { y as x, x as y }\nexport default x\n";
    let variants = [
        (
            "index.ts",
            texts([
                Some(files[0].1),
                Some("export * from './b'\nexport * from './d'\n"),
                Some("export { x, y, z } from './a'\nexport { default } from './c'\n"),
                None,
            ]),
        ),
        (
            "a.ts",
            texts([
                Some(files[1].1),
                Some("export * from './c'\n"),
                Some("export { z as x, x as z } from './b'\nexport * from './d'\n"),
                Some("export * from './a'\n"),
            ]),
        ),
        (
            "b.ts",
            texts([
                Some(files[2].1),
                Some("export * from './c'\nexport * from './missing'\n"),
                Some("import { x } from './c'\nexport { x as y, x as why }\nexport default x\n"),
                None,
            ]),
        ),
        (
            "c.ts",
            texts([
                Some(X),
                Some("export function y() {}\nexport default function z() {}\n"),
                Some(c),
                Some("module.exports = { x: 1, ...require('./d') }\n"),
            ]),
        ),
        (
            "d.ts",
            texts([
                Some(files[4].1),
                Some("module.exports = require('./c')\n"),
                Some("export const z = 1\nexport * from './c'\n"),
                Some("export = x\ndeclare function x(): void\n"),
            ]),
        ),
        (
            "user4.ts",
            texts([
                Some(files[8].1),
                Some("export * from './c'\ndeclare module './index' { interface x { size: 1 } }\n"),
                None,
                Some("import './a'\nexport { x as z } from './index'\n"),
            ]),
        ),
    ];
    try_edits(Fixture::new(&files), &variants);
    // The uses of a name are found whatever way it takes.
    let now = Fixture::new(&files).now();
    let uses = uses_of(&now, "c.ts", X, "|x()", Purpose::Read);
    for path in ["user2.ts:1:10 x", "user4.ts:4:1 x", "b.ts:2:10 x"] {
        assert!(uses.iter().any(|each| each == path), "{path} {uses:?}");
    }
}
