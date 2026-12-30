//! TypeScript forms where one spelling is more than one thing.

use super::support::{ask, everything, file_id, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::facts::DeclKind;

/// The first pass supplies the graph, lists and edits. Written types keep their answers there; a suggestion
/// must never fill a hole, even when the library method or a predicate looks familiar.
#[test]
fn library_suggestions_change_no_proven_use() {
    let head = "class Row { visit() {} isSub(): this is Sub { return this instanceof Sub } }
class Sub extends Row { visit() {} }
class Other { visit() {} }
declare function check(r: Row): r is Sub;
declare function must(r: Row): asserts r is Sub;
declare function insist(ok: boolean): asserts ok;
declare const rows: Row[], byId: Map<number, Row>, seen: Set<Row>, q: boolean;\n";
    let open = "Unresolved(UnknownReceiver)";
    let row = "app.ts:1:13 visit";
    for (code, expected) in [
        ("function show(t: Record<string, any>) { t.|visit() }", open),
        ("rows.forEach(r => { if (r instanceof Sub) r.|visit() })", open),
        ("function f(x: unknown) { if (x instanceof Row) { const read = () => x.|visit(); x = new Other(); read() } }", open),
        ("declare const m: Set<string> | undefined; (m ?? new Set<string>()).|add('x')", "External"),
        ("const a = Array.prototype; (a as any).at = () => new Other(); rows.at(0)!.|visit()", open),
        ("class Shape { static [Symbol.hasInstance](x: unknown): x is Other { return true } visit() {} } function f(x: unknown) { if (x instanceof Shape) x.|visit() }", open),
        ("interface Map<K,V> { get(k: number): Other } byId.get(1)!.|visit()", "app.ts:3:15 visit"),
        ("const wider: (Row | Other)[] = rows; wider.push(new Other()); rows.map(r => r.|visit())", open),
        ("rows.sort((a, b) => { a.|visit(); return 0 })", open),
        ("interface ObjectConstructor { values(v: Row[]): Other[] } Object.values(rows)[0].|visit()", open),
        ("function f(r: Row) { if (seen.has(r)) r.|visit() }", row),
        ("rows.map(r => { if (r instanceof Sub && q) r.|visit() })", open),
        ("function show(t: Record<string, number>) { return t.|price } class Box { price = 1 } show({...new Box()})", "External"),
        ("Object.assign(rows, { map() {} }); rows.map(r => r.|visit())", open),
        ("function f(r: Row) { if (!seen.has(r)) { seen.add(r); r.|visit() } }", row),
        ("interface Item { visit(): void } function f(r: Item) { if (q && r) r.|visit() }", "app.ts:8:18 visit"),
        ("function f(r: Row) { r.|visit(); if (!check(r)) return }", row),
        ("async function f(r: Response | Promise<Response>) { (await r).|status }", "External"),
        ("function f(all: Row[] | Set<Row>) { for (const r of all) r.|visit() }", row),
        ("const [first] = seen; first.|visit()", row),
        ("declare function a(f:(r: Row)=>void):void; declare function b(f:(r: Other)=>void):void; (q ? a : b)(x => x.|visit())", open),
        ("rows.forEach(r => { if (r.isSub()) r.|visit() })", open),
        ("const r = byId.get(1)!; const no = !check(r); if (!no) r.|visit()", open),
        ("byId.size.|toFixed()", "External"),
        ("let level = [byId.get(1)!]; while (level.|length) level = rows", "External"),
        ("function f(x: Row) { if (x instanceof Sub) [x].forEach(y => y.|visit()) }", open),
        ("async function f(jobs: Map<string, Promise<Row>>) { for await (const job of jobs.values()) job.|visit() }", open),
        ("rows.forEach(r => { insist(check(r)); r.|visit() })", open),
        ("rows.forEach(r => { must(r); r.|visit() })", open),
        ("declare const force: (r: Row) => asserts r is Sub; rows.forEach(r => { force(r); r.|visit() })", open),
        ("function pick(r: Row): r is Sub; function pick(r: Row) { return r instanceof Sub } rows.filter(pick)[0].|visit()", open),
        ("class Added { values = [] } for (const r of byId.values()) r.|visit()", open),
        ("if (q) { for (const r of rows) r.|visit() }", row),
    ] {
        let (before, after) = code.rsplit_once('|').unwrap();
        let source = format!("{head}{before}{after}");
        let now = Fixture::new(&[("app.ts", &source)]).now();
        let quote = &code[before.len() - 1..];
        assert_eq!(ask(&now, "app.ts", &source, quote), [expected], "{code}");
    }
}

/// A write to one field does not replace an unrelated method in every other file.
#[test]
fn a_field_named_like_a_method_does_not_open_other_lists() {
    let tree = "export class Tree { includes(x) { return !!x; } }";
    let user = "const day = new Date().toISOString().slice(0, 10).includes('-');";
    let store = "export class Store { save() { return 1; } } new Store().save(); export const a = process.env.save;";
    let mut project = Fixture::new(&[("tree.js", tree), ("use.js", user), ("app.js", store)]);
    project.edit("state.ts", Some("export function set(c: {env: string}) { c.env = '' }"));
    let now = project.edit("box.js", Some("export class Box { constructor(v) { this.slice = v; } }"));
    assert_eq!(ask(&now, "use.js", user, ".|includes"), ["External"]);
    assert_eq!(uses_of(&now, "tree.js", tree, "|includes", Purpose::Rename), [""; 0]);
    assert_eq!(ask(&now, "app.js", store, "env.|save"), ["External"]);
    assert_eq!(uses_of(&now, "app.js", store, "|save() {", Purpose::Rename), ["app.js:1:57 save"]);
}

#[test]
fn a_type_and_a_value_of_one_name_have_their_own_uses() {
    let shapes = "export interface Shape { area(): number }\nexport const Shape = { unit: 1 }\nexport type Size = number\nexport namespace Size { export type Unit = string }\nexport class Box { static make(): void {} }\nexport namespace Box { export const empty = 1 }\n";
    let user = "import { Box, Shape, Size } from './shapes'\nlet shape: Shape\nshape.area()\nShape.unit\nlet unit: Size.Unit\nlet size: Size\nBox.make()\nBox.empty\n";
    let now = Fixture::new(&[("shapes.ts", shapes), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "user.ts", user, quote);
    assert_eq!(at("|Shape, "), ["shapes.ts:2:14 Shape + shapes.ts:1:18 Shape"]);
    assert_eq!(at("shape: |Shape"), ["shapes.ts:1:18 Shape"]);
    assert_eq!(at("|Shape.unit"), ["shapes.ts:2:14 Shape"]);
    assert_eq!(at("|Size.Unit"), ["shapes.ts:4:18 Size"]);
    assert_eq!(at("Size.|Unit"), ["shapes.ts:4:37 Unit"]);
    assert_eq!(at("size: |Size"), ["shapes.ts:3:13 Size"]);
    assert_eq!(at("Box.|make"), ["shapes.ts:5:27 make"]);
    assert_eq!(at("Box.|empty"), ["shapes.ts:6:37 empty"]);
    let uses = |quote: &str, purpose| uses_of(&now, "shapes.ts", shapes, quote, purpose);
    assert_eq!(uses("interface |Shape", Purpose::Read), ["user.ts:1:15 Shape", "user.ts:2:12 Shape"]);
    assert_eq!(uses("const |Shape", Purpose::Read), ["user.ts:1:15 Shape", "user.ts:4:1 Shape"]);
    // A class and the namespace that adds to it are one thing.
    assert_eq!(uses("class |Box", Purpose::Rename), uses("namespace |Box", Purpose::Rename));
    assert_eq!(uses("class |Box", Purpose::Rename), ["user.ts:1:10 Box", "user.ts:7:1 Box", "user.ts:8:1 Box"]);
}

#[test]
fn a_type_parameter_is_unknown_to_the_value_of_its_name() {
    let source = "const Item = 1\nfunction read<Item>(value: Item): Item { return value }\nread(Item)\nenum Kind { Item }\nlet kind: Kind.Item = Kind.Item\n";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    assert_eq!(at("value: |Item"), ["main.ts:2:15 Item"]);
    assert_eq!(at("read(|Item"), ["main.ts:1:7 Item"]);
    assert_eq!(at("kind: Kind.|Item"), ["main.ts:4:13 Item"]);
    assert_eq!(at("= Kind.|Item"), ["main.ts:4:13 Item"]);
    let uses = uses_of(&now, "main.ts", source, "const |Item", Purpose::Rename);
    assert_eq!(uses, ["main.ts:3:6 Item"]);
}

#[test]
fn re_exports_are_followed_by_file_and_name() {
    // The way leads through `a` twice, under another name each time.
    let user = "import { Y } from './a'\nimport { run } from './index'\nimport { f } from './0'\nY()\nrun()\nf()\n";
    let mut files = vec![
        (
            "a.ts".to_string(),
            "export { X as Y } from './b'\nexport function Z() {}\nexport { A as run } from './both'\n".into(),
        ),
        ("b.ts".to_string(), "export { Z as X } from './a'\nexport { B as run } from './both'\n".into()),
        ("both.ts".to_string(), "export function A() {}\nexport function B() {}\n".to_string()),
        ("index.ts".to_string(), "export * from './a'\nexport * from './b'\n".into()),
        ("user.ts".to_string(), user.into()),
        ("80.ts".to_string(), "export function f() {}\n".into()),
    ];
    files.extend((0..80).map(|index| (format!("{index}.ts"), format!("export * from './{}'\n", index + 1))));
    let files: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "user.ts", user, "|Y()"), ["a.ts:2:17 Z"]);
    // Two different functions arrive under one name, and a chain can be of any length.
    assert_eq!(ask(&now, "user.ts", user, "|run()"), ["Ambiguous(SeveralMembers)"]);
    assert_eq!(ask(&now, "user.ts", user, "|f()"), ["80.ts:1:17 f"]);
}

