//! A complete list of uses and a safe rename are two claims. The second one needs evidence of its own.

use super::support::{file_id, uses_of, Fixture};
use crate::engine::answers::{rename_references, Declared, DoubtKind, Purpose};

fn changing_to(files: &[(&str, &str)], symbol: &str, name: &str) -> Option<DoubtKind> {
    let now = Fixture::new(files).now();
    let file = file_id(&now, files[0].0);
    let facts = now.facts(file).unwrap();
    let (decl, _) = facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == symbol).unwrap();
    let target = Declared { file, decl };
    let found = rename_references(&now, target, name, 1);
    found
        .obstacles
        .into_iter()
        .map(|doubt| doubt.kind)
        .find(|kind| matches!(kind, DoubtKind::Tag | DoubtKind::Captured | DoubtKind::Taken | DoubtKind::Exported))
}

#[test]
fn a_component_tag_cannot_change_to_an_intrinsic_tag() {
    let component = ("component.tsx", "export function Button() { return null; }\n");
    let direct = ("use.tsx", "import { Button } from './component';\nexport const view = <Button />;\n");
    assert_eq!(changing_to(&[component, direct], "Button", "widget"), Some(DoubtKind::Tag));
    assert_eq!(changing_to(&[component, direct], "Button", "Panel"), None);
    for user in [
        "import { Button as Panel } from './component';\nexport const view = <Panel />;\n",
        "import { Button } from './component';\nexport const value = Button;\n",
        "import * as kit from './component';\nexport const view = <kit.Button />;\n",
    ] {
        assert_eq!(changing_to(&[component, ("use.tsx", user)], "Button", "widget"), None, "{user}");
    }
}

#[test]
fn a_rename_cannot_take_a_parameter_or_let_a_block_capture_a_use() {
    for code in [
        "export function greet(message: string, taken: string) { return message + taken; }",
        "export function greet(message: string) { const taken = 1; return message + taken; }",
        "export function greet(message: string) { if (true) { const taken = 1; return message + taken; } }",
        "const taken = 'outside'; export function greet(message: string) { return message + taken; }",
    ] {
        assert_eq!(changing_to(&[("a.ts", code)], "message", "taken"), Some(DoubtKind::Captured), "{code}");
    }
    let isolated = "export function greet(message: string) { { const taken = 1; void taken; } return message; }";
    assert_eq!(changing_to(&[("a.ts", isolated)], "message", "taken"), None);
}

#[test]
fn a_new_spelling_cannot_duplicate_an_import_or_a_declaration_beside_an_import() {
    let module = ("a.ts", "export const source = 1;");
    let collision = ("b.ts", "import { source } from './a';\nexport const existing = source + 1;");
    assert_eq!(changing_to(&[module, collision], "source", "existing"), Some(DoubtKind::Captured));
    assert_eq!(changing_to(&[collision, module], "existing", "source"), Some(DoubtKind::Taken));
    let alias = ("b.ts", "import { source as local } from './a';\nexport const existing = local + 1;");
    assert_eq!(changing_to(&[module, alias], "source", "existing"), None);
}

/// What stands against a new name for the first declaration behind `|` in the first file, beside its uses.
fn against(files: &[(&str, &str)], quote: &str) -> Vec<String> {
    let now = Fixture::new(files).now();
    let (path, source) = files[0];
    let lines = |purpose| uses_of(&now, path, source, quote, purpose).into_iter();
    // The names of the kinds start with a capital letter, and the paths here do not.
    let is_kind = |line: &String| line.starts_with(char::is_uppercase);
    let doubts: Vec<_> = lines(Purpose::Read).filter(is_kind).collect();
    assert_eq!(doubts, [""; 0], "{source}: whatever only a rename has to fear leaves the list complete");
    lines(Purpose::Rename).filter(is_kind).collect()
}

/// What stands against a new name for the first `run` of a module, where `|` marks the reason.
fn against_run(source: &str) {
    let text = source.replacen('|', "", 1);
    let line = |before: &str| before.matches('\n').count() + 1;
    let reason = source.find('|').map(|at| format!("{}", line(&source[..at])));
    let found = against(&[("a.ts", &text)], "|run");
    let lines: Vec<_> = found.iter().map(|found| found.split(':').nth(1).unwrap().to_string()).collect();
    assert_eq!(lines, reason.into_iter().collect::<Vec<_>>(), "{text}\n{found:?}");
}

#[test]
fn a_member_that_nothing_else_needs_takes_a_new_name() {
    for source in [
        "export class Box { run() {} }",
        "export class Box { static run() {} }",
        "export interface Box { run: number }",
        "export enum Box { run }",
        "export class Box { constructor(public run: number) { this.run = run } }",
        "export namespace Box { export function run() {} }",
        "export class Box { run() {} size = 1 }\nexport class Can { run() {} color = 1 }\nexport const all = [Box, Can]",
        "export class Box { run() {} }\nexport class Can { run() {} }\nexport const box = new Box()",
        "export class Box { private run() {} }\nexport interface Can { run(): void }",
        "export class Box { private run() {} }\nexport const get = (box: Box) => box['run']",
        "export class Box { run() {} }\nexport type Texts<T extends string[]> = { [K in keyof T]: `${T[K]}` }",
    ] {
        against_run(source);
    }
    assert_eq!(
        against(&[("a.ts", "export class Box { #run = 1; get(key: string) { return this[key] } }")], "|#run"),
        [""; 0]
    );
}

/// `extends make(Base)`: whoever runs the code knows the class above, and the text does not.
#[test]
fn a_member_keeps_its_name_where_a_class_has_a_base_that_nobody_knows() {
    let model = "class Model { label() {} show() { return this.label() } }\nconst make = () => Model\n";
    let refused = |source: &str, quote: &str| {
        let now = Fixture::new(&[("a.js", source)]).now();
        let found = uses_of(&now, "a.js", source, quote, Purpose::Rename);
        found.iter().any(|line| line.starts_with("Linked") || line.starts_with("Outside"))
    };
    for (user, is_refused) in [
        ("class User extends make() { label() {} }", true),
        ("const Loud = (Base) => class extends Base { label() {} }\nclass User extends Loud(Model) {}", true),
        ("const Base = make()\nclass Mid extends Base {}\nclass User extends Mid { label() {} }", true),
        ("import { mix } from 'mix'\nclass User extends mix(Model) { label() {} }", true),
        // No code from outside can hand out a class that it was not given.
        ("import { mix } from 'mix'\nclass User extends mix('user') { label() {} }", false),
        ("class User extends make() { other() {} }", false),
        ("class User { label() {} }", false),
        // The keys of a literal are no code of a class, whatever it copies.
        ("const user = { ...make(), label: 1 }", false),
    ] {
        assert_eq!(refused(&format!("{model}{user}"), "class Model { |label"), is_refused, "{user}");
    }
    // The same from below: the class further up can have the name.
    for (above, is_refused) in [("make()", true), ("Model", false)] {
        let user = format!("{model}class Mid extends {above} {{}}\nclass User extends Mid {{ go() {{}} }}");
        assert_eq!(refused(&user, "Mid { |go"), is_refused, "{above}");
    }
    let outside = "import { Base } from 'kit'\nclass Mid extends Base {}\nclass User extends Mid { go() {} }";
    assert!(refused(outside, "Mid { |go"));
}

