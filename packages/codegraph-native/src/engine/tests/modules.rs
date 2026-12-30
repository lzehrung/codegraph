//! The name of a whole module: what it opens, and who writes it.

use super::support::{ask, declared_in, everything, file_id, listed_as, offset_of, place, uses_of, Fixture, UNREAD};
use crate::engine::answers::{definition, module_references, Answer, ModuleName, Purpose};
use crate::engine::generation::Generation;
use crate::engine::work::counted;

const TOOLS: &str = "export function first() {}\nexport function second() {}\nexport interface Made { id: 1 }\n";
const NAMES: &str =
    "import * as tools from './tools'\nimport * as more from './more'\nexport * as again from './tools'\n\
                     tools.first()\nmore.third()\n";
const USER: &str =
    "import { again, again as other } from './names'\nimport * as names from './names'\nagain.second()\n\
                    other.first()\nnames.again.first()\nconst both = { again }\n";

/// The module that the token after the `|` opens, or why it opens none.
fn module_at(now: &Generation, path: &str, source: &str, quote: &str) -> Result<ModuleName, String> {
    let file = file_id(now, path);
    let (line, column) = now.facts(file).unwrap().lines.line_and_column(offset_of(path, source, quote));
    match definition(now, file, line, column) {
        Answer::Module(module, ..) => Ok(module),
        other => Err(format!("{other:?}")),
    }
}

/// What the token after the `|` opens as a module: a file, or the place of an import with the name that it binds.
fn opens(now: &Generation, path: &str, source: &str, quote: &str) -> String {
    let module = match module_at(now, path, source, quote) {
        Ok(module) => module,
        Err(other) => return other,
    };
    let Some(import) = module.import else { return now.file(module.file).path["/p/".len()..].to_string() };
    let import = &now.facts(module.file).unwrap().imports[import];
    let bound = import.local_span.or(import.imported_span).unwrap();
    let name = import.local.map(|name| now.facts(module.file).unwrap().text(name));
    place(now, module.file, bound.start, name.or(import.from.rsplit('/').next()).unwrap())
}

/// The places that write the name of that module, then whatever keeps the list from being complete.
fn names_of(now: &Generation, path: &str, source: &str, quote: &str) -> Vec<String> {
    let found = module_references(now, module_at(now, path, source, quote).unwrap(), 1);
    let lines = listed_as(now, &found);
    assert_eq!(found.is_complete(), found.sites.len() == lines.len(), "{lines:?}");
    lines
}

/// The literal is for a type from outside, whose member nobody here can open.
#[test]
fn a_member_of_a_literal_for_an_outside_type_opens_itself() {
    let source = "import { Plugin } from 'outside'\nconst own: Plugin = { name: 'own', load() {} }\nown.load()\n";
    let now = Fixture::new(&[("a.ts", source)]).now();
    for (quote, column) in [("|name", 23), ("|load", 36)] {
        let own = declared_in(&now, "a.ts", source, quote);
        assert!(matches!(definition(&now, own.file, 2, column), Answer::Found(found, ..) if found == own), "{quote}");
    }
    assert_eq!(definition(&now, file_id(&now, "a.ts"), 3, 5), Answer::External);
}