#[test]
fn a_type_is_read_with_the_names_of_the_place_where_it_is_written() {
    let shapes = "declare namespace Files {\n  interface Handle { size: number }\n  export function open(): Promise<Handle>\n}\ninterface Handle { size: string }\n";
    let user = "export async function read() {\n  const file = await Files.open()\n  return file.size\n}\n";
    let now =
        Fixture::new(&[("shapes.d.ts", shapes), ("user.ts", user), ("util.go", "package util\n\nfunc x() {}\n")]).now();
    assert_eq!(ask(&now, "user.ts", user, "file.|size"), ["shapes.d.ts:2:22 size"]);
    // A file of another family has no exports.
    let odd = "import { x } from './util.go'\nx()\n";
    let now = Fixture::new(&[("odd.ts", odd), ("util.go", "package util\n\nfunc x() {}\n")]).now();
    assert_eq!(ask(&now, "odd.ts", odd, "|x()"), ["Unresolved(Unsupported)"]);
}

/// Inside its declaration a type parameter has the members of its constraint. Outside, an argument or a default stands
/// in its place, and a nearer member of the same name can come with it.
/// The compiler reads a type in a comment as a written one. Nobody here does, so the value behind it proves nothing.
#[test]
fn a_type_in_a_comment_is_not_the_one_of_the_value() {
    let types = "export interface Row { size: number }\n";
    let typed = "/** @type {import('./types').Row} */";
    let row = "{ size: 1 }";
    let seen = |user: &str| {
        let now = Fixture::new(&[("types.ts", types), ("user.js", user)]).now();
        let doubts = uses_of(&now, "types.ts", types, "|size", Purpose::Read);
        (ask(&now, "user.js", user, ".|size").join(", "), doubts.iter().filter(|line| line.contains("user.js")).count())
    };
    for (user, tokens) in [
        (format!("{typed}\nconst row = {row}\nuse(row.size)\n"), 2),
        (format!("{typed}\nexport const row = {row}\nuse(row.size)\n"), 2),
        (format!("{typed} let row\nrow = {row}\nuse(row.size)\n"), 2),
        (format!("const row = {typed} ({row})\nuse(row.size)\n"), 2),
        (format!("class Kit {{ {typed} row = {row}; go() {{ return this.row.size }} }}\n"), 2),
        (format!("class Kit {{ constructor() {{ {typed} this.row = {row} }} go() {{ return this.row.size }} }}\n"), 2),
        (format!("const kit = {{ {typed} row: {row} }}\nuse(kit.row.size)\n"), 2),
        (format!("const row = /** @satisfies {{Row}} */ ({row})\nuse(row.size)\n"), 2),
        (format!("{typed}\nmodule.exports = {row}\nuse(module.exports.size)\n"), 2),
    ] {
        let (read, listed) = seen(&user);
        assert!(read.starts_with("Unresolved"), "{user} {read}");
        assert!(listed > 0, "{user} {tokens}");
    }
    let own = format!("/** A row. */\nconst row = {row}\nuse(row.size)\n");
    assert_eq!(seen(&own), ("user.js:2:15 size".to_string(), 0));
    let fixed = format!("const row = /** @type {{const}} */ ({row})\nuse(row.size)\n");
    assert_eq!(seen(&fixed).0, "user.js:1:37 size");
    // TypeScript does not read them.
    let now = Fixture::new(&[("user.ts", &format!("{typed}\nconst row = {row}\nuse(row.size)\n"))]).now();
    let user = format!("{typed}\nconst row = {row}\nuse(row.size)\n");
    assert_eq!(ask(&now, "user.ts", &user, ".|size"), ["user.ts:2:15 size"]);
}

#[test]
fn a_type_parameter_is_its_constraint_only_where_it_is_declared() {
    let source = "interface Base { size: number }
interface Near extends Base { size: number }
interface Box<T extends Base = Near> { value: T }
class Keep<T extends Base> {
  constructor(readonly one: T) {}
  show() { return this.one.size }
}
function inside<T extends Base>(each: T) { return each.size }
function outside(box: Box, keep: Keep<Near>) { return [box.value.size, keep.one.size] }
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    for quote in ["this.one.|size", "each.|size"] {
        assert_eq!(at(quote), ["main.ts:1:18 size"], "{quote}");
    }
    for quote in ["box.value.|size", "keep.one.|size"] {
        assert_eq!(at(quote), ["Unresolved(UnknownReceiver)"], "{quote}");
    }
    let uses = uses_of(&now, "main.ts", source, "Near extends Base { |size", Purpose::Read);
    assert_eq!(uses, ["OpenUse(UnknownReceiver) main.ts:9:66 size", "OpenUse(UnknownReceiver) main.ts:9:81 size"]);
}

/// A member of the type `this` has the type of its receiver, not that of the class which declares the member.
#[test]
fn this_in_a_type_is_the_receiver() {
    let source = "class Base { kind = 1; next: this | null = null
  copy(): this { return this }
  later(): Promise<this> { return Promise.resolve(this) }
  own() { return this.copy().kind }
}
class Near extends Base { kind = 2 }
async function use(near: Near) {
  return [near.copy().kind, near.copy().copy().kind, near.next!.kind, (await near.later()).kind]
}
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    for quote in ["[near.copy().|kind", "copy().copy().|kind", "near.next!.|kind"] {
        assert_eq!(at(quote), ["main.ts:6:27 kind"], "{quote}");
    }
    assert_eq!(at("this.copy().|kind"), ["main.ts:1:14 kind"]);
    assert_eq!(at("near.later()).|kind"), ["Unresolved(UnknownReceiver)"]);
}

/// What one part of a namespace exports comes before a name around the namespace. What it keeps for itself does not, unless
/// the namespace only describes code from elsewhere.
#[test]
fn a_part_of_a_namespace_shows_the_others_what_it_exports() {
    for (first, shown) in [
        ("namespace Kit { export const one = 1 }", "main.ts:2:30 one"),
        ("namespace Kit { const one = 1 }", "main.ts:1:7 one"),
        ("declare namespace Kit { const one: 1 }", "main.ts:2:31 one"),
        ("export namespace Kit { const one: 1 }", "main.ts:2:30 one"),
    ] {
        let source = format!("const one = 5\n{first}\nnamespace Kit {{ export const two = one }}\n");
        let now = Fixture::new(&[("main.ts", &source)]).now();
        assert_eq!(ask(&now, "main.ts", &source, "two = |one"), [shown], "{first}");
    }
    // Only `export` in front of the whole statement can stand in a file that describes code from elsewhere.
    for (front, shown) in [("", "main.ts:1:7 one"), ("export ", "main.ts:2:52 one"), ("declare ", "main.ts:2:53 one")] {
        let part = |body: &str| format!("namespace Kit {{ export namespace In {{ {body} }} }}\n");
        let source = format!("const one = 5\n{front}{}{}", part("const one = 1"), part("export const two = one"));
        let now = Fixture::new(&[("main.ts", &source)]).now();
        assert_eq!(ask(&now, "main.ts", &source, "two = |one"), [shown], "{source}");
    }
}

/// `namespace A.B {}` is short for `namespace A { export namespace B {} }`. Blanks for the missing words leave every name at
/// its place, so all answers have to be the same, also after edits.
#[test]
fn a_dotted_namespace_answers_like_one_that_is_written_out() {
    const INNER: &str = " { export namespace ";
    let line = |line: &str| {
        let ends = 2 * line.matches(INNER).count();
        format!("{}{:ends$}\n", &line[..line.len() - ends], "").replace(INNER, &format!(" .{:18}", ""))
    };
    let kit = "const size = 5, own = 6
/** Both. */
namespace Kit { export namespace Part { export const box = new Box(); const own = size } }
namespace Kit { export class Box { wide = size } const own = 1 }
namespace Kit { export namespace Part { export namespace Deep { export const all = [box, own, Part, size] } } }
use(Kit.Part.Deep.all, Kit.Part.box.wide)
";
    let files = [
        ("add.ts", "export {}\ndeclare module './shop' { namespace Shop { export namespace In { type Line = Cost } } }\n"),
        ("all.ts", "export {}\ndeclare global { namespace Kit { export namespace Part { type Far = Row } } }\n"),
        ("kit.ts", kit),
        ("lib.ts", "declare namespace Lib { export namespace Api { const row: Row; interface Row { id: 1 } } }\nLib.Api.row.id\n"),
        ("more.ts", "namespace Kit { export namespace Part { export type Row = { id: 1 }; export const far = box } }\n"),
        ("shop.ts", "export namespace Shop { export type Cost = 1 }\n"),
        ("use.ts", "import { Shop } from './shop'\nlet cost: Shop.In.Line, row: Kit.Part.Row\nrow.id\n"),
    ];
    let dotted = files.map(|(path, text)| (path, text.lines().map(line).collect::<String>()));
    let dotted: Vec<_> = dotted.iter().map(|(path, text)| (*path, text.as_str())).collect();
    let mut project = Fixture::new(&dotted);
    assert_eq!(everything(&project.now()), everything(&Fixture::new(&files).now()));
    for (path, text) in &dotted {
        for text in [None, Some(*text), Some("namespace Kit.Part { export const box = 1 }"), Some(*text)] {
            project.edit(path, text);
            assert_eq!(everything(&project.now()), everything(&project.fresh()), "{path} {text:?}");
        }
    }
    let (now, kit) = (project.now(), dotted[2].1);
    // The names of every part around it, and none that a part keeps for itself.
    for (quote, found) in
        [("new |Box", "kit.ts:4:30 Box"), ("box, |own", "kit.ts:1:17 own"), ("[|box", "kit.ts:3:54 box")]
    {
        assert_eq!(ask(&now, "kit.ts", kit, quote), [found], "{quote}");
    }
    let facts = now.facts(file_id(&now, "kit.ts")).unwrap();
    let documented = facts.decls.iter().filter(|(_, decl)| decl.doc.as_deref() == Some("Both."));
    assert_eq!(documented.map(|(_, decl)| facts.text(decl.name)).collect::<Vec<_>>(), ["Kit", "Part"]);
}