/// The compiler compares types by their members, and code can look for one by a string.
#[test]
fn a_member_keeps_its_name_where_something_else_has_to_have_it_too() {
    for source in [
        "export interface Box { run: number }\nexport interface Can { |run: number }",
        "export interface Box { run: number }\nexport const can = { |run: 1 }",
        "export interface Box { run(): void }\nexport class Can { |run() {} }",
        "export class Box { run() {} }\nexport const can = { |run() {} }",
        "export class Box { run() {} size?: number }\nexport class Can { |run() {} color = 1 }\nexport const all = [Box, Can]",
        "export class Box { run() {} }\nexport const get = (box: Box, key: '|run') => box[key]",
        "export interface Box { run: number }\nexport type Getters = { [K in keyof Box as `get${Capitalize<K>}`]: |Box[K] }",
    ] {
        against_run(source);
    }
    // An object cannot take the place of a class with a member that only its own code sees.
    against_run("export class Box { run() {} #own = 1 }\nexport const can = { run() {} }");
}

/// `import * as kit` gives every exported name a second life as the member of an object.
#[test]
fn a_module_that_is_used_as_a_value_holds_the_names_of_its_values() {
    let kit = "export function run() {}\nexport interface Row {}\n";
    let user = |text: &str| against(&[("kit.ts", kit), ("user.ts", text)], "|run");
    for harmless in [
        "import { run } from './kit'\nrun()\nconst all = { run }",
        "import * as kit from './kit'\nkit.run()\nlet row: kit.Row\nconst { run } = kit",
        "import * as kit from './kit'\nexport { kit }",
        "import * as path from 'node:path'\nconst all = path",
    ] {
        assert_eq!(user(harmless).iter().filter(|line| line.starts_with("HandedOn")).count(), 0, "{harmless}");
    }
    assert_eq!(user("import * as kit from './kit'\nconst all = kit"), ["HandedOn user.ts:2:13 kit"]);
    assert_eq!(user("import * as kit from './kit'\nkit['r' + 'un']()"), ["HandedOn user.ts:2:1 kit"]);
    assert_eq!(user("import * as kit from './kit'\ntype Name = keyof typeof kit"), ["HandedOn user.ts:2:26 kit"]);
    let index = "export * as kit from './kit'\nexport * from './kit'\n";
    let files = |text: &'static str| [("kit.ts", kit), ("index.ts", index), ("user.ts", text)];
    let nested = files("import { kit } from './index'\nconst all = [kit]");
    assert_eq!(against(&nested, "|run"), ["HandedOn user.ts:2:14 kit"]);
    let whole = files("import * as index from './index'\nconst all = index");
    assert_eq!(against(&whole, "|run"), ["HandedOn user.ts:2:13 index"]);
    // A type is no member of the object.
    assert_eq!(against(&whole, "|Row"), [""; 0]);
    let script = |text: &str| against(&[("kit.ts", kit), ("user.js", text)], "|run");
    assert_eq!(script("const all = require('./kit')\nuse(all)"), ["HandedOn user.js:2:5 all"]);
    assert_eq!(script("const all = require('./kit')\nall.run()"), [""; 0]);
    // The properties that a CommonJS module publishes are its names as well.
    let same = "function run() {}\nmodule.exports = { |run: run }";
    for lib in ["exports.|run = 1", "module.exports = { |run() {} }", "module.exports = { |run: fs }", same] {
        let user = |text: &str| against(&[("kit.js", &lib.replace('|', "")), ("user.js", text)], lib);
        assert_eq!(user("const all = require('./kit')\nuse(all)"), ["HandedOn user.js:2:5 all"], "{lib}");
        assert_eq!(user("const all = require('./kit')\nall.run()"), [""; 0], "{lib}");
    }
}

/// The default of a CommonJS file is the object of all its exports, and whoever has that finds each by its name.
#[test]
fn a_default_import_holds_the_names_of_a_commonjs_module() {
    let kit = "exports.run = () => 1\nexports.size = 2\n";
    let user = |text: &str| against(&[("kit.js", kit), ("user.js", text)], "exports.|run");
    assert_eq!(user("import kit from './kit'\nuse(kit)\n"), ["HandedOn user.js:2:5 kit"]);
    assert_eq!(user("import { default as kit } from './kit'\nObject.keys(kit)\n"), ["HandedOn user.js:2:13 kit"]);
    assert_eq!(user("import kit from './kit'\nkit.run() + kit.size\n"), [""; 0]);
    assert_eq!(user("import { size } from './kit'\nuse(size)\n"), [""; 0]);
}

/// Whoever takes names from a module that is loaded spells them. Whoever has the module can take any.
#[test]
fn a_loaded_module_holds_its_names_as_soon_as_code_has_it() {
    let kit = "export function run() {}\nexport const size = 1, name = 2\n";
    let user = |text: &str| against(&[("kit.ts", kit), ("user.js", text)], "|run");
    for free in [
        "const { size = 2 } = await import('./kit')",
        "import('./kit').then(({ size }) => use(size), use)",
        "import('./kit').then(async function ({ size: other }) { use(other) })",
        "import('./kit').then(kit => use(kit.size))",
        "const { size, ...rest } = require('./kit')\nrest.run()",
        "const kit = await import('./kit')\nuse(kit[on ? 'size' : 'name'])",
        // Nothing has this name, which is undefined and no module.
        "const kit = await import('./kit')\nkit.other?.()",
        "import * as kit from './kit'\nkit.other?.()",
        "await import('./kit')",
        "require('./kit')",
    ] {
        assert_eq!(user(free), [""; 0], "{free}");
    }
    for held in [
        "import('|./kit').then(use)",
        "import('|./kit').then((kit) => use(kit))",
        "import('|./kit').then(({ size, ...rest }) => use(rest))",
        "import('|./kit').then(({ size, [key]: other }) => use(size))",
        "import('|./kit').then(function ({ size }) { use(arguments) })",
        "const { size, [key]: other } = await import('|./kit')",
        "const { size, ...rest } = require('|./kit')\nuse(rest)",
        // It has no such export, so nobody knows what this is.
        "const { size, default: all } = await import('|./kit')",
        "import * as kit from './kit'\nconst { size, [key]: other } = |kit",
    ] {
        let (before, after) = held.split_once('|').unwrap();
        let (line, column) = (before.lines().count(), before.lines().last().unwrap().len() + 1);
        let place = format!("HandedOn user.js:{line}:{column} {}", after.split('\'').next().unwrap());
        assert_eq!(user(&held.replace('|', "")), [place], "{held}");
    }
    // Another module can give the names on, and a clause of it can keep the name.
    for (index, is_given) in [
        ("export * from './kit'\n", true),
        ("export { run } from './kit'\n", true),
        ("import { run } from './kit'\nexport { run }\n", true),
        ("export { run as go } from './kit'\n", false),
        ("export { size } from './kit'\n", false),
    ] {
        for text in ["import('./index').then(use)\n", "import * as all from './index'\nuse(all)\n"] {
            let found = against(&[("kit.ts", kit), ("index.ts", index), ("user.js", text)], "|run");
            assert_eq!(found.iter().any(|line| line.starts_with("HandedOn")), is_given, "{index}{text}{found:?}");
        }
    }
}