#[test]
fn a_name_or_an_address_of_a_module_opens_its_file() {
    let old = "const tools = require('./tools')\ntools.first()\n";
    let hand = "module.exports = require('./tools')\n";
    let part = "exports.run = require('./tools').first\nconst { second } = require('./tools')\n";
    let clauses = "import './tools'\nimport { first } from './tools'\nexport { second } from './tools'\n\
                   export * from './tools'\nimport all = require('./tools')\n";
    let calls = "let made: import('./tools').Made\nconst late = import('./tools')\n\
                 declare module './tools' { interface Made { more: 1 } }\nlate; made\n";
    let files = [
        ("calls.ts", calls),
        ("clauses.ts", clauses),
        ("hand.js", hand),
        ("hub.ts", "export { again as further } from './names'\n"),
        ("last.ts", "import { further } from './hub'\nfurther.first()\n"),
        ("more.ts", "export function third() {}\n"),
        ("names.ts", NAMES),
        ("old.js", old),
        ("only.ts", "import './tools'\n"),
        ("part.js", part),
        ("tools.ts", TOOLS),
        ("user.ts", USER),
    ];
    let now = Fixture::new(&files).now();
    let expected = [
        "calls.ts:1:19 ./tools",
        "calls.ts:2:22 ./tools",
        "calls.ts:3:17 ./tools",
        "clauses.ts:1:9 ./tools",
        "clauses.ts:2:24 ./tools",
        "clauses.ts:3:25 ./tools",
        "clauses.ts:4:16 ./tools",
        "clauses.ts:5:8 all",
        "clauses.ts:5:23 ./tools",
        "hand.js:1:27 ./tools",
        "hub.ts:1:10 again",
        "hub.ts:1:19 further",
        "last.ts:1:10 further",
        "last.ts:2:1 further",
        "names.ts:1:13 tools",
        "names.ts:1:25 ./tools",
        "names.ts:3:13 again",
        "names.ts:3:25 ./tools",
        "names.ts:4:1 tools",
        "old.js:1:7 tools",
        "old.js:1:24 ./tools",
        "old.js:2:1 tools",
        "only.ts:1:9 ./tools",
        "part.js:1:24 ./tools",
        "part.js:2:29 ./tools",
        "user.ts:1:10 again",
        "user.ts:1:17 again",
        "user.ts:1:26 other",
        "user.ts:3:1 again",
        "user.ts:4:1 other",
        "user.ts:5:7 again",
        "user.ts:6:16 again",
    ];
    for at in expected {
        let (path, rest) = at.split_once(':').unwrap();
        let (_, source) = files.iter().find(|(name, _)| *name == path).unwrap();
        let mut rest = rest.split([':', ' ']);
        let mut number = || rest.next().unwrap().parse::<usize>().unwrap();
        let (line, column) = (number(), number());
        let start: usize = source.split_inclusive('\n').take(line - 1).map(str::len).sum();
        // One text has no two equal lines, so the rest of the source quotes exactly this place.
        let quote = format!("{}|{}", &source[start..start + column - 1], &source[start + column - 1..]);
        assert_eq!(opens(&now, path, source, &quote), "tools.ts", "{at}");
        assert_eq!(names_of(&now, path, source, &quote), expected, "{at}");
    }
    assert_eq!(opens(&now, "names.ts", NAMES, "|more.third"), "more.ts");
    // What the module declares has its own uses, and none of these.
    let first = uses_of(&now, "tools.ts", TOOLS, "function |first", Purpose::Read);
    let own = [
        "clauses.ts:2:10 first",
        "last.ts:2:9 first",
        "names.ts:4:7 first",
        "old.js:2:7 first",
        "part.js:1:34 first",
        "user.ts:4:7 first",
        "user.ts:5:13 first",
    ];
    assert_eq!(first, own);
}

/// Agents take the place of a string from its opening quote, or count from 0.
#[test]
fn a_place_on_either_quote_means_the_address() {
    let user = "import * as kit from './kit'\nkit['run']()\nimport './gone'\nimport 'far'\n";
    let now = Fixture::new(&[("kit.ts", "export function run() {}\n"), ("user.ts", user)]).now();
    for quote in ["from |'./kit'", "from '|./kit'", "from './|kit'", "from './kit|'"] {
        assert_eq!(opens(&now, "user.ts", user, quote), "kit.ts", "{quote}");
    }
    let others = ["|from", "'|./gone", "'|far"].map(|quote| opens(&now, "user.ts", user, quote));
    assert_eq!(others, ["Nothing", "Open(MissingModule)", "External"]);
    assert_eq!(ask(&now, "user.ts", user, "kit[|'run'"), ["kit.ts:1:17 run"]);
}

/// A name that a module takes from another one came through an import of that one. The module itself did not.
#[test]
fn the_way_to_a_module_is_the_one_through_an_export() {
    let now = Fixture::new(&[("more.ts", ""), ("names.ts", NAMES), ("tools.ts", TOOLS), ("user.ts", USER)]).now();
    let way = |path: &str, source: &str, quote: &str| {
        let file = file_id(&now, path);
        let (line, column) = now.facts(file).unwrap().lines.line_and_column(offset_of(path, source, quote));
        let Answer::Module(_, _, taken) = definition(&now, file, line, column) else { panic!("{quote}") };
        taken.map(|taken| format!("{} {}", &now.file(taken.from).path["/p/".len()..], taken.name))
    };
    for quote in ["as |tools", "'|./tools'", "as |again", "|tools.first"] {
        assert_eq!(way("names.ts", NAMES, quote), None, "{quote}");
    }
    let through = Some("names.ts again".to_string());
    for quote in ["\n|again.", "as |other", "names.|again"] {
        assert_eq!(way("user.ts", USER, quote), through, "{quote}");
    }
}