/// The parser library ends `namespace Name` with its line, although the body can stand on the next one.
#[test]
fn a_namespace_can_have_its_body_on_the_next_line() {
    for open in [" {", "\n{", " // The kit.\n{", "\n\n/* The kit. */\n{"] {
        let inner = format!("namespace In{open} export const deep = one }}\nexport const near = In.deep }}\n");
        let part = format!("namespace Kit.Part{open} export const two = one }}\n{{ const two = 3 }}\n");
        let source = format!("namespace Kit{open} export const one = 1\n{inner}{part}Kit.Part.two + Kit.near\n");
        let now = Fixture::new(&[("kit.ts", &source)]).now();
        // A name that no rule reads can declare something in the namespace that it stands in.
        let lost =
            format!("const far = 0\nnamespace Kit{open} import far = Lib.far }}\nnamespace Kit{open} use(far) }}\n");
        let of_lost = ask(&Fixture::new(&[("lost.ts", &lost)]).now(), "lost.ts", &lost, "use(|far");
        assert_eq!(of_lost, ["Unresolved(Unsupported)"], "{lost}");
        // The block behind the last body is one of its own.
        for (quote, count) in
            [("const |one", 2), ("const |deep", 1), ("const |near", 1), ("export const |two", 1), ("{ const |two", 0)]
        {
            let uses = uses_of(&now, "kit.ts", &source, quote, Purpose::Rename);
            assert_eq!(uses.len(), count, "{quote} has {uses:?} in {source}");
        }
    }
}

/// A namespace that only holds types leaves its name to a value around it. A block that is no body of a namespace is code.
#[test]
fn only_types_leave_a_namespace_without_a_value() {
    let (around, own) = ("kit.ts:1:7 Kit", "kit.ts:2:34 Kit");
    for (body, found) in [
        ("interface Row {}", around),
        ("export namespace In { type Row = 1 }", around),
        ("export declare namespace In { type Row = 1 }", around),
        ("export module In { type Row = 1 }", around),
        ("namespace In\n/* The body. */\n{ type Row = 1 }\nnamespace Other\n{ type Row = 1 }", around),
        ("namespace In\n{ {} }", own),
        ("namespace In\n{}\n{}", own),
        ("namespace In {}\n{}", own),
        ("export declare namespace In { const one: 1 }", own),
        ("{ interface Row {} }", own),
        ("{}", own),
    ] {
        let source = format!("const Kit = 1\nnamespace Out {{ export namespace Kit {{ {body} }}\nuse(Kit) }}\n");
        let now = Fixture::new(&[("kit.ts", &source)]).now();
        assert_eq!(ask(&now, "kit.ts", &source, "use(|Kit"), [found], "{source}");
    }
}

/// The grammar reads all but the last dots of a type like those of an expression. The names before them are namespaces, which
/// need no value.
#[test]
fn a_type_is_found_behind_any_number_of_namespaces() {
    for names in ["A", "A.B", "A.B.C", "A.B.C.D"] {
        let source =
            format!("const A = 1\nnamespace {names} {{ export type Row = 1 }}\nlet row: {names}.Row, own = A\n");
        let now = Fixture::new(&[("kit.ts", &source)]).now();
        for (at, name) in names.split('.').enumerate() {
            let place = format!("kit.ts:2:{} {name}", 11 + 2 * at);
            assert_eq!(ask(&now, "kit.ts", &source, &format!("row: {}|{name}", &names[..2 * at])), [place], "{source}");
        }
        let use_of_row = format!("kit.ts:3:{} Row", 11 + names.len());
        assert_eq!(uses_of(&now, "kit.ts", &source, "type |Row", Purpose::Rename), [use_of_row], "{source}");
        assert_eq!(ask(&now, "kit.ts", &source, "own = |A"), ["kit.ts:1:7 A"], "{source}");
    }
}