/// The top of a script declares members of the global object.
#[test]
fn a_global_object_that_is_used_as_a_value_holds_the_values_of_scripts() {
    let script = ("one.js", "var count = 1\n");
    let user = |text: &str| against(&[script, ("user.js", text)], "|count");
    assert_eq!(user("const all = globalThis\n"), ["HandedOn user.js:1:13 globalThis"]);
    assert_eq!(user("const name = 'cou' + 'nt'\nwindow[name]\n"), ["HandedOn user.js:2:1 window"]);
    assert_eq!(user("globalThis.count = 2\nwindow.close()\n"), [""; 0]);
    assert_eq!(user("function run(self) { return self }\n"), [""; 0]);
    let holder = ("user.ts", "export const all = globalThis\n");
    // The names of a module are not there, nor are types.
    assert_eq!(against(&[("a.ts", "export const count = 1\n"), holder], "|count"), [""; 0]);
    assert_eq!(against(&[("a.ts", "type Count = 1\n"), holder], "|Count"), [""; 0]);
}

/// `<b/>` calls a function that only a comment or the configuration names.
#[test]
fn a_name_that_elements_call_is_no_use_and_still_needed() {
    let view =
        "/* @jsx make */\n/** @jsxfrag Part */\nfunction make() {}\nconst Part = 1\nexport const view = <><b/></>\n";
    assert_eq!(against(&[("a.tsx", view)], "|make()"), ["Documented a.tsx"]);
    assert_eq!(against(&[("a.tsx", view)], "|Part ="), ["Documented a.tsx"]);
    let user = "/** @jsx h */\nimport { h } from './h'\nexport const view = <b/>\n";
    assert_eq!(against(&[("h.ts", "export function h() {}\n"), ("a.tsx", user)], "|h"), ["Documented a.tsx"]);
    // A file without elements calls nothing, and TypeScript has no types in comments.
    assert_eq!(against(&[("a.ts", "/** @jsx make */\nfunction make() {}\nexport {}\n")], "|make()"), [""; 0]);
    assert_eq!(against(&[("a.tsx", "/** @param {Row} row */\nclass Row {}\nexport {}\n")], "class |Row"), [""; 0]);
    let react = "export const React = { createElement() {} }\nfunction inner() { const React = 1; return React }\n";
    assert_eq!(against(&[("a.ts", react)], "const |React = {"), ["Fixed a.ts:1:14 React"]);
    assert_eq!(against(&[("a.ts", react)], "const |React = 1"), [""; 0]);
}