const MAIN: &str =
    "package main\n\nimport (\n\t\"m/kit\"\n\tout \"fmt\"\n\t\"net/http\"\n\t\"m/gone\"\n\t_ \"m/kit\"\n)\n\n\
                    func main() {\n\tkit.Open(kit.Size)\n\tout.Println(http.StatusOK)\n\tgone.Do()\n}\n";
const DOTTED: &str = "package main\n\nimport . \"m/kit\"\n\nvar opened = Size\n";

/// No one file is a package, so its name opens the import, also of one that is not in the project.
#[test]
fn the_name_of_a_package_opens_the_import_that_binds_it() {
    let mut project = Fixture::new(&[
        ("go.mod", "module m\n"),
        ("app/dot.go", DOTTED),
        ("app/main.go", MAIN),
        ("kit/open.go", "package kit\n\nfunc Open(size int) {}\n"),
        ("kit/size.go", "package kit\n\nconst Size = 1\n"),
        ("other/main.go", "package main\n\nimport \"m/kit\"\n\nvar size = kit.Size\n"),
    ]);
    let now = project.now();
    for (quotes, expected) in [
        (&["|kit.Open", "(|kit.Size", "|\"m/kit\"", "\"m/|kit\""][..], &["4:2 kit", "12:2 kit", "12:11 kit"][..]),
        (&["|out.P", "|out \"", "\"|fmt"], &["5:2 out", "5:2 out", "13:2 out"]),
        (&["|http.S", "\"net/|http"], &["6:2 http", "13:14 http"]),
        (&["|gone.Do", "\"m/|gone"], &["7:2 gone", "14:2 gone"]),
        (&["_ \"|m/kit"], &["8:4 kit"]),
    ] {
        let expected: Vec<_> = expected.iter().map(|at| format!("app/main.go:{at}")).collect();
        for quote in quotes {
            assert_eq!(opens(&now, "app/main.go", MAIN, quote), expected[0], "{quote}");
            assert_eq!(names_of(&now, "app/main.go", MAIN, quote), expected[1..], "{quote}");
        }
    }
    // Only the file itself gives a package a name there.
    let unread = project.edit("app/lost.go", Some(UNREAD));
    assert_eq!(names_of(&unread, "app/main.go", MAIN, "|out.P"), ["app/main.go:5:2 out", "app/main.go:13:2 out"]);
    // A dot import binds no name of the package, and what it brings along are declarations.
    assert_eq!(opens(&now, "app/dot.go", DOTTED, "\"m/|kit"), "app/dot.go:3:10 kit");
    assert_eq!(names_of(&now, "app/dot.go", DOTTED, "\"m/|kit"), [""; 0]);
    assert_eq!(ask(&now, "app/dot.go", DOTTED, "= |Size"), ["kit/size.go:3:7 Size"]);
}

/// `gopkg.in/x.v2` can call itself whatever it likes, so a name that nobody knows could be it. An alias leaves no doubt,
/// and neither does a use that the path explains.
#[test]
fn an_outside_package_can_have_another_name_than_its_path() {
    let main = "package main\n\nimport \"far.org/some-kit\"\n\nfunc main() { kit.Run() }\n";
    let now = Fixture::new(&[("go.mod", "module m\n"), ("main.go", main)]).now();
    assert_eq!(names_of(&now, "main.go", main, "\"|far"), ["OpenUse(UnknownName) main.go:5:15 kit"]);
    let named = main.replace("\"far", "other \"far");
    let now = Fixture::new(&[("go.mod", "module m\n"), ("main.go", &named)]).now();
    assert_eq!(names_of(&now, "main.go", &named, "\"|far"), ["main.go:3:8 other"]);
    let used = main.replace("some-kit", "lib").replace("{ kit", "{ lib.Go(); kit");
    let now = Fixture::new(&[("go.mod", "module m\n"), ("main.go", &used)]).now();
    assert_eq!(names_of(&now, "main.go", &used, "\"|far"), ["main.go:5:15 lib"]);
}