/// A bare name reaches what other parts of the same enum or namespace declare.
#[test]
fn a_bare_name_sees_every_part_of_its_enum_or_namespace() {
    let source = "enum Mode { Light, Heavy = Light }
enum Mode { Both = Heavy }
namespace Kit { export const size = 1 }
namespace Kit { export const twice = size * 2 }
const size = 3
use(size)
";
    let now = Fixture::new(&[("main.ts", source), ("other.ts", "export {}\n")]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    assert_eq!(at("Heavy = |Light"), ["main.ts:1:13 Light"]);
    assert_eq!(at("Both = |Heavy"), ["main.ts:1:20 Heavy"]);
    assert_eq!(at("twice = |size"), ["main.ts:3:30 size"]);
    assert_eq!(at("use(|size"), ["main.ts:5:7 size"]);
    // A namespace shares its name with a class or an enum, but sees no member of either, and an enum only sees its own.
    let merged = "const size = 1
class Box { static size = 2 }
namespace Box { export const twice = size * 2 }
class Far extends Box {}
namespace Far { export const half = size / 2 }
enum Kit { one = size }
namespace Kit { export const size = 3; export const two = one }
const one = 4
";
    let now = Fixture::new(&[("main.ts", merged), ("other.ts", "export {}\n")]).now();
    for quote in ["twice = |size", "half = |size", "one = |size"] {
        assert_eq!(ask(&now, "main.ts", merged, quote), ["main.ts:1:7 size"], "{quote}");
    }
    assert_eq!(ask(&now, "main.ts", merged, "two = |one"), ["main.ts:8:7 one"]);
}

/// Only a type of the platform proves that a member is declared outside.
#[test]
fn a_base_class_can_be_a_value() {
    let source = "export const Mixin = (Base: new () => { run(): number }, Other: any) =>
  class extends Base { go() { return super.run() + this.run() } }
class Open extends make(1) { go() { return super.run() + this.run() } }
function make(it) { return it }
class List extends Array<string> { all() { return this.join() } }
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    assert_eq!(at("super.|run"), ["main.ts:1:41 run"]);
    assert_eq!(at("this.|run"), ["main.ts:1:41 run"]);
    assert_eq!(at("make(1) { go() { return super.|run"), ["Unresolved(UnknownReceiver)"]);
    assert_eq!(at("this.|join"), ["External"]);
}

/// `in` and `out` before a type parameter are words of the language.
#[test]
fn a_variance_word_is_no_name() {
    let sink = "export interface Sink<in Value = never, out Kept extends string = 'x'> { put(value: Value): Kept }\n";
    let now = Fixture::new(&[("sink.ts", sink)]).now();
    assert_eq!(ask(&now, "sink.ts", sink, "<|in"), [""; 0]);
    assert_eq!(ask(&now, "sink.ts", sink, "put(value: |Value"), ["sink.ts:1:26 Value"]);
}

/// `import run = require()` takes the one value that `export =` hands out, whatever both sides call it.
#[test]
fn a_module_that_exports_one_value_is_followed_from_both_ends() {
    let lib = "function run() {}\nexport = run\n";
    let user = "import go = require('./lib')\ngo()\n";
    let mut files = vec![("lib.ts", lib), ("user.ts", user)];
    let uses = |files: &[(&str, &str)], purpose| uses_of(&Fixture::new(files).now(), "lib.ts", lib, "|run", purpose);
    assert_eq!(ask(&Fixture::new(&files).now(), "user.ts", user, "|go()"), ["lib.ts:1:10 run"]);
    assert_eq!(uses(&files, Purpose::Read), ["lib.ts:2:10 run", "user.ts:1:8 go", "user.ts:2:1 go"]);
    assert_eq!(uses(&files, Purpose::Rename), ["lib.ts:2:10 run"]);
    files[1].1 = "import go from './lib'\ngo()\n";
    assert_eq!(uses(&files, Purpose::Read), ["lib.ts:2:10 run", "user.ts:1:8 go", "user.ts:2:1 go"]);
    // What this form takes depends on the options of the compiler.
    files[1].1 = "import * as go from './lib'\ngo()\n";
    assert_eq!(uses(&files, Purpose::Read), ["lib.ts:2:10 run", "UnresolvedImport user.ts"]);
}

/// Behind a star that leads nowhere could be the same name, and then the module exports neither.
#[test]
fn a_star_that_leads_nowhere_keeps_lists_open() {
    let (a, user) = ("export function run() {}\nfunction own() {}\n", "import { run } from './top'\nrun()\n");
    let uses = |index: &str, quote: &str| {
        let files = [("a.ts", a), ("index.ts", index), ("top.ts", "export * from './index'\n"), ("user.ts", user)];
        let now = Fixture::new(&files).now();
        assert_eq!(ask(&now, "user.ts", user, "|run()"), ["a.ts:1:17 run"], "{index}");
        uses_of(&now, "a.ts", a, quote, Purpose::Read)
    };
    let known = ["user.ts:1:10 run", "user.ts:2:1 run"];
    assert_eq!(uses("export * from './a'\n", "|run"), known);
    assert_eq!(uses("export * from './a'\nexport * from 'outside'\n", "|run"), known);
    let open = [known[0], known[1], "UnresolvedImport index.ts"];
    assert_eq!(uses("export * from './a'\nexport * from './missing'\n", "|run"), open);
    assert_eq!(uses("export * from './a'\nexport * from './missing'\n", "|own"), [""; 0]);
}

/// `satisfies` checks a value and leaves it the type that it has. `as` gives it another one.
#[test]
fn a_checked_value_keeps_its_own_type() {
    let source = "interface Point { x: number }
const own = { x: 2 } satisfies Point
const other = { x: 2 } as Point
use(own.x, other.x)
";
    let kit = "export interface Point { x: number }\nexport const x = 1\n";
    let user = "import * as kit from './kit'\nconst own = { x: 2 } satisfies kit.Point\nconst other = { x: 2 } as kit.Point\nuse(own.x, other.x)\n";
    let now = Fixture::new(&[("main.ts", source), ("kit.ts", kit), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote);
    assert_eq!(at("own.|x"), ["main.ts:2:15 x"]);
    assert_eq!(at("other.|x"), ["main.ts:1:19 x"]);
    // The key names a property of both. The type can have several names, of which `kit` alone has another `x`.
    assert_eq!(at("own = { |x"), ["main.ts:1:19 x", "main.ts:2:15 x"]);
    let at = |quote: &str| ask(&now, "user.ts", user, quote);
    assert_eq!(at("own = { |x"), ["kit.ts:1:26 x", "user.ts:2:15 x"]);
    assert_eq!(at("other = { |x"), ["kit.ts:1:26 x", "user.ts:3:17 x"]);
    assert_eq!((at("own.|x"), at("other.|x")), (vec!["user.ts:2:15 x".into()], vec!["kit.ts:1:26 x".into()]));
    assert_eq!(at("satisfies kit.|Point"), ["kit.ts:1:18 Point"]);
}

/// Two scripts that declare one interface add to one type if they run in one program, and nothing says whether they do.
#[test]
fn parts_of_a_global_type_leave_their_lists_open() {
    let (one, two) = ("interface State { width: number; same: 1 }\nclass Job {}\nvar count = 1\n", "interface State { height: number; same: 1 }\ndeclare const state: State\nstate.width + state.height + state.same\nclass Job {}\nvar count = 2\n");
    let now = Fixture::new(&[("one.ts", one), ("two.ts", two)]).now();
    let uses = |quote: &str| uses_of(&now, "one.ts", one, quote, Purpose::Read);
    assert_eq!(uses("|State"), ["Linked two.ts:1:11 State"]);
    assert_eq!(uses("|width"), ["OpenUse(NoSuchMember) two.ts:3:7 width"]);
    assert_eq!(uses("|same"), ["Linked two.ts:1:35 same"]);
    // Two classes or variables of one name do not add up.
    assert_eq!((uses("|Job"), uses("|count")), (vec![], vec![]));
    let modules = [("one.ts", one), ("two.ts", &*format!("{two}export {{}}\n"))];
    assert_eq!(uses_of(&Fixture::new(&modules).now(), "one.ts", one, "|State", Purpose::Read), [""; 0]);
}

/// The compiler has one symbol for a type and a value of one name, and its rename changes both.
#[test]
fn a_type_and_a_value_of_one_name_are_renamed_together() {
    let kit = "export const Shape = { unit: 1 }\nexport type Shape = typeof Shape\nfunction inner() {\n  const local = 1\n  type local = typeof local\n}\n";
    let user = "import { Shape } from './kit'\nlet shape: Shape = Shape\n";
    let now = Fixture::new(&[("kit.ts", kit), ("user.ts", user)]).now();
    let uses = |quote: &str, purpose| uses_of(&now, "kit.ts", kit, quote, purpose);
    let (inside, clause) = ("kit.ts:2:28 Shape", "user.ts:1:10 Shape");
    let (as_type, as_value) = ("user.ts:2:12 Shape", "user.ts:2:20 Shape");
    assert_eq!(uses("const |Shape", Purpose::Read), [inside, clause, as_value]);
    assert_eq!(uses("type |Shape", Purpose::Read), [clause, as_type]);
    for quote in ["const |Shape", "type |Shape"] {
        assert_eq!(uses(quote, Purpose::Rename), [inside, clause, as_type, as_value]);
    }
    assert_eq!(uses("type |local", Purpose::Read), [""; 0]);
    assert_eq!(uses("type |local", Purpose::Rename), ["kit.ts:5:23 local"]);
}

/// Nobody checks the values of a JavaScript name, so it has the type of its value only if it gets no other one besides
/// `null`. A member has none.
#[test]
fn a_name_without_a_type_holds_whatever_code_gives_it() {
    let kinds = "export class First { run() {} }\nexport class Second { run() {} }\n";
    let at = |path: &str, body: &str| {
        let source = format!("import {{ First, Second }} from './kinds'\n{body}\n");
        let now = Fixture::new(&[("kinds.js", kinds), (path, &source)]).now();
        ask(&now, path, &source, ".|run()").join(", ")
    };
    let (first, unknown) = ("kinds.js:1:22 run", "Unresolved(UnknownReceiver)");
    let single = [
        "const w = new First()\nw.run()",
        "let w = new First()\nfunction go() { w.run() }",
        "let w\nw = new First()\nw.run()",
        "let w\nfunction set() { w = new First() }\nw.run()",
        "let w\n;[w] = [new First()]\nw.run()",
        "let w = null\nw ??= new First()\nw.run()",
        "let w\nw = new First()\nw.run()\nw = null\nw = undefined",
    ];
    for body in single {
        assert_eq!(at("main.js", body), first, "{body}");
    }
    let open = [
        "let w = new First()\nw = new First()\nw.run()",
        "let w\nw = new First()\nif (flag) w = new Second()\nw.run()",
        "var w\nw = new First()\nvar w = new Second()\nw.run()",
        "let w = 1\nw = new First()\nw.run()",
        "let w\nw = 1\nw = new First()\nw.run()",
        "function go(w) { w ||= new First()\n w.run() }",
        "function go(w = null) { w = new First()\n w.run() }",
        "for (let w of all) { w = new First()\n w.run() }",
        "try { go() } catch (w) { w = new First()\n w.run() }",
        "let all\nall = [new First()]\nall.push(new Second())\nall[1].run()",
        "class S { w\n constructor() { this.w = new First() }\n go() { this.w.run() } }",
        "class S { w = new First()\n go() { this.w.run() } }\nclass T { w = 1\n set(v) { this.w = v } }",
        "const kit = { w: new First() }, other = {}\nother.w = new Second()\nkit.w.run()",
        "class S { w = new First() }\nconst s = new S()\ns.w = new First()\ns.w.run()",
        "let w = new First()\nif (flag) w = new Second()\nw.run()",
        "var w = new First()\nif (flag) { var w = new Second() }\nw.run()",
        "let w = new First()\nconst set = () => { [w] = [new Second()] }\nw.run()",
        "let w = new First()\nw &&= new Second()\nw.run()",
        "let w = new First()\nfor (w of all) {}\nw.run()",
        "let w = new First()\nfor (;;) w = w.next()\nw.run()",
        "function go(w = new First()) { w.run() }",
        "let Kind = First\nKind = Second\nnew Kind().run()",
        "class Own { run() {} }\nOwn = Second\nnew Own().run()",
        "class S { w = new First()\n set(v) { this.w = v }\n go() { this.w.run() } }",
        "class S { #w = new First()\n set(v) { this.#w = v }\n go() { this.#w.run() } }",
        "class S { static w = new First()\n static go() { S.w.run() } }\nS.w = new Second()",
        "class S { w = new First()\n constructor(o) { Object.assign(this, o) }\n go() { this.w.run() } }",
        "class S { w = new First()\n set(k, v) { this[k] = v }\n go() { this.w.run() } }",
        "const kit = { w: new First() }\nkit['w'] = new Second()\nkit.w.run()",
        "const all = []\nall.push(new First())\nall[0].run()",
        "const all = [new First()]\nall.push(new Second())\nall[1].run()",
        "const all = new Map()\nall.get(1).run()",
        "const later = new Promise(start)\n;(await later).run()",
        "const app = require('outside')()\napp.get('store').run()",
        "process.w = new First()\nprocess.w.run()",
        "Object.assign(process, { w: new First() })\nprocess.w.run()",
        "function add(page) { page.w = new First() }\nprocess.w.run()",
    ];
    for body in open {
        assert_eq!(at("main.js", body), unknown, "{body}");
    }
    // What a string gives back is none of the project, and neither is a name of an outside object.
    let outside = [
        "'a,b'.split(',').run()",
        "const all = []\nall.run()",
        "process.run()",
        "new Map().run()",
        "process.w = 1\nprocess.w.run()",
        "class S { set(v) { this.w = v } }\nprocess.w.run()",
        "const all = Object.assign({}, { w: new First() })\nprocess.w.run()",
    ];
    for body in outside {
        assert_eq!(at("main.js", body), "External", "{body}");
    }
    // The compiler of TypeScript lets a name take nothing that lacks the members of its first value.
    let checked = [
        "let w = new First()\nif (flag) w = new Second()\nw.run()",
        "let w = new First()\nconst set = () => { [w] = [new Second()] }\nw.run()",
        "function go(w = new First()) { w.run() }",
        "let w\nw = new First()\nw.run()",
        "let w = null\nw = new First()\nw.run()",
        "let w\nif (flag) w = new First()\nelse w = new First()\nw.run()",
    ];
    for body in checked {
        assert_eq!(at("main.ts", body), first, "{body}");
    }
    assert_eq!(at("main.ts", "let w\nif (flag) w = new First()\nelse w = new Second()\nw.run()"), unknown);
    assert_eq!(at("main.ts", "const all = []\nall.push(new First())\nall[0].run()"), unknown);
}

/// Nobody here reads a package. It is foreign itself, and so is a class of it, but whatever else it has can be a value that
/// the project handed to it. The platform says what its own names have.
#[test]
fn what_a_package_has_can_be_a_value_of_the_project() {
    let unknown = "Unresolved(UnknownReceiver)";
    let at = |path: &str, body: &str| {
        let lead = "import lib, { box, Box, Row } from 'outside'\nimport * as all from 'outside'\n";
        let source = format!("{lead}{body}\n");
        ask(&Fixture::new(&[(path, &source)]).now(), path, &source, ".|run").join(", ")
    };
    let foreign = [
        "lib.run()",
        "all.run()",
        "(await import('outside')).run()",
        "import { default as kit } from 'outside'\nkit.run()",
        "new Box().run()",
        "const it = new all.Box(1)\nit.run()",
        "class Own extends Box { go() { this.run() } }",
        "class Own extends lib.Box { go() { super.run() } }",
        "process.env.run()",
        "import fs from 'node:fs'\nfs.constants.run()",
        "import { constants } from 'fs'\nconstants.run()",
        "(await import('node:fs')).constants.run()",
        "import data from 'outside/data.json'\ndata.deep.run()",
        "class Own extends Error { go() { this.message.run() } }",
        "new Map().run()",
        "new Map(own).run()",
        "new Set([own]).run()",
        "new Array(own).run()",
        "new Promise(own).run()",
        "new URL(own).run()",
        "const it = flag ? new Map([own]) : new Map(own)\nit.run()",
        "new Map(own).size.run()",
        "new URL(own).searchParams.run()",
        "new Date(own).toISOString().run()",
        "new Error(own).run()",
        "new Error(own).stack.run()",
        "new TypeError(own).message.run()",
        "import { URL } from 'node:url'\nnew URL(own).search.run()",
    ];
    let handed = [
        "box.run()",
        "const it = box\nit.run()",
        "lib.box.run()",
        "all.box.it.run()",
        "const { box: { it } } = lib\nit.run()",
        "(await import('outside')).box.run()",
        "import { box } from 'npm:outside'\nbox.run()",
        "lib.make().run()",
        "(await lib.later).run()",
        "for (const each of lib.each) each.run()",
        "new Box().it.run()",
        "new Box({ run() {} }).run()",
        "(await new Box()).run()",
        "class Own extends Box {}\nclass Far extends Own { go() { this.it.run() } }",
        "const it = flag ? lib : process\nit.it.run()",
        "new Map().get('a').run()",
        "new Proxy(own, {}).run()",
        "new Page({ run() {} }).run()",
        "for (const each of new Set([own])) each.run()",
        "new Map(own).get('a').run()",
        "new Array(own)[0].run()",
        "(await new Promise(own)).run()",
        "new Error('a', { cause: own }).cause.run()",
        "import { URL } from 'outside'\nnew URL(own).search.run()",
        "new lib.URL(own).search.run()",
        "for (const [, each] of new Map(own)) each.run()",
        "let it = new Map(own)\nit = new Set()\nit.values().run()",
    ];
    for path in ["main.js", "main.ts"] {
        for body in foreign {
            assert_eq!(at(path, body), "External", "{path}: {body}");
        }
        for body in handed {
            assert_eq!(at(path, body), unknown, "{path}: {body}");
        }
    }
    for ty in ["Row", "all.Row", "Box.Row", "Row | null", "Partial<Row>", "CustomEvent<Row>", "CustomEvent<Row> | null"]
    {
        let run = |body: &str| at("main.ts", &format!("const go = (it: {ty}) => {body}"));
        assert_eq!([run("it.run()"), run("it.it.run()")], ["External", unknown], "{ty}");
    }
    for typed in [
        "const go = ({ it }: Row) => it.run()",
        "const go = <T extends Row>(it: T) => it.it.run()",
        "const go = async (it: Promise<Row[]>) => (await it)[0].it.run()",
        "interface One extends Two, Row {}\ninterface Two extends One {}\nconst go = (it: Two) => it.it.run()",
        "const go = (it: Map<1, Row>) => it.get(1).run()",
        "const it = flag ? new CustomEvent<Row>('a') : new CustomEvent('b')\nit.it.run()",
        "interface Own { run(): void }\nnew Map<string, Own>(own).get('a').run()",
        "interface Own { run(): void }\nfor (const [, each] of new Map<string, Own>()) each.run()",
        "interface Own { run(): void }\nfor (const [name] of new Map<string, Own[]>()) name.run()",
        "interface Own { run(): void }\nnew Proxy<Own>(own, {}).run()",
    ] {
        assert_eq!(at("main.ts", typed), unknown, "{typed}");
    }
    // The types between the brackets say what it holds, whatever it is given.
    for typed in [
        "for (const each of new Set<string>(own)) each.run()",
        "new Map<string, string>(own).get('a').run()",
        "new Map<string, Own>(own).run()",
        "(await new Promise<string>(own)).run()",
    ] {
        assert_eq!(at("main.ts", typed), "External", "{typed}");
    }
    for typed in ["for (const each of new Set<Own>(own)) each.run()", "(await new Promise<Own>(own)).run()"] {
        let found = at("main.ts", &format!("{typed}\ninterface Own {{ run(): void }}"));
        assert_eq!(found, "main.ts:4:17 run", "{typed}");
    }
}

/// What a package wrote about its types hides nothing that the project declares beside them.
#[test]
fn a_type_of_a_package_hides_no_member_beside_it() {
    let unknown = "Unresolved(UnknownReceiver)";
    let at = |ty: &str, quote: &str| {
        let lead = "import { Row, Of, kit, make } from 'outside'\nconst made = make(), mine = { run() {} }\n";
        let types = format!("type One = {ty}\ntype Two = {{ run(by: 1): void }} & One\ntype Own = Two & Row\n");
        let source = format!("{lead}{types}const go = (it: Own) => it.run(it.other.run)\n");
        ask(&Fixture::new(&[("main.ts", &source)]).now(), "main.ts", &source, quote).join(", ")
    };
    for ty in [
        "Omit<Row, 'a'>",
        "Partial<Pick<Row, 'a'>>",
        "Of<Row>",
        "Row['a']",
        "Exclude<Row['a'], string>",
        "typeof kit",
        "Omit<Of<typeof kit.Item>, 'a'>",
        "ReturnType<typeof make>",
        "typeof made",
    ] {
        assert_eq!([at(ty, "it.|run("), at(ty, "other.|run")], ["main.ts:4:14 run", unknown], "{ty}");
        assert_eq!(at(ty, "it.|other"), "Ambiguous(UnknownReceiver)", "{ty}");
    }
    // One of the project can have the member as well.
    let given = ["Omit<Map<1, typeof mine>, 'a'>", "Pick<CustomEvent<typeof mine>, 'detail'>"];
    for ty in ["Omit<typeof mine, 'a'>", "Of<typeof mine>", "Of<{ run(): void }>"].into_iter().chain(given) {
        assert_eq!(at(ty, "it.|run("), format!("main.ts:4:14 run + {unknown}"), "{ty}");
    }
}

/// Whoever takes such a value from another file has to hear when that file takes it from another module. Only the last
/// import on the way says whether that is a package.
#[test]
fn a_value_of_a_package_can_come_through_another_file() {
    let made = "import { box, Box } from 'FROM'\nexport const held = box\nexport const kept = new Box()\nexport class Own extends Box {}\n";
    let clauses = "export { box as held, default as kept } from 'FROM'\nexport * as all from 'FROM'\n";
    let imports = "import kept, { box as held } from 'FROM'\nimport * as all from 'FROM'\nexport { held, kept, all }\n";
    let whole = "module.exports = require('FROM')\n";
    let own = "import { held, kept, Own } from './kit'\nheld.can\nkept.not\nkept.it.can_too\nnew Own().not_either\nnew Own().it.can_as_well\n";
    let names = "import { held, kept, all } from './kit'\nheld.can\nkept.not\nkept.it.can_too\nall.not_either\nall.it.can_as_well\n";
    let behind = "import * as kit from './star'\nkit.held.can\nkit.held.it.can_too\nkit.all.it.can_as_well\n";
    let load = "const lib = require('./kit')\nconst { held } = require('./kit')\nheld.can\nlib.not\nlib.it.can_too\nlib.held.can_as_well\n";
    let star = ("star.js", "export * from './kit'\n");
    let starred = names.replace("./kit", "./star");
    for (kit, user) in [
        (made, own),
        (clauses, names),
        (clauses, &starred),
        (clauses, behind),
        (imports, names),
        (imports, behind),
        (whole, load),
    ] {
        let mut project = Fixture::new(&[("kit.js", kit), star, ("user.js", user)]);
        for (from, handed) in [("node:fs", "External"), ("outside", "Unresolved(UnknownReceiver)")] {
            let now = project.edit("kit.js", Some(&kit.replace("FROM", from)));
            for name in user.lines().filter(|line| !line.contains('/')).filter_map(|line| line.rsplit('.').next()) {
                let found = ask(&now, "user.js", user, &format!(".|{name}\n"));
                let expected = if name.starts_with("can") { handed } else { "External" };
                assert_eq!(found, [expected], "{name} from {from} through {kit} in {user}");
            }
            assert_eq!(everything(&now), everything(&project.fresh()), "{from} through {kit}");
        }
    }
}

/// A name that scripts share and one of the platform can take a value in any file. Only the name says so, whatever the
/// value is.
#[test]
fn a_value_from_another_file_counts_as_well() {
    let kinds = "class First { run() {} }\nclass Second { run() {} }\n";
    let script = "var app = new First()\nfunction go() { app.run(); page.run() }\n";
    let mut project = Fixture::new(&[("kinds.js", kinds), ("page.js", script), ("user.js", "")]);
    let (first, unknown) = ("kinds.js:1:15 run", "Unresolved(UnknownReceiver)");
    let edits = [
        ("", first, "External"),
        ("window.page = new Second()\n", first, unknown),
        ("window.page = new First()\n", first, unknown),
        ("app = new Second()\n", unknown, "External"),
        ("window.app = page = make()\n", unknown, unknown),
        ("let app = 1, page\napp = page = new Second()\n", first, "External"),
        ("page = 1\nfor (const each of all) each.other = each\n", first, "External"),
    ];
    for (user, app, page) in edits {
        let now = project.edit("user.js", Some(&format!("{{ {user} }}")));
        let at = |quote: &str| ask(&now, "page.js", script, quote).join(", ");
        assert_eq!((at("app.|run").as_str(), at("page.|run").as_str()), (app, page), "{user}");
        assert_eq!(everything(&now), everything(&project.fresh()), "{user}");
    }
    // Another value for a name that has one already changes nothing for the others.
    everything(&project.edit("user.js", Some("window.page = new First()\n")));
    project.edit("user.js", Some("window.page = new Second()\n"));
    assert_eq!(project.last.dropped_results, 1, "only the edited file");
}

/// Whoever counts columns from 0, or points behind a word, touches the name that is meant.
#[test]
fn a_place_that_touches_a_name_means_it() {
    let source =
        "export function load(first, second) { return first.size }\nconst other = load (1)  // load\nload(\"load\")\n";
    let go = "package main\n\nfunc load() int { return 1 }\n\nvar one = load()\n";
    let now = Fixture::new(&[("main.js", source), ("main.go", go)]).now();
    let at = |quote: &str| ask(&now, "main.js", source, quote).join(", ");
    let load = "main.js:1:17 load";
    for quote in ["function| load", "load|(first", "= |load", "=| load (", "load| (1", "\n|load(", "load|(\""] {
        assert_eq!(at(quote), load, "{quote}");
    }
    assert_eq!(at("first|,"), "main.js:1:22 first");
    assert_eq!(at(",| second"), "main.js:1:29 second");
    // The name that ends there comes before the one behind the blank or the dot.
    assert_eq!(at("first|.size"), "main.js:1:22 first");
    assert_eq!(at("other| ="), "main.js:2:7 other");
    // No name: a word of the language, a sign, a comment, a string, and the end of the line before a name.
    for quote in ["func|tion", "retur|n", "//| load", "// l|oad", "// load|", "\"l|oad", "= load (|1"] {
        assert_eq!(at(quote), "", "{quote}");
    }
    let at = |quote: &str| ask(&now, "main.go", go, quote).join(", ");
    for quote in ["func| load", "load|() int", "=| load", "load|()\n"] {
        assert_eq!(at(quote), "main.go:3:6 load", "{quote}");
    }
    assert_eq!((at("fun|c load"), at("retur|n"), at(")| int").is_empty()), (String::new(), String::new(), false));
}

/// The compiler refuses the words elsewhere, and declares nothing there.
#[test]
fn only_a_constructor_declares_fields_with_its_parameters() {
    let source = "class Job {\n  constructor(readonly store: Job) {}\n  run() { this.store }\n}\n";
    for (source, field) in
        [(source.to_string(), Some("a.ts:2:24 store")), (source.replace("constructor", "load"), None)]
    {
        let now = Fixture::new(&[("a.ts", &source)]).now();
        let found = ask(&now, "a.ts", &source, "this.|store");
        assert_eq!(found.iter().any(|line| Some(line.as_str()) == field), field.is_some(), "{found:?}");
        assert!(field.is_some() || found.iter().all(|line| !line.starts_with("a.ts")), "{found:?}");
    }
}

/// `[key]() {}` is a member that nobody finds by a name, and a use of `key`.
#[test]
fn a_computed_name_holds_a_use_of_its_own() {
    for member in ["[key]() {}", "[key]\n  <T>() {}", "[key] = 1"] {
        let source = format!("const key = 'run'\nclass Box {{\n  {member}\n}}\n");
        let now = Fixture::new(&[("a.ts", &source)]).now();
        for quote in ["[|key]", "[key|]"] {
            assert_eq!(ask(&now, "a.ts", &source, quote), ["a.ts:1:7 key"], "{member}");
        }
        assert_eq!(ask(&now, "a.ts", &source, "|[key]"), ["a.ts:3:3 [key]"], "{member}");
    }
}

#[test]
fn a_key_is_never_a_variable() {
    let source = "function run(use: any) {\n  const size = 1\n  use({ size: 2 })\n  return size\n}\n";
    let now = Fixture::new(&[("main.ts", source)]).now();
    for purpose in [Purpose::Read, Purpose::Rename] {
        assert_eq!(uses_of(&now, "main.ts", source, "const |size", purpose), ["main.ts:4:10 size"]);
    }
}

/// The parser library reads `await load<T>()` like `(await load)<T>()`, and `!load<T>()` in the same way.
#[test]
fn an_operator_before_a_call_with_type_arguments_applies_to_the_call() {
    let source = "interface Box { open(): Box; size: number }
declare const kit: { load<T>(name: string): Promise<Box>; make<T>(): Box }
async function go() {
  (await kit.load<string>('a')).size
  const box = await kit.load<string>('b')
  box.size
  const next = await kit.make<string>().open()
  next.size
  const no = !kit.make<string>()
  no.size
  const sum = 1 + kit.make<string>().size
}
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote).join(", ");
    for quote in ["('a')).|size", "box.|size", "next.|size", "().|size"] {
        assert_eq!(at(quote), "main.ts:1:30 size", "{quote}");
    }
    assert_eq!(at("no.|size"), "External");
    assert_eq!(at("await kit.|load"), "main.ts:2:22 load");
}

/// The parser library ends a member behind a name that stands alone on its line.
#[test]
fn a_name_on_a_line_of_its_own_belongs_to_the_parameters_behind_it() {
    let source = "interface Box {
  open // now
  <T>(): Box
  size
  (unit: string): number
  plain;
  <T>(): string
}
abstract class Shelf {
  first
  <T>(): Box { return this.first() }
  last = 1
}
declare const box: Box
box.open<string>().size('m')
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote).join(", ");
    assert_eq!(at("box.|open"), "main.ts:2:3 open");
    assert_eq!(at("().|size"), "main.ts:4:3 size");
    assert_eq!(at("this.|first"), "main.ts:10:3 first");
    let facts = now.facts(file_id(&now, "main.ts")).unwrap();
    let kind = |name: &str| facts.decls.iter().find(|(_, decl)| facts.text(decl.name) == name).unwrap().1.kind;
    assert_eq!(["open", "size", "first"].map(kind), [DeclKind::Function; 3]);
    assert_eq!(["plain", "last"].map(kind), [DeclKind::Variable; 2]);
}