/// Elements call what a config names, and nothing spells it there. A file without elements only counts for what others see.
#[test]
fn a_function_that_elements_call_keeps_its_name() {
    let config = |option: &str| format!("{{ \"compilerOptions\": {{ {option} }} }}");
    let factory = config(r#""jsxFactory": "h", "jsxFragmentFactory": "Frag""#);
    let dotted = config(r#""jsxFactory": "dom.make""#);
    let from = |config: &str, path: &str, text: &str, quote: &str| {
        !against(&[(path, text), ("app/tsconfig.json", config)], quote).is_empty()
    };
    for (path, text, quote, is_called) in [
        ("dom.ts", "export function h() {}\nexport const Frag = 1\n", "function |h", true),
        ("dom.ts", "export function h() {}\nexport const Frag = 1\n", "|Frag", true),
        ("view.tsx", "export function view(h) { return h }\n", "(|h", true),
        ("size.ts", "export function area(h) { return h }\n", "(|h", false),
        ("size.ts", "class Box { h = 1; make() {} }\nexport {}\n", "|h = 1", false),
        ("dom.ts", "export function make() {}\n", "|make", false),
    ] {
        assert_eq!(from(&factory, path, text, quote), is_called, "{text} {quote}");
        assert!(!from("{}", path, text, quote), "{text} {quote}");
    }
    for (text, quote) in [
        ("export function make() {}\n", "|make"),
        ("class dom { static make() {} }\nexport {}\n", "|make"),
        ("class dom { static make() {} }\nexport {}\n", "class |dom"),
    ] {
        assert!(from(&dotted, "dom.ts", text, quote), "{text} {quote}");
    }
    assert!(from(&config(r#""reactNamespace": "dom""#), "dom.ts", "export const dom = 1\n", "|dom"));
}

#[test]
fn a_name_that_the_language_looks_for_keeps_its_spelling() {
    let jsx = "declare namespace JSX { interface IntrinsicElements { a: string } }\nexport {}\n";
    assert_eq!(against(&[("a.tsx", jsx)], "|JSX"), ["Fixed a.tsx:1:19 JSX"]);
    assert_eq!(against(&[("a.tsx", jsx)], "|IntrinsicElements"), ["Fixed a.tsx:1:35 IntrinsicElements"]);
    // The compiler takes nothing from another namespace, and only certain types from this one.
    let kit = "declare namespace Kit { interface IntrinsicElements { a: string } }\nexport {}\n";
    assert_eq!(against(&[("a.tsx", kit)], "|IntrinsicElements"), [""; 0]);
    let other = "export namespace JSX { interface Attributes { a: string } }\n";
    assert_eq!(against(&[("a.tsx", other)], "|Attributes"), [""; 0]);
    let class = "class Box { private constructor() {} }";
    assert_eq!(against(&[("a.ts", class)], "|constructor"), ["Fixed a.ts:1:21 constructor"]);
    let main = "package main\n\nfunc init() {}\n\nfunc main() {}\n\ntype box struct{}\n\nfunc (box) init() {}\n";
    assert_eq!(against(&[("a.go", main)], "|init()"), ["Fixed a.go:3:6 init"]);
    assert_eq!(against(&[("a.go", main)], "|main()"), ["Fixed a.go:5:6 main"]);
    assert_eq!(against(&[("a.go", main)], "(box) |init"), [""; 0]);
    let library = "package library\n\nfunc main() {}\n";
    assert_eq!(against(&[("a.go", library)], "|main()"), [""; 0]);
}

/// `interface Window {}` in a script adds to the one of the platform, and nobody here knows which names that has.
#[test]
fn a_global_type_can_be_a_part_of_one_that_the_platform_declares() {
    assert_eq!(against(&[("a.d.ts", "interface Shape { a: 1 }")], "|Shape"), ["Linked a.d.ts:1:11 Shape"]);
    assert_eq!(against(&[("a.d.ts", "type Shape = { a: 1 }")], "|Shape"), [""; 0]);
    assert_eq!(against(&[("a.ts", "interface Shape { a: 1 }\nexport {}")], "|Shape"), [""; 0]);
}

/// `suite.Run` looks for `SetupTest`, and no name here says so.
#[test]
fn another_module_can_need_an_exported_go_method() {
    let source = "package a\n\ntype Box struct{ Size int }\n\nfunc (b *Box) SetupTest() {}\n\nfunc (b *Box) size() int { return b.Size }\n\n\
        type Kit interface{ Open() }\n\nfunc Open() {}\n";
    let to = |quote| against(&[("a.go", source)], quote);
    assert_eq!(to("|SetupTest"), ["Outside a.go:5:15 SetupTest"]);
    assert_eq!(to("|Open() }"), ["Outside a.go:9:21 Open"]);
    for quote in ["|Size int", "|size", "func |Open"] {
        assert_eq!(to(quote), [""; 0], "{quote}");
    }
}

/// JavaScript has its types in comments, which the compiler reads. In TypeScript a comment is only read by people.
#[test]
fn a_name_in_a_documentation_tag_is_no_use_and_still_needed() {
    let user = "/**\n * Reads one row. See @param {{ of: import('./lib').Row }} [table] the count\n */\nfunction read(table, count) {}\n";
    let lib = ("lib.ts", "export interface Row {}\nexport function count() {}\n");
    assert_eq!(against(&[lib, ("user.js", user)], "|Row"), ["Documented user.js"]);
    assert_eq!(against(&[("user.js", user), lib], "|table,"), ["Documented user.js"]);
    // Words behind the name are prose, a plain comment has no tags, and nothing in another file means a parameter.
    assert_eq!(against(&[lib, ("user.js", user)], "|count"), [""; 0]);
    for plain in ["// @param {Row} row\n", "/* @param {Row} row */\n"] {
        assert_eq!(against(&[lib, ("user.js", plain)], "|Row"), [""; 0], "{plain}");
    }
    assert_eq!(against(&[lib, ("user.ts", "/** @param {Row} row */\nexport {}\n")], "|Row"), [""; 0]);
    let twice = [("a.js", "function read(table) {}\n"), ("user.js", user)];
    assert_eq!(against(&twice, "|table"), [""; 0]);
    // A tag that names a parameter never means a variable, but a type can be anything that a file declares.
    let variables = format!("{user}function count() {{ const table = 1; return table }}\nconst Row = class {{}}\n");
    assert_eq!(against(&[("user.js", &variables)], "const |table"), [""; 0]);
    assert_eq!(against(&[("user.js", &variables)], "const |Row"), ["Documented user.js"]);
    let open = "/** @type {{ a: Box\n * @param {number} size\n */\nconst Box = 1\nfunction read(size) {}\n";
    for quote in ["const |Box", "(|size"] {
        assert_eq!(against(&[("user.js", open)], quote), ["Documented user.js"]);
    }
    let next_line = "/**\n * @param {number}\n *   size how much\n */\nfunction read(size, how) {}\n";
    assert_eq!(against(&[("user.js", next_line)], "(|size"), ["Documented user.js"]);
    assert_eq!(against(&[("user.js", next_line)], ", |how"), [""; 0]);
    assert_eq!(against(&[("user.js", "/** @returns size */\nfunction read(size) {}\n")], "(|size"), [""; 0]);
    // Keys of a written type, names that a tag declares and prose are nothing outside the comment.
    let shape = "/**
 * @typedef {{ key: string,
 *  last?: Key extends string ? Base : never }} Shape
 * @property {Key} other the size
 * @type Plain<Inner> of all
 * @returns Result or prose
 */
";
    let needed = ["Key", "Base", "Plain", "Inner"];
    for name in ["key", "last", "Shape", "other", "size", "Result", "prose"].into_iter().chain(needed) {
        let source = format!("{shape}const {name} = 1\n");
        let doubts = against(&[("user.js", &source)], &format!("const |{name}"));
        assert_eq!(!doubts.is_empty(), needed.contains(&name), "{name} {doubts:?}");
    }
}

#[test]
fn a_declaration_that_another_one_can_belong_to_is_not_renamed_alone() {
    let scripts = [("one.js", "const helper = 1\n"), ("two.js", "let helper\nhelper = 2\n")];
    assert_eq!(against(&scripts, "|helper"), ["Linked two.js:1:5 helper"]);
}

#[test]
fn a_same_spelling_export_alias_keeps_its_consumers_names() {
    let source = "export function value() {}\n";
    let user = "import * as kept from './forward'\nkept.value()\nimport * as direct from './a'\ndirect.value()\n";
    let now = Fixture::new(&[
        ("a.ts", source),
        ("b.ts", "export { value as value } from './a'\n"),
        ("forward.ts", "export * from './b'\n"),
        ("use.ts", user),
    ])
    .now();
    let renamed = uses_of(&now, "a.ts", source, "|value", Purpose::Rename);
    assert_eq!(renamed, ["b.ts:1:10 value", "use.ts:4:8 value"]);
    assert!(uses_of(&now, "a.ts", source, "|value", Purpose::Read).contains(&"use.ts:2:6 value".to_string()));
    // Nobody notes which module a type has led to, and only one of the two keeps the name.
    let user = "export const run = (all: typeof import('./b')) => all.value()\n";
    let clause = "export { value as value } from './a'\n";
    let now = Fixture::new(&[("a.ts", source), ("b.ts", clause), ("use.ts", user)]).now();
    let renamed = uses_of(&now, "a.ts", source, "|value", Purpose::Rename);
    assert_eq!(renamed, ["b.ts:1:10 value", "use.ts:1:55 value", "Linked use.ts:1:55 value"]);
}

/// A clause can also give the old name back to something that had another one in between.
#[test]
fn a_name_that_comes_back_stays() {
    const OPEN: [&str; 2] = ["OpenUse(SeveralMembers) use.ts:1:10 value", "OpenUse(SeveralMembers) use.ts:3:1 value"];
    let source = "export function value() {}\n";
    let user = "import { value } from './c'\nimport { it } from './b'\nvalue()\nit()\n";
    let edits = |last: &str| {
        let forward = "export { value as it } from './a'\n";
        let files = [("a.ts", source), ("b.ts", forward), ("c.ts", last), ("use.ts", user)];
        uses_of(&Fixture::new(&files).now(), "a.ts", source, "|value", Purpose::Rename)
    };
    let back = "export { it as value } from './b'\n";
    assert_eq!(edits(back), ["b.ts:1:10 value"]);
    // Only one of the two things that have the name here would keep it.
    let size = "export interface value { size: number }\n";
    let both = [format!("{back}{size}"), format!("{size}{back}")].map(|last| edits(&last));
    assert_eq!(both, [["b.ts:1:10 value", OPEN[0], OPEN[1]], ["b.ts:1:10 value", OPEN[0], OPEN[1]]]);
}

/// What CommonJS publishes is a property with a name of its own. So a file that only names a value there keeps the name for
/// everybody behind it, however it got the value itself.
#[test]
fn a_published_key_keeps_its_name() {
    let app = "const { fee } = require('./b');\nfee();\n";
    let own = "exports.fee = () => 9;\n";
    let edits = |source: &str, middle: &str, quote: &str| {
        let now = Fixture::new(&[("a.js", source), ("app.js", app), ("b.js", middle)]).now();
        uses_of(&now, "a.js", source, quote, Purpose::Rename)
    };
    for (middle, expected) in [
        ("const fee = require('./a').fee;\nmodule.exports = { fee };\n", &["b.js:1:28 fee"][..]),
        ("const fee = require('./a').fee;\nexports.fee = fee;\n", &["b.js:1:28 fee"]),
        ("const { fee } = require('./a');\nmodule.exports = { fee };\n", &["b.js:1:9 fee", "b.js:2:20 fee"]),
        ("const { fee: mine } = require('./a');\nexports.fee = mine;\n", &["b.js:1:9 fee"]),
        // It passes on all names as they are.
        ("module.exports = require('./a');\n", &["app.js:1:9 fee", "app.js:2:1 fee"]),
        // Cautious: whoever has the module in a variable could do anything with it.
        (
            "const all = require('./a');\nmodule.exports = all;\n",
            &["app.js:1:9 fee", "app.js:2:1 fee", "HandedOn b.js:2:18 all"],
        ),
    ] {
        assert_eq!(edits(own, middle, "exports.|fee"), expected, "{middle}");
    }
    // The names of an object that is spread stay those of its own properties.
    let spread = "const all = { fee() {} };\nmodule.exports = { ...all };\n";
    assert_eq!(edits(spread, "const fee = require('./a').fee;\nexports.fee = fee;\n", "{ |fee"), ["b.js:1:28 fee"]);
    let through = "module.exports = require('./a');\n";
    for (source, kept) in [
        ("function fee() {}\nexports.fee = fee;\n", "a.js:2:15 fee"),
        ("function fee() {}\nmodule.exports = { fee };\n", "a.js:2:20 fee"),
    ] {
        assert_eq!(edits(source, through, "|fee"), [kept], "{source}");
    }
    let module = "import { fee } from './a.mjs';\nexport { fee };\n";
    let user = "import { fee } from './b.mjs';\nfee();\n";
    let source = "export function fee() {}\n";
    let now = Fixture::new(&[("a.mjs", source), ("app.mjs", user), ("b.mjs", module)]).now();
    let all = ["app.mjs:1:10 fee", "app.mjs:2:1 fee", "b.mjs:1:10 fee", "b.mjs:2:10 fee"];
    assert_eq!(uses_of(&now, "a.mjs", source, "|fee", Purpose::Rename), all);
}

/// Whoever has a module as a value finds what it publishes under names of its own, and those stay.
#[test]
fn a_module_in_other_hands_keeps_what_it_publishes() {
    let users = ["const all = require('./kit');\nuse(all);\n", "module.exports = { Kit: require('./kit') };\n"];
    for (kit, is_kept) in [
        ("function run() {}\nmodule.exports = { run };\n", true),
        ("function run() {}\nexports.run = run;\n", true),
        ("class run {}\nmodule.exports = run;\n", true),
        ("export default function run() {}\n", true),
        ("function run() {}\nexport { run as run };\n", true),
        ("function run() {}\nexport { run };\n", false),
        ("export function run() {}\n", false),
        ("export namespace Kit { export function run() {} }\n", false),
    ] {
        let found = users.map(|user| {
            let now = Fixture::new(&[("kit.ts", kit), ("user.js", user)]).now();
            uses_of(&now, "kit.ts", kit, "|run", Purpose::Rename).iter().any(|line| line.starts_with("HandedOn"))
        });
        assert_eq!(found, [!is_kept; 2], "{kit}");
    }
}

/// A module that passes on another one as a whole writes its own names on the same object. One value of it is another object.
#[test]
fn a_new_name_is_free_in_a_module_that_passes_on_a_whole_one() {
    let source = ("a.js", "exports.fee = () => 9;\n");
    let taken = Some(DoubtKind::Exported);
    for (middle, expected) in [
        ("module.exports = require('./a');\n", taken),
        ("const all = require('./a');\nmodule.exports = all;\n", taken),
        ("const mine = require('./a').fee;\nmodule.exports = mine;\n", None),
    ] {
        let middle = format!("{middle}module.exports.sum = () => 1;\n");
        let changed = |name| changing_to(&[source, ("b.js", &middle)], "fee", name);
        assert_eq!([changed("sum"), changed("rate")], [expected, None], "{middle}");
    }
    // Nobody takes the value of a module under the name that it has inside.
    let value = [("a.js", "function fee() {}\nmodule.exports = fee;\nmodule.exports.sum = () => 1;\n")];
    assert_eq!(changing_to(&value, "fee", "sum"), None);
}

/// An embedded field has the name of its type, so both take a new one together.
#[test]
fn a_go_method_that_an_interface_asks_for_keeps_its_name() {
    let kit = "package p\n\ntype Rival struct{}\n\nfunc (Rival) rate() int { return 1 }\n\nfunc (Rival) free() int { return 2 }\n\nfunc (Rival) far() {}\n\ntype Item struct{ Rival }\n";
    let user = "package p\n\ntype Getter interface{ rate() int }\n\nvar got Getter = Item{}\n";
    // The same words of another package are other names.
    let other = "package q\n\ntype Asks interface{ far() }\n";
    let files = [("p/kit.go", kit), ("p/user.go", user), ("q/other.go", other)];
    let now = Fixture::new(&files).now();
    let against = |path: &str, symbol: &str| {
        let file = file_id(&now, path);
        let facts = now.facts(file).unwrap();
        let (decl, _) = facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == symbol).unwrap();
        let found = rename_references(&now, Declared { file, decl }, "renamed", 1);
        found.obstacles.into_iter().map(|doubt| doubt.kind).collect::<Vec<_>>()
    };
    // `Item` fits the interface only because it embeds the type of the method.
    assert_eq!(against("p/kit.go", "rate"), [DoubtKind::Alike]);
    assert_eq!(against("p/user.go", "rate"), [DoubtKind::Alike]);
    assert_eq!(against("p/kit.go", "free"), []);
    assert_eq!(against("p/kit.go", "far"), []);
}

#[test]
fn an_embedded_field_is_renamed_with_its_type() {
    let base = "package p\n\ntype Base struct{ N int }\n\ntype Outer struct{ *Base }\n\nfunc use(o Outer) { o.Base.N = Outer{Base: nil}.Base.N }\n";
    let now = Fixture::new(&[("a.go", base)]).now();
    let renamed = uses_of(&now, "a.go", base, "|Base struct", Purpose::Rename);
    assert_eq!(renamed, ["a.go:5:21 Base", "a.go:7:23 Base", "a.go:7:38 Base", "a.go:7:49 Base"]);
    // The compiler says that `o.Base` is the field.
    assert_eq!(uses_of(&now, "a.go", base, "|Base struct", Purpose::Read), ["a.go:5:21 Base"]);

    let module = ("go.mod", "module example.com/app\n");
    let kit = ("kit/kit.go", "package kit\n\ntype Base struct{}\n\ntype Box[T any] struct{}\n");
    let user = "package p\n\nimport \"example.com/app/kit\"\n\ntype Outer struct {\n\tkit.Base\n\tkit.Box[int]\n}\n\nfunc use(o Outer) { _, _ = o.Base, o.Box }\n";
    let rename = |files: &[(&str, &str)], quote: &str| {
        let now = Fixture::new(&[&[kit, module], files].concat()).now();
        uses_of(&now, kit.0, kit.1, quote, Purpose::Rename)
    };
    let edits = ["user.go:6:6 Base", "user.go:10:30 Base"];
    assert_eq!(rename(&[("user.go", user)], "|Base"), edits);
    assert_eq!(rename(&[("user.go", user)], "|Box"), ["user.go:7:6 Box", "user.go:10:38 Box"]);
    // One build embeds the type and the other has a field of its own, so the one token of a use is in both.
    let (fast, other) = (
        "//go:build fast\n\npackage p\n\nimport \"example.com/app/kit\"\n\ntype Twin struct{ kit.Base }\n",
        "//go:build !fast\n\npackage p\n\ntype Twin struct{ Base int }\n",
    );
    let twins = [("fast.go", fast), ("slow.go", other), ("use.go", "package p\n\nfunc use(t Twin) { _ = t.Base }\n")];
    assert_eq!(rename(&twins, "|Base"), ["fast.go:7:23 Base", "use.go:3:26 Base", "SharedToken use.go:3:26 Base"]);
    // `Outer(Other{})` compiles because the fields have one name and one type.
    let alias = "package q\n\nimport \"example.com/app/kit\"\n\ntype Base = kit.Base\n\ntype Other struct{ Base }\n";
    let both = rename(&[("user.go", user), ("q/alias.go", alias)], "|Base");
    assert_eq!(both, ["q/alias.go:5:17 Base", edits[0], edits[1], "Linked q/alias.go:7:20 Base"]);
    assert_eq!(rename(&[("q/alias.go", alias)], "|Base"), ["q/alias.go:5:17 Base"]);
}

const ROW: &str = "package kit\ntype Row struct { Count int; At *Time }\ntype Time struct { Unix int64 }\n";

/// What stands against a new name for `Row.Count` when another file of the package holds a text.
fn against_row(text: &str) -> Vec<String> {
    against(&[("a.go", ROW), ("b.go", &format!("package kit\n{text}"))], "|Count")
}

/// Go makes one type of two structs that write the same, as soon as their values meet.
#[test]
fn a_go_field_keeps_its_name_where_another_struct_has_to_have_it_too() {
    for text in [
        "type View struct { |Count int; At *Time }\nfunc into(r Row) View { return View(r) }\n",
        "type View struct { |Count int; At *Time }\nfunc into(r *Row) *View { return (*View)(r) }\n",
        "type Box[T any] struct { |Count T; At *Time }\nfunc into(r Row) any { return Box[int](r) }\n",
        "type Now = Time\ntype View struct { |Count int; At *Now }\nvar last = Row(View{})\n",
        "type View struct { |Count int; At *Time }\ntype Third View\nvar last = Third(Row{})\n",
        // Whatever a constraint allows is converted without a name.
        "type View struct { |Count int; At *Time }\nfunc into[To, From Row | View](f From) To { return To(f) }\n",
        "type View struct { |Count int; At *Time }\ntype either interface { *Row | *View }\n",
        "type shape interface { ~struct { |Count int; At *Time } }\nfunc use[T shape](v T) {}\n",
        // One without a name takes the values of the other by an assignment.
        "func use(c struct { |Count int; At *Time }) {}\nfunc run(r Row) { use(r) }\n",
        "type Bare = struct { |Count int; At *Time }\nfunc bare(r Row) Bare { return r }\n",
        "var last struct { |Count int; At *Time } = Row{}\n",
        "type Hold struct { In struct { |Count int; At *Time } }\nfunc hold(r Row) Hold { return Hold{r} }\n",
        "func run(r Row) { var last struct { |Count int; At *Time }; last = r }\n",
        "func rows() []Row { return nil }\nfunc run() { last := struct { |Count int; At *Time }{}; last = rows()[0] }\n",
        "type list []Row\nvar all list\nfunc run() { last := struct { |Count int; At *Time }{}; last = all[0] }\n",
        "type Hold struct { V Row }\nfunc run() { _ = []Hold{{struct { |Count int; At *Time }{}}} }\n",
    ] {
        let (before, _) = text.split_once('|').unwrap();
        let line = before.lines().count() + 1;
        let column = before.lines().last().unwrap().len() + 1;
        assert_eq!(against_row(&text.replacen('|', "", 1)), [format!("Alike b.go:{line}:{column} Count")], "{text}");
    }
}

/// A type inside a function is one with `Row` as well. No other file sees its names, and its file never spells `Row`.
#[test]
fn a_go_field_is_tied_to_a_type_inside_a_function_of_another_file() {
    let kit = format!("{ROW}func load() Row {{ return Row{{}} }}\n");
    let inside = |code: &str| {
        let text = format!("package kit\nfunc run() {{\n\t{code}\n}}\n");
        against(&[("a.go", &kit), ("b.go", &text)], "|Count")
    };
    let view = "type view struct { Count int; At *Time }";
    let tied = ["Alike b.go:3:21 Count"];
    assert_eq!(inside(&format!("{view}; _ = view(load())")), tied);
    assert_eq!(inside(&format!("{view}; type third view; _ = third(load())")), tied);
    assert_eq!(inside("last := struct { Count int; At *Time }{}; last = load()"), ["Alike b.go:3:19 Count"]);
    assert_eq!(inside(&format!("{view}; _ = view{{}}")), [""; 0]);
}

/// Two structs with other fields are never one type, and two that are alike do no harm if nobody makes them meet.
#[test]
fn a_go_field_is_free_of_structs_that_never_meet_its_own() {
    for apart in [
        "type View struct { At *Time; Count int }\nvar last = View(load())\nfunc load() any { return nil }\n",
        "type View struct { Count int }\nvar last = View(load())\nfunc load() any { return nil }\n",
        "type View struct { Count int; At *Time }\nvar _ any = (*View)(nil)\n",
        // A type argument converts nothing.
        "type View struct { Count int; At *Time }\ntype Pair[K, V any] map[any]V\nvar last = Pair[Row, View]{1: {}}\n",
        "type View struct { Count int; At *Time }\nfunc make[K, V any](k K) {}\nfunc run() { make[Row, View](Row{}) }\n",
        "import \"unsafe\"\ntype View struct { Count int; At *Time }\nfunc view(r *Row) *View { return (*View)(unsafe.Pointer(r)) }\n",
    ] {
        assert_eq!(against_row(apart), [""; 0], "{apart}");
    }
    let alike = |code: &str| against(&[("a.go", &format!("package kit\n{code}\n"))], "|Count");
    // A struct inside another one comes and goes with that.
    let into = "func into(r Row) View { return View(r) }";
    let nested = format!(
        "type Row struct {{ In struct {{ Count int }} }}\ntype View struct {{ In struct {{ Count int }} }}\n{into}"
    );
    assert_eq!(alike(&nested), ["Alike a.go:3:32 Count"]);
    let table = "rows := []struct { Count int }{}; _ = rows";
    assert_eq!(alike(&format!("func one() {{ {table} }}\nfunc two() {{ {table} }}")), [""; 0]);
    assert_eq!(alike(&format!("func one() {{ {{ {table} }}; _ = func() {{ {table} }} }}")), [""; 0]);
    assert_eq!(alike(&format!("func one() {{ {table}; {{ {table} }} }}")), ["Alike a.go:2:79 Count"]);
    // What a function returns is there for its callers.
    let result = "func one() struct { Count int } { return struct { Count int }{} }";
    assert_eq!(alike(result), ["Alike a.go:2:51 Count"]);
}

/// A lower-case field of another package is another field, whatever its spelling.
#[test]
fn a_lower_case_go_field_is_only_the_same_in_its_package() {
    let module = ("go.mod", "module example.com/app\n");
    let row = ("kit/row.go", "package kit\ntype Row struct { count int }\n");
    let view = "type View struct { count int }\nfunc into(r any) View { return View(r) }\n";
    let (near, far) = (format!("package kit\n{view}"), format!("package main\n{view}"));
    assert_eq!(against(&[row, module, ("kit/view.go", &near)], "|count"), ["Alike kit/view.go:2:20 count"]);
    assert_eq!(against(&[row, module, ("main.go", &far)], "|count"), [""; 0]);
}

/// The parts of a namespace share what they export, in one file or in several scripts.
#[test]
fn a_new_name_is_free_in_every_part_of_a_namespace() {
    let two = "namespace Kit { export const two = 2 }";
    let beside = |other: &str| format!("export const none = 0\nexport {two}\nexport {other}");
    for (other, name, expected) in [
        ("namespace Kit { export const one = 1 }", "one", Some(DoubtKind::Taken)),
        ("namespace Kit { export const three = none }", "none", Some(DoubtKind::Captured)),
        ("namespace Kit { export type One = 1 }", "One", Some(DoubtKind::Taken)),
        ("namespace Kit { export const one = 1 }", "free", None),
        ("namespace Other { export const one = 1 }", "one", None),
        ("namespace Kit.Part { export const three = none }", "none", Some(DoubtKind::Captured)),
        ("namespace Kit.one { export const three = 3 }", "one", Some(DoubtKind::Taken)),
        ("namespace Kit.Part { export const one = 1 }", "one", None),
    ] {
        assert_eq!(changing_to(&[("a.ts", &beside(other))], "two", name), expected, "{other} {name}");
    }
    let one = "namespace Kit { export const one = 1 }";
    assert_eq!(changing_to(&[("a.ts", two), ("b.ts", one)], "two", "one"), Some(DoubtKind::Taken));
    let modules = [("a.ts", &*format!("export {two}")), ("b.ts", &*format!("export {one}"))];
    assert_eq!(changing_to(&modules, "two", "one"), None);
}

/// `const { two } = require("./a")` and `import { two } from "./a"` give the property of a CommonJS module a variable.
#[test]
fn a_new_name_for_a_property_is_free_where_an_import_binds_it() {
    for lib in ["exports.two = () => 1\n", "module.exports = { two: () => 1 }\n"] {
        for binding in ["const { two } = require('./a')\n", "import { two } from './a'\n"] {
            for (user, is_free) in [
                ("function run(one) { return two() + one }\n", false),
                ("function run() { return two() + one() }\n", false),
                ("const one = two()\n", false),
                ("function run(one) { return one }\ntwo()\n", true),
                ("function run() { return two() }\n", true),
            ] {
                let user = format!("{binding}{user}");
                let found = changing_to(&[("a.js", lib), ("b.js", &user)], "two", "one");
                assert_eq!(found, (!is_free).then_some(DoubtKind::Captured), "{lib}{user}");
            }
        }
        for apart in [
            "const { two: it } = require('./a')\nconst one = it()\n",
            "const a = require('./a')\nconst one = a.two()\n",
        ] {
            assert_eq!(changing_to(&[("a.js", lib), ("b.js", apart)], "two", "one"), None, "{lib}{apart}");
        }
    }
}

/// Node runs a file inside of a function, and nothing at the top of the file can repeat the name of a parameter.
#[test]
fn a_new_name_at_the_top_of_a_file_is_none_that_node_gives_it() {
    let top = "const { two } = require('./a')\n";
    let inside = "function run() { const { two } = require('./a')\nreturn two() }\n";
    let behind = "const lib = require('./a')\nlib.two()\n";
    for name in ["__dirname", "__filename", "exports", "module", "require"] {
        let to = |user| changing_to(&[("a.js", "exports.two = () => 1\n"), ("b.js", user)], "two", name);
        assert_eq!((to(top), to(behind)), (Some(DoubtKind::Taken), None), "{name}");
        // The call that loads the module would find the variable.
        assert_eq!(to(inside), (name == "require").then_some(DoubtKind::Captured), "{name}");
        for (file, expected) in [("a.ts", Some(DoubtKind::Taken)), ("a.js", Some(DoubtKind::Taken)), ("a.mjs", None)] {
            assert_eq!(changing_to(&[(file, "export const two = 1\n")], "two", name), expected, "{file} {name}");
        }
    }
}

/// Whoever takes a name from a module that passes the export on would find another thing of the new name there.
#[test]
fn a_new_name_for_a_property_is_free_in_modules_that_pass_it_on() {
    let (lib, user) = ("exports.two = () => 1\n", "import { two } from './b'\ntwo()\n");
    for (passes, name, is_free) in [
        ("export * from './a'\nexport const one = 2\n", "one", false),
        ("export * from './a'\nexport * from './d'\n", "one", false),
        ("export { two } from './a'\nexport const one = 2\n", "one", false),
        ("import { two } from './a'\nexport { two }\nexport const one = 2\n", "one", false),
        ("export * from './a'\nexport const one = 2\n", "free", true),
        ("export { two as it } from './a'\nexport const one = 2\n", "one", true),
        // The public name stays here, and only what it stands for changes.
        ("export { two as two } from './a'\nexport const one = 2\n", "one", true),
        ("exports.two = require('./a').two\nexports.one = 2\n", "one", true),
        ("const { two } = require('./a')\nmodule.exports = { two, one: 2 }\n", "one", true),
        ("module.exports = { two: require('./a').two, one: 2 }\n", "one", true),
    ] {
        let files = [("a.js", lib), ("b.js", passes), ("c.js", user), ("d.js", "exports.one = 3\n")];
        assert_eq!(changing_to(&files, "two", name).is_none(), is_free, "{passes}{name}");
    }
    // A second assignment of the name would replace what the first one passes on.
    let both = "exports.two = 2\nexports.one = require('./a').one\n";
    assert!(changing_to(&[("b.js", both), ("a.js", "exports.one = 1\n")], "two", "one").is_some());
}

/// An enum reads its members by their bare names, and so does each of its parts, like those of a namespace.
#[test]
fn a_new_name_is_free_where_a_body_reads_its_members() {
    for body in [
        "enum Kit { one = 1, sum = one + two }",
        "enum Kit { one = 1 }\nenum Kit { sum = one + two }",
        "enum Kit { one = 1 }\nenum Kit { sum = two }",
        "namespace Kit { export const one = 1 }\nnamespace Kit { export const sum = two }",
    ] {
        let source = format!("const two = 2\n{body}\n");
        for (old, new, expected) in [
            ("one", "two", Some(DoubtKind::Captured)),
            ("two", "one", Some(DoubtKind::Captured)),
            ("one", "free", None),
        ] {
            assert_eq!(changing_to(&[("a.ts", &source)], old, new), expected, "{source}{old} {new}");
        }
    }
    let outside = "const two = 2\nenum Kit { one = 1, sum = one }\nexport const all = Kit.one + two\n";
    for (old, new) in [("one", "two"), ("two", "one")] {
        assert_eq!(changing_to(&[("a.ts", outside)], old, new), None, "{old} {new}");
    }
}

/// A type and a value of one name compile side by side, and nobody could rename one of them alone any more.
#[test]
fn a_new_name_is_free_whatever_the_other_one_means() {
    for (source, name) in [
        ("export const two = 2\ntype One = 1", "One"),
        ("export function run<One>(two: One) { return two }", "One"),
        ("export class Box<One> { two = 1 }", "One"),
    ] {
        assert!(changing_to(&[("a.ts", source)], "two", name).is_some(), "{source}");
        assert_eq!(changing_to(&[("a.ts", source)], "two", "free"), None, "{source}");
    }
    let nested = "export const two = 2\nexport function run(one: number) { return one }";
    assert_eq!(changing_to(&[("a.ts", nested)], "two", "one"), None);
}

/// `import own from` gives the value a name that only its file knows, and `export { own }` passes that one on.
#[test]
fn a_name_that_an_import_gives_a_default_export_stays() {
    let a = "export default function own() {}\n";
    let (b, c) = ("import own from './a'\nexport { own }\n", "import { own } from './b'\nown()\n");
    let now = Fixture::new(&[("a.ts", a), ("b.ts", b), ("c.ts", c)]).now();
    assert_eq!(uses_of(&now, "a.ts", a, "function |own", Purpose::Rename), [""; 0]);
    let read = ["b.ts:1:8 own", "b.ts:2:10 own", "c.ts:1:10 own", "c.ts:2:1 own"];
    assert_eq!(uses_of(&now, "a.ts", a, "function |own", Purpose::Read), read);
}

#[test]
fn a_signature_cannot_become_the_one_of_a_constructor() {
    let of = |source: &str, name| changing_to(&[("a.ts", source)], "two", name);
    assert_eq!(of("export interface Kit { two(): void }", "new"), Some(DoubtKind::Captured));
    assert_eq!(of("export interface Kit { two(): void }", "free"), None);
    assert_eq!(of("export class Kit { two() {} }", "new"), None);
}

/// A field hides what an embedded type promotes, and a clause of a type switch declares the variable once more.
#[test]
fn a_new_name_in_go_hides_nothing() {
    let go = |source: &str, symbol: &str, name: &str| changing_to(&[("a.go", source)], symbol, name);
    let boxed =
        "package a\ntype Record struct { ID int }\ntype Box struct { Record; Total string }\nvar Is = Box{}.ID\n";
    for (symbol, name, expected) in [
        ("Total", "ID", Some(DoubtKind::Captured)),
        ("Record", "ID", Some(DoubtKind::Captured)),
        ("Total", "Sum", None),
        ("Record", "Entry", None),
    ] {
        assert_eq!(go(boxed, symbol, name), expected, "{symbol} {name}");
    }
    let switch = "package a\nfunc run(value any) {\n\tswitch it := value.(type) {\n\tcase string:\n\t\tit, err := load(it)\n\t\t_, _ = it, err\n\t}\n}\nfunc load(text string) (string, error) { return text, nil }\n";
    assert!(go(switch, "it", "err").is_some());
    assert!(go(switch, "err", "it").is_some());
    assert_eq!(go(switch, "it", "each"), None);
    assert_eq!(go(switch, "err", "failure"), None);
}

/// A type has the members of what it embeds, and the nearest one of a name counts. So a new name can take over a selector
/// that never meant the member, or leave it without a meaning.
#[test]
fn a_new_name_in_go_leaves_the_selectors_of_its_spelling() {
    let types = "package a\ntype Order struct{ price int }\ntype Product struct{ amount int }\n";
    let methods = "package a\ntype Order struct{}\nfunc (Order) price() int { return 1 }\ntype Product struct{}\nfunc (Product) amount() int { return 2 }\n";
    let asked = "package a\ntype Order interface{ price() int }\ntype Product interface{ amount() int }\n";
    let far = "type Details struct{ Product }\ntype Cart struct{ Order; Details }\n";
    let near = "type Cart struct{ Order; Product }\n";
    let read = "func sum(c Cart) int { return c.amount }\n";
    let value = "func sum(c Cart) func() int { return c.amount }\n";
    let asks = "type Summer interface{ amount() int }\nvar all Summer = Cart{}\n";
    let whole = "type Whole struct{}\nfunc (Whole) amount() int { return 3 }\ntype Summer interface{ amount() int }\nvar all Summer = Cart{}\n";
    let inferred = "func first[T any](all ...T) T { return all[0] }\nfunc sum(c Cart) int { return first(c).amount }\n";
    let captured = Some(DoubtKind::Captured);
    for (base, rest, expected) in [
        (types, [far, read], captured),
        (types, [near, read], captured),
        (types, [far, inferred], captured),
        (types, ["type Details struct{ *Product }\ntype Cart struct{ *Order; *Details }\n", read], captured),
        (
            types,
            ["type Same = Order\ntype Details struct{ Product }\ntype Cart struct{ Same; Details }\n", read],
            captured,
        ),
        (types, ["type Cart struct{ Order; *Cart; Product }\n", read], captured),
        (methods, [far, value], captured),
        (methods, [near, value], captured),
        (methods, [far, "var sum = Cart.amount\n"], captured),
        (methods, [far, asks], captured),
        // The way to the member goes through another name of its type.
        (types, ["type Same = Order\ntype Cart struct{ Same; Rest }\ntype Rest struct{ Whole }\n", whole], captured),
        (types, ["type First = Order\ntype Same = First\ntype Cart struct{ *Same; Whole }\n", whole], captured),
        (types, ["type Made Order\ntype Cart struct{ Made; Whole }\n", whole], captured),
        (types, ["type Cart struct{ Order; Whole }\n", whole], captured),
        // Only its own file knows a type that a function declares.
        (
            "package a\nfunc run() any {\n\ttype Order struct{ price int }\n\ttype Same = Order\n\ttype Cart struct{ Same; Whole }\n\treturn Cart{}\n}\n",
            [whole.split_once("var").unwrap().0, ""],
            captured,
        ),
        // The type itself fits the interface after that, and a program can ask any value for it.
        (methods, ["type Cart struct{ Product }\n", asks], captured),
        (asked, ["type Cart interface{ Order; Product }\n", value], captured),
        // The selector names the way to its member, or one that is nearer still.
        (
            types,
            [far, "func sum(c Cart) int { return c.Details.amount + c.Product.amount + Product{amount: 1}.amount }\n"],
            None,
        ),
        (types, ["type Cart struct{ Order; Product; amount int }\n", read], None),
        (types, ["type Details struct{ Order }\ntype Cart struct{ Details; Product }\n", read], None),
        (types, [near, ""], None),
        // Nothing embeds the type of the field, or nothing asks for the method. Code that nobody has finished can go in a circle.
        (types, ["type Same = Order\ntype Order = Same\n", whole.split_once("var").unwrap().0], None),
        (types, ["type Same = Order\ntype Cart struct{ Whole }\n", whole], None),
        (methods, ["type Cart struct{ Order }\n", "type Summer interface{ total() int }\n"], None),
    ] {
        let source = format!("{base}{}{}", rest[0], rest[1]);
        assert_eq!(changing_to(&[("a.go", &source)], "price", "amount"), expected, "{source}");
        assert_eq!(changing_to(&[("a.go", &source)], "price", "cost"), None, "{source}");
    }
    // A lower-case name of another package is another name.
    let source = format!("{methods}type Cart struct{{ Order }}\n");
    for (path, clause, expected) in [("kit/b.go", "a", captured), ("far/b.go", "far", None)] {
        let asks = format!("package {clause}\ntype Summer interface{{ amount() int }}\n");
        let files = [("kit/a.go", &*source), (path, &asks), ("go.mod", "module example.com/shop\n")];
        assert_eq!(changing_to(&files, "price", "amount"), expected, "{path}");
    }
    // In TypeScript a class says what it implements.
    let source = "export class Order { price() { return 1 } }\nexport interface Summer { amount(): number }\n";
    assert_eq!(changing_to(&[("a.ts", source)], "price", "amount"), None);
}

#[test]
fn a_rename_checks_the_names_in_force_at_each_go_use() {
    let go = |source: &str, symbol: &str, name: &str| changing_to(&[("a.go", source)], symbol, name);
    let range = "package a\nfunc visit(items []int) { for _, item := range items { _ = item } }\n";
    for (old, new) in [("items", "item"), ("item", "items")] {
        assert_eq!(go(range, old, new), None);
        assert_eq!(go(&range.replace("_ = item", "_, _ = item, items"), old, new), Some(DoubtKind::Captured));
    }
    let switch = "package a\nfunc pick(value, text any) any { switch it := value.(type) {\ncase string: return it\ncase int: return text\n}; return nil }\n";
    for (old, new) in [("it", "text"), ("text", "it")] {
        assert_eq!(go(switch, old, new), Some(DoubtKind::Captured));
    }
    assert_eq!(go(switch, "value", "it"), None);
    let unused = switch.replace("case int: return text", "case int: err := 1; return err");
    assert_eq!(go(&unused, "err", "it"), Some(DoubtKind::Captured));
}

#[test]
fn a_new_package_name_does_not_collide_with_a_disjoint_build() {
    let name = ("small.go", "//go:build small\n\npackage a\nfunc Small() {}\nvar _ = Small\n");
    let other = "//go:build !small\n\npackage a\nvar Size = 4\nvar _ = Size\n";
    let files = |other| [name, ("default.go", other)];
    assert_eq!(changing_to(&files(other), "Small", "Size"), None);
    let overlaps = other.replace("!small", "small || extra");
    assert_eq!(changing_to(&files(&overlaps), "Small", "Size"), Some(DoubtKind::Taken));
}