/// Each build has a module of its own behind the name. A reader is shown the usual one, and the name is in the list of
/// both.
#[test]
fn a_name_for_a_module_of_each_build_is_one_of_all() {
    let manifest = r##"{ "imports": { "#kit": { "browser": "./web.ts", "default": "./node.ts" } } }"##;
    let user = "import * as kit from '#kit'\nimport * as web from './web'\nkit.run()\nweb.run()\n";
    let run = "export function run() {}\n";
    let files = [("node.ts", run), ("package.json", manifest), ("user.ts", user), ("web.ts", run)];
    let now = Fixture::new(&files).now();
    let shared = ["user.ts:1:13 kit", "user.ts:1:23 #kit"];
    for quote in ["as |kit", "'|#kit", "|kit.run"] {
        assert_eq!(opens(&now, "user.ts", user, quote), "node.ts", "{quote}");
        assert_eq!(names_of(&now, "user.ts", user, quote), [&shared[..], &["user.ts:3:1 kit"]].concat(), "{quote}");
    }
    let own = ["user.ts:2:13 web", "user.ts:2:23 ./web", "user.ts:3:1 kit", "user.ts:4:1 web"];
    assert_eq!(names_of(&now, "user.ts", user, "|web.run"), [&shared[..], &own].concat());
    // One build has a function there, and the other one a module. The usual one is shown, and both have the name.
    let (user, given) = ("import { run } from '#kit'\nrun\n", "export * as run from './far'\n");
    let usual = ["node.ts:1:13 run", "node.ts:1:23 ./far", "user.ts:1:10 run", "user.ts:2:1 run"];
    let other = ["user.ts:1:10 run", "user.ts:2:1 run", "web.ts:1:13 run", "web.ts:1:23 ./far"];
    for (node, web, shown, giving, all) in
        [(run, given, "Found", "web.ts", other), (given, run, "far.ts", "node.ts", usual)]
    {
        let files = [("far.ts", ""), ("node.ts", node), ("package.json", manifest), ("user.ts", user), ("web.ts", web)];
        let now = Fixture::new(&files).now();
        assert!(opens(&now, "user.ts", user, "\n|run").starts_with(shown), "{shown}");
        assert_eq!(names_of(&now, giving, given, "'|./far"), all);
    }
}