/// A name with `#` belongs to the innermost class around it that declares it, however it is spelled.
#[test]
fn a_private_name_is_found_in_the_classes_around_it() {
    let source = "class Outer {
  #run() { return 1 }
  #size = 1
  make() {
    return class Inner {
      #size = 2
      go(it) { return it.#r\\u0075n() + it.#size }
    }
  }
}
"
    .replace("\\\\", "\\");
    let now = Fixture::new(&[("main.ts", &source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", &source, quote).join(", ");
    assert_eq!(at("return it.|#r"), "main.ts:2:3 #run");
    assert_eq!(at("+ it.|#size"), "main.ts:6:7 #size");
}

/// A literal that no type asks for only declares its keys. One with a type names the properties of the type first.
#[test]
fn the_keys_of_a_literal_are_its_own_unless_a_type_asks_for_them() {
    let source = "const own = { run() {}, size: { deep: 1 }, list: [{ item: 1 }] }
const typed: Proxy = { run() {}, size: 1 }
send({ run() {} })
interface Job { run(): void }
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote).join(", ");
    assert_eq!(at("own = { |run"), "main.ts:1:15 run");
    assert_eq!((at("|deep"), at("|item")), ("main.ts:1:33 deep".into(), "main.ts:1:53 item".into()));
    assert_eq!(at("Proxy = { |run"), "External, main.ts:2:24 run");
    // Every file sees the interface of a script, so the type from outside can have to do with it.
    let uses = uses_of(&now, "main.ts", source, "Job { |run", Purpose::Read);
    assert_eq!(uses, ["OpenUse(UnknownReceiver) main.ts:2:24 run", "OpenUse(UnknownReceiver) main.ts:3:8 run"]);
}

/// What the signature of an overload takes from other modules, the function takes.
#[test]
fn an_overload_takes_types_for_its_function() {
    let user = "import { Box } from './kit'\nexport function open(box: Box): void\nexport function open(box: any) {}\n";
    let now = Fixture::new(&[("kit.ts", "export interface Box {}\n"), ("user.ts", user)]).now();
    let edges = everything(&now).into_iter().filter(|line| line.contains(" Uses ")).collect::<Vec<_>>();
    assert_eq!(edges, ["user.ts:3:17 open Uses kit.ts:1:18 Box"]);
}

#[test]
fn a_class_as_a_value_has_the_members_of_the_class_itself() {
    let kit = "export class Kit {\n  static make(): void {}\n  make(): void {}\n}\nexport enum Way { Up }\n\
               export type Kind = typeof Kit\nexport interface Box { kind: typeof Kit; way: typeof Way }\n";
    let meant = |body: &str, quote: &str| {
        let source =
            format!("import {{ Kit, Way, type Kind, type Box }} from './kit'\ndeclare const any: any\n{body}\n");
        ask(&Fixture::new(&[("kit.ts", kit), ("user.ts", &source)]).now(), "user.ts", &source, quote).join(", ")
    };
    let [own, of_value] = ["kit.ts:2:10 make", "kit.ts:3:3 make"];
    let classes = [
        "function f(kit: typeof Kit) { kit.make() }",
        "function f(kit: typeof Kit | undefined) { kit.make() }",
        "function f<T extends typeof Kit>(kit: T) { kit.make() }",
        "async function f(kit: Promise<typeof Kit>) { (await kit).make() }",
        "async function f(kit: typeof Kit) { (await kit).make() }",
        "const kit: Kind = Kit; kit.make()",
        "const kit: Readonly<typeof Kit> = Kit; kit.make()",
        "const kit: Box['kind'] = Kit; kit.make()",
        "const kit = any as typeof Kit; kit.make()",
        "const kits: (typeof Kit)[] = []; kits[0].make()",
        "const kits = [Kit]; kits[0].make()",
        "for (const kit of [Kit]) kit.make()",
        "const box: Box = any; box.kind.make()",
        "const kit = any ?? Kit; const own = Kit ?? Kit; own.make()",
    ];
    for body in classes {
        assert_eq!(meant(body, ".|make()"), own, "{body}");
    }
    let values = [
        "function f(kit: typeof Kit) { new kit().make() }",
        "function f<T extends typeof Kit>(kit: T) { new kit().make() }",
        "function f(kit: new () => Kit) { new kit().make() }",
        "const kit = new Kit(); const other: typeof kit = kit; other.make()",
        "const kits = [new Kit()]; kits[0].make()",
        "const kit: Readonly<Kit> = new Kit(); kit.make()",
        "const kit: Kit | null = new Kit(); kit.make()",
    ];
    for body in values {
        assert_eq!(meant(body, ".|make()"), of_value, "{body}");
    }
    // What an index of a class gives, nobody knows.
    assert_eq!(meant("Kit[any].make()", ".|make()"), "Unresolved(UnknownReceiver)");
    assert_eq!(meant("type Make = (typeof Kit)['make']", "['|make']"), own);
    assert_eq!(meant("const way: typeof Way = Way; way.Up", "way.|Up"), "kit.ts:5:19 Up");
    assert_eq!(meant("const box: Box = any; box.way.Up", ".|Up"), "kit.ts:5:19 Up");
}

#[test]
fn a_value_of_several_types_at_once_has_the_members_of_all() {
    let lib = "export type Open = { get(): 1; shared: 1 }\nexport type Both = Open & { take(): 2; shared: 2 }\n";
    let user = "import type { Both, Open } from './lib'\nimport type { Far } from 'far'\nimport type { Gone } from './gone'\ninterface Wide extends Both { own: 1 }\nfunction use(a: Both, b: Wide, c: Open & Far, d: Open & Gone) {\n  a.get(); a.take(); a.shared; a.none\n  b.take; c.get; c.far; d.get\n}\n";
    let now = Fixture::new(&[("lib.ts", lib), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "user.ts", user, quote);
    assert_eq!(at("a.|get"), ["lib.ts:1:22 get"]);
    assert_eq!(at("a.|take"), ["lib.ts:2:29 take"]);
    assert_eq!(at("a.|shared"), ["lib.ts:1:32 shared + lib.ts:2:40 shared"]);
    assert_eq!(at("a.|none"), ["Unresolved(NoSuchMember)"]);
    assert_eq!(at("b.|take"), ["lib.ts:2:29 take"]);
    // Nothing of the project is in a type from outside, and nobody knows what is in one that is missing.
    assert_eq!([at("c.|get"), at("c.|far")], [["lib.ts:1:22 get"], ["External"]]);
    assert_eq!(at("d.|get"), ["lib.ts:1:22 get + Unresolved(UnknownReceiver)"]);
    // Whoever renames one of the two has to rename the other.
    let doubted = uses_of(&now, "lib.ts", lib, "|shared: 2", Purpose::Rename);
    assert!(doubted.iter().any(|line| line.starts_with("SharedToken user.ts")), "{doubted:?}");
}

/// What nobody knows about one part of a type stays open, wherever a part from outside stands.
#[test]
fn a_part_from_outside_hides_no_unknown_one() {
    let open = "OpenUse(UnknownReceiver) main.ts:4:29 save";
    for (all, own) in [
        ("type All = Omit<Own, 'x'> & Far", None),
        ("type All = Far & Omit<Own, 'x'>", None),
        ("type All = { id: 1 } & Omit<Own, 'x'> & Element", None),
        ("type All = ({ id: 1 } & Omit<Own, 'x'>) & Far", None),
        ("interface All extends Omit<Own, 'x'>, Far {}", None),
        ("type All = Omit<Own, 'x'> & { save(): 2 } & Far", Some("{ |save(): 2")),
        ("type All = (Omit<Own, 'x'> & { save(): 2 }) & Far", Some("{ |save(): 2")),
    ] {
        let source = format!("import type {{ Far }} from 'far'\ninterface Own {{ save(): 1; x: 1 }}\n{all}\n(it: All, other: Far) => it.save() + other.save()\n");
        let now = Fixture::new(&[("main.ts", &source)]).now();
        assert_eq!(uses_of(&now, "main.ts", &source, "{ |save(): 1", Purpose::Read), [open], "{all}");
        // The member that a part declares is found, but only the unknown part says whether it can get another name.
        let Some(own) = own else { continue };
        assert_eq!(uses_of(&now, "main.ts", &source, own, Purpose::Read), ["main.ts:4:29 save"], "{all}");
        let against = uses_of(&now, "main.ts", &source, own, Purpose::Rename);
        assert!(against.contains(&"SharedToken main.ts:4:29 save".into()), "{all}: {against:?}");
    }
}

/// Of `A & B` where nobody knows B, a call means the member of A only if that one takes the arguments.
#[test]
fn a_call_beside_an_unknown_type_means_a_member_that_takes_it() {
    let unknown = "Unresolved(UnknownReceiver)";
    let rows = [
        ("save(): 1", "save(it)", false),
        ("save(): 1", "save()", true),
        ("save(): 1", "save(...it)", true),
        ("save(): 1", "save", true),
        ("save(path: 1): 1", "save()", false),
        ("save(path: 1): 1", "save(it)", true),
        ("save(path?: 1): 1", "save()", true),
        ("save(...all: 1[]): 1", "save(it, it)", true),
        ("save: () => 1", "save(it)", false),
        ("save: (path: 1) => 1", "save(it)", true),
        ("save: any", "save(it)", true),
    ];
    for (known, call, is_meant) in rows {
        let source = format!("interface Known {{ {known} }}\n(it: Known & Omit<Known, 'x'>) => it.{call}\n");
        let now = Fixture::new(&[("main.ts", &source)]).now();
        let found = if is_meant { format!("main.ts:1:19 save + {unknown}") } else { unknown.into() };
        assert_eq!(ask(&now, "main.ts", &source, "it.|save"), [found], "{known}: {call}");
    }
    // One of several signatures is enough, and without the other type all parts are known.
    let overloads = "interface Known { save(): 1; save(path: 1): 1 }\n(it: Known & Omit<Known, 'x'>) => it.save(it)\n";
    let other = overloads.replace("(it)", "(it, it)");
    let class = "class Known { save(): 1; save(path: 1): 1; save(path?: 1): 1 { return 1 } }\n(it: Known & Omit<Known, 'x'>) => it.save(it)\n";
    let known = "interface Known { save(): 1 }\ninterface Own { save(path: 1): 1 }\n(it: Known & Own) => it.save(it)\n";
    for (source, found) in [
        (overloads, format!("main.ts:1:19 save + {unknown}")),
        (&other, unknown.into()),
        (class, format!("main.ts:1:44 save + {unknown}")),
        (known, "main.ts:1:19 save + main.ts:2:17 save".into()),
    ] {
        assert_eq!(
            ask(&Fixture::new(&[("main.ts", source)]).now(), "main.ts", source, "it.|save"),
            [found],
            "{source}"
        );
    }
    // Code without types can pass more than a function names.
    let manifest = r##"{ "imports": { "#kit": { "browser": "./web", "default": "./node" } } }"##;
    let user = "import * as kit from '#kit'\nkit.run(1)\n";
    for (ending, found) in [("js", "node.js:1:17 run + "), ("ts", "")] {
        let [node, web, user_file] = ["node", "web", "user"].map(|name| format!("{name}.{ending}"));
        let manifest = manifest.replace("./web", &format!("./{web}")).replace("./node", &format!("./{node}"));
        let files = [
            ("package.json", &*manifest),
            (&*node, "export function run() {}\n"),
            (&*web, "export * from 'outside'\n"),
            (&*user_file, user),
        ];
        let expected = format!("{found}Unresolved(IncompleteUnit)");
        assert_eq!(ask(&Fixture::new(&files).now(), &user_file, user, "kit.|run"), [expected], "{ending}");
    }
}

#[test]
fn whoever_waits_for_a_type_that_is_a_promise_gets_what_it_holds() {
    let lib = "import { Job } from 'far'\nexport interface Answer { text: 1 }\nexport type Reply = { text: 2 } & Promise<Answer>\nexport interface Call extends Promise<Answer> { text: 3 }\nexport class Task extends Job { text = 4 }\nexport interface Own { then(next: (answer: Answer) => void): void; text: 5 }\n";
    let user = "import type { Answer, Call, Own, Reply, Task } from './lib'\nasync function go(a: Reply, b: Call, c: Task, d: Own, e: Answer) {\n  a.text; (await a).text; (await b).text; (await c).text; (await d).text; (await e).text\n}\n";
    let now = Fixture::new(&[("lib.ts", lib), ("user.ts", user)]).now();
    let at = |quote: &str| ask(&now, "user.ts", user, quote);
    assert_eq!(at("a.|text"), ["lib.ts:3:23 text"]);
    for held in ["(await a).|text", "(await b).|text", "(await e).|text"] {
        assert_eq!(at(held), ["lib.ts:2:27 text"], "{held}");
    }
    // Nobody knows what a class from outside is, or what a type of its own making hands on.
    for unknown in ["(await c).|text", "(await d).|text"] {
        assert_eq!(at(unknown), ["Unresolved(UnknownReceiver)"], "{unknown}");
    }
}

#[test]
fn a_used_resource_is_declared_in_its_block() {
    let source = "class File { size = 1 }\nfunction open(): File { return new File() }\nasync function go() {\n  { using one = open(), two = open(); one.size; two.size }\n  { await using one = open(), six = open(); one.size + 1; six.size }\n  one = 2\n}\n";
    for name in ["main.ts", "main.tsx", "main.mts"] {
        let now = Fixture::new(&[(name, source), ("other.ts", "export {}\n")]).now();
        let at = |quote: &str| ask(&now, name, source, quote).join(" ").replace(&format!("{name}:"), "");
        assert_eq!(at("|one.size;"), "4:11 one");
        assert_eq!(at("|two.size"), "4:25 two");
        assert_eq!(at("one.|size;"), "1:14 size");
        assert_eq!(at("|one.size + 1"), "5:17 one");
        assert_eq!(at("|six.size"), "5:31 six");
        assert_eq!(at("|one = 2"), "External");
    }
    // A line break behind the word ends the statement, and one behind a comma does not.
    let source = "let total = 0, two = 0\nfunction go() {\n  using\n  total = 3\n  await using\n  total = 4\n  using one = 1,\n    two = 2\n  return [total, one, two]\n}\n";
    for name in ["main.js", "main.ts"] {
        let now = Fixture::new(&[(name, source), ("other.ts", "export {}\n")]).now();
        let at = |quote: &str| ask(&now, name, source, quote).join(" ").replace(&format!("{name}:"), "");
        for quote in ["|total = 3", "|total = 4", "[|total"] {
            assert_eq!(at(quote), "1:5 total", "{name} {quote}");
        }
        assert_eq!([at("|one, two]"), at("one, |two]")], ["7:9 one", "8:5 two"], "{name}");
    }
    // The JavaScript grammar never takes the word for a name, so here it reads a declaration of `open`.
    let source = "function open() {}\nfunction go() {\n  let using = 1\n  using /* so far */ = open()\n  open()\n}\n";
    let now = Fixture::new(&[("main.js", source), ("other.ts", "export {}\n")]).now();
    assert_eq!(ask(&now, "main.js", source, "\n  |open()"), ["main.js:1:10 open"]);
}

/// Inside a function only its scopes say what a name means, and one name can have several declarations there.
#[test]
fn a_local_name_with_several_declarations_means_the_one_that_fits() {
    let source = "export function run() {
  type Size = number
  const Size = 1
  function pad(a: string): void
  function pad(a: number): void
  function pad(a: any) {}
  let own: Size = Size
  pad(own)
}
";
    let now = Fixture::new(&[("main.ts", source)]).now();
    let at = |quote: &str| ask(&now, "main.ts", source, quote).join(", ");
    assert_eq!([at("own: |Size"), at("own: Size = |Size")], ["main.ts:2:8 Size", "main.ts:3:9 Size"]);
    assert_eq!(at("|pad(own)"), "main.ts:6:12 pad");
}

/// The edges and the calls outside of functions that a user file gets, without the paths before the file names.
fn drawn(files: &[(&str, &str)], user: &str) -> Vec<String> {
    let lines = everything(&Fixture::new(files).now()).into_iter();
    let is_drawn =
        |line: &String| [" Calls ", " Uses ", " Instantiates ", " calls "].iter().any(|it| line.contains(it));
    let own = lines.filter(is_drawn).filter(|line| line.starts_with(user) || line.starts_with("Module"));
    own.map(|line| line.split(" at ").next().unwrap().replace("/p/", "")).collect()
}

/// `{ run: go }` hands out the function like `exports.run = go`, so its callers are callers of the function.
#[test]
fn a_call_of_a_published_property_is_one_of_what_it_repeats() {
    let user = "const { run } = require('./lib')\nrun()\nfunction inside() { run() }\nmodule.exports = inside\n";
    let whole = "const lib = require('./lib')\nlib.run()\nfunction inside() { lib.run() }\nmodule.exports = inside\n";
    let to = |target: &str, callable: bool| {
        let mut edges = vec![format!("a.js:3:10 inside Calls {target}"), format!("a.js:3:10 inside Uses {target}")];
        if callable {
            edges.push(format!("Module calls {target}"));
        }
        edges
    };
    let deep = ("deep.js", "exports.run = function () {}\n");
    for (lib, target, callable) in [
        ("function run() {}\nmodule.exports = { run }\n", "lib.js:1:10 run", true),
        ("function run() {}\nmodule.exports = { run: run }\n", "lib.js:1:10 run", true),
        ("function go() {}\nmodule.exports = { run: go }\n", "lib.js:1:10 go", true),
        ("function go() {}\nexports.run = go\n", "lib.js:1:10 go", true),
        ("const go = () => 1\nmodule.exports = { run: go }\n", "lib.js:1:7 go", true),
        ("const deep = require('./deep')\nmodule.exports = { run: deep.run }\n", "deep.js:1:9 run", true),
        ("exports.run = require('./deep').run\n", "deep.js:1:9 run", true),
        ("module.exports = { run: () => 1 }\n", "lib.js:1:20 run", true),
        // Legacy named edges retain the calls, but caller contexts require proof of a callable value.
        ("function set(run) { module.exports = { run: run } }\n", "lib.js:1:40 run", false),
        ("function a() {}\nfunction b() {}\nmodule.exports = { run: true ? a : b }\n", "lib.js:3:20 run", false),
        ("exports.run = require('./lib').run\n", "lib.js:1:9 run", false),
    ] {
        for user in [user, whole] {
            assert_eq!(drawn(&[("lib.js", lib), deep, ("a.js", user)], "a.js"), to(target, callable), "{lib}{user}");
        }
    }
}

/// Whoever writes `new` makes something of what stands behind it. A property that somebody calls can hold any function.
#[test]
fn a_variable_can_hold_what_code_makes_or_calls() {
    let lib = "declare const made: any\nexport const Kit = class {}\nexport const run = made\nexport const api = { run: made }\nexport interface Deps { load: () => void }\n";
    let at = |body: &str| {
        let user = format!("import * as lib from './lib'\nimport {{ Kit, run, api, Deps }} from './lib'\n{body}\n");
        let lines = drawn(&[("lib.ts", lib), ("a.ts", &user)], "a.ts").into_iter();
        lines.filter(|line| !line.contains(" Uses ")).collect::<Vec<_>>()
    };
    for (body, edge) in [
        ("function f() { new Kit() }", "a.ts:3:10 f Instantiates lib.ts:2:14 Kit"),
        ("function f() { new lib.Kit() }", "a.ts:3:10 f Instantiates lib.ts:2:14 Kit"),
        ("function f(Own: any) { new Own() }", "a.ts:3:10 f Instantiates a.ts:3:12 Own"),
        ("function f() { run() }", "a.ts:3:10 f Calls lib.ts:3:14 run"),
        ("function f() { lib.run() }", "a.ts:3:10 f Calls lib.ts:3:14 run"),
        ("async function f() { (await import('./lib')).run() }", "a.ts:3:16 f Calls lib.ts:3:14 run"),
        ("function f(deps: Deps) { deps.load() }", "a.ts:3:10 f Calls lib.ts:5:25 load"),
    ] {
        assert_eq!(at(body), [edge], "{body}");
    }
    for body in ["function f() { api.run() }", "function f() { Kit; lib.Kit }"] {
        assert!(at(body).is_empty(), "{body}");
    }
}

/// Only a function expression itself knows its name. Everybody else calls it by the name of what holds it.
#[test]
fn a_function_goes_by_the_name_of_what_holds_it() {
    for (path, body, caller) in [
        ("a.ts", "const run = function go() { help() }", "2:7 run"),
        ("a.ts", "const run = async function* go() { help() }", "2:7 run"),
        ("a.ts", "class Box { run = function go() { help() } }", "2:13 run"),
        ("a.js", "exports.run = function go() { help() }", "2:9 run"),
        ("a.js", "module.exports = { run: function go() { help() } }", "2:20 run"),
        ("a.js", "module.exports = function go() { help() }", "2:1 exports"),
        // A name can get its function later.
        ("a.ts", "let run: () => void\nrun = () => help()", "2:5 run"),
        ("a.js", "var run = null\nfunction set() { run = function go() { help() } }", "2:5 run"),
        // These functions are no value of the name.
        ("a.ts", "const run = wrap(function go() { help() })", "2:27 go"),
        ("a.ts", "let run\nrun = [1].map(function go() { help() })", "3:24 go"),
        ("a.ts", "const run = () => function go() { help() }", "2:28 go"),
        ("a.ts", "function run() {}\nbox.run = function go() { help() }", "3:20 go"),
    ] {
        let source = format!("function help() {{}}\n{body}\n");
        assert_eq!(drawn(&[(path, &source)], path), [format!("{path}:{caller} Calls {path}:1:10 help")], "{body}");
    }
    // Both names keep their uses.
    let source = "const run = function go(n) { n && go(n) }\nrun(1)\n";
    let now = Fixture::new(&[("a.ts", source)]).now();
    assert_eq!(uses_of(&now, "a.ts", source, "const |run", Purpose::Read), ["a.ts:2:1 run"]);
    assert_eq!(uses_of(&now, "a.ts", source, "function |go", Purpose::Read), ["a.ts:1:35 go"]);
}

/// A file without code holds one value, and a function that reads it depends on it.
#[test]
fn a_function_uses_the_data_that_it_reads() {
    let at = |path: &str, user: &str| drawn(&[(path, user), ("data.json", "{}")], path);
    for lead in
        ["import data from './data.json'", "import * as data from './data.json'", "const data = require('./data.json')"]
    {
        for path in ["a.ts", "a.js"] {
            let user = format!("{lead}\nfunction own() {{ return data.name + data.other }}\ndata.name\n");
            assert_eq!(at(path, &user), [format!("{path}:2:10 own Uses data.json")], "{path} {lead}");
        }
        let other = format!("{lead}\nfunction own(data: any) {{ return data.name }}\nfunction none() {{}}\n");
        assert!(at("a.ts", &other).is_empty(), "{lead}");
    }
    let mut project = Fixture::new(&[("a.ts", "import data from './data.json'\nfunction own() { return data }\n")]);
    for text in [Some("{}"), None, Some("{}")] {
        project.edit("data.json", text);
        assert_eq!(everything(&project.now()), everything(&project.fresh()), "{text:?}");
    }
}