/// Whatever could be another name of the module keeps the list from being complete, and nothing else does.
#[test]
fn a_list_of_a_module_says_what_it_does_not_know() {
    let user = "import * as kit from './kit'\nkit.run()\n";
    let own = ["user.ts:1:13 kit", "user.ts:1:23 ./kit", "user.ts:2:1 kit"];
    let with = |path: &str, text: &str, manifest: &str| {
        let kit = ("kit.ts", "export function run() {}\n");
        let files =
            [("far.ts", "export const far = 1\n"), kit, ("package.json", manifest), (path, text), ("user.ts", user)];
        let lines = names_of(&Fixture::new(&files).now(), "user.ts", user, "|kit.run");
        // A place starts with its path, and a doubt with its kind.
        let count = lines.iter().take_while(|line| line.starts_with(char::is_lowercase)).count();
        (lines[..count].to_vec(), lines[count..].join(", "))
    };
    let known = own.map(String::from).to_vec();
    for (text, manifest, doubt) in [
        // A mapping that nobody reads can lead the first two there. A path to a missing file cannot lead to another one.
        ("import { run } from '@/lib/kit'\n", "{}", "UnresolvedImport more.ts"),
        ("export * from '#kit'\n", "{}", "UnresolvedImport more.ts"),
        ("import { run } from './gone/kit'\nimport './kits'\n", "{}", ""),
        ("import { run } from 'outside'\n", r#"{ "dependencies": { "outside": "1" } }"#, ""),
        // The same words that are no address of it, or a name for something else.
        ("import * as kit from './far'\nconst own = { './kit': 1 }\nkit.far; own['./kit']; './kit'\n", "{}", ""),
        ("export const text = ['\\'./kit', '\\é./kit']\n", "{}", ""),
        ("const kit = 1\nexport const use = (all: any) => all.kit + kit\n", "{}", ""),
        ("import * as own from './kit'\nexport const use = (all: any) => all.own + own.run\n", "{}", ""),
        ("export { run } from './kit'\nexport const use = (all: any) => all.run\n", "{}", ""),
        // Somebody hands the module out by a name, and nobody knows what this one belongs to.
        (
            "import * as own from './kit'\nexport { own as handed }\nexport const use = (all: any) => all.handed\n",
            "{}",
            "OpenUse(UnknownReceiver) more.ts:3:38 handed",
        ),
        // Behind the second star could be the same name, and then nobody gets either.
        (
            "import * as own from './kit'\nexport { own as handed }\nexport * from './gone'\n",
            "{}",
            "UnresolvedImport more.ts",
        ),
        ("import * as own from './kit'\nown.run(\n", "{}", "SyntaxError more.ts:2:1 own"),
    ] {
        let (sites, doubts) = with("more.ts", text, manifest);
        assert_eq!(doubts, doubt, "{text}");
        assert!(sites.ends_with(&known), "{text} {sites:?}");
    }
    let own_loader = "const tools = require('./kit')\ntools.run()\nfunction require(name) { return name }\n";
    let (_, doubts) = with("old.js", own_loader, "{}");
    assert!(doubts.contains("OpenUse(Unsupported) old.js:1:26 kit"), "{doubts}");
    // The parser cannot place the statement, or nobody can read the file.
    for broken in [
        "import * as lost frm './kit'\n",
        "import { run, from './kit'\nrun()\n",
        "import { run } from './kit\nrun()\n",
        "export * as from './kit'\n",
        "const lost = require('../p/kit.js'\nlost.run()\n",
    ] {
        let (_, doubts) = with("broken.ts", broken, "{}");
        assert!(doubts.contains("OpenUse(Unsupported) broken.ts:1") && doubts.ends_with(" kit"), "{broken} {doubts}");
        // The path to another module is none of this one.
        let (_, doubts) = with("broken.ts", &broken.replace("/kit", "/far"), "{}");
        assert_eq!(doubts, "", "{broken}");
    }
    let mut project = Fixture::new(&[("kit.ts", "export function run() {}\n"), ("user.ts", user)]);
    let unread = project.edit("lost.ts", Some(UNREAD));
    assert_eq!(names_of(&unread, "user.ts", user, "|kit.run"), [&own[..], &["UnreadableFile lost.ts"]].concat());
}

/// The answers of an old state are those of a fresh one: the module goes and comes back, two imports swap their places
/// or their addresses, and one starts to lead nowhere.
#[test]
fn an_edit_moves_the_names_of_modules() {
    let swapped = {
        let mut lines: Vec<_> = NAMES.lines().collect();
        lines.swap(0, 1);
        lines.join("\n") + "\n"
    };
    let crossed = NAMES.replacen("./tools", "./more", 1).replacen("'./more'\nexport", "'./tools'\nexport", 1);
    let more = "export function third() {}\n";
    let mut project = Fixture::new(&[("more.ts", more), ("names.ts", NAMES), ("tools.ts", TOOLS), ("user.ts", USER)]);
    let mut check = |path: &str, text: Option<&str>, names: &str, expected: &str| {
        let now = project.edit(path, text);
        assert_eq!(everything(&now), everything(&project.fresh()), "{path} {text:?}");
        assert_eq!(opens(&now, "names.ts", names, "|tools.first"), expected, "{path} {text:?}");
    };
    let (tools, lost) = ("tools.ts", "Open(MissingModule)");
    check("names.ts", Some(&swapped), &swapped, tools);
    check("names.ts", Some(&crossed), &crossed, "more.ts");
    check("names.ts", Some(NAMES), NAMES, tools);
    check("tools.ts", None, NAMES, lost);
    check("moved.ts", Some(TOOLS), NAMES, lost);
    check("moved.ts", None, NAMES, lost);
    check("tools.ts", Some(TOOLS), NAMES, tools);
    let gone = NAMES.replacen("./tools", "./gone", 1);
    check("names.ts", Some(&gone), &gone, lost);
}

/// Files that miss another path, or that have a word of the address for something of their own, have nothing to do with a
/// module. So a question about it costs the same, however many of them there are.
#[test]
fn a_question_about_a_module_leaves_other_files_alone() {
    let cost = |count: usize| {
        let other = |at| format!("import {{ gone }} from './gone{at}'\nexport const tools = gone\ntools.first()\n");
        let others = (0..count).map(|at| (format!("f{at}.ts"), other(at)));
        let own = [("names.ts", NAMES), ("tools.ts", TOOLS)].map(|(path, text)| (path.to_string(), text.to_string()));
        let files: Vec<_> = own.into_iter().chain(others).collect();
        let listed: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
        let now = Fixture::new(&listed).now();
        everything(&now);
        let module = ModuleName { file: file_id(&now, "tools.ts"), import: None };
        let (found, counts) = counted(|| module_references(&now, module, 1));
        (listed_as(&now, &found), counts)
    };
    assert_eq!(cost(5), cost(50));
}
