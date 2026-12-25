//! TypeScript forms where one spelling is more than one thing.

use super::support::{ask, uses_of, Fixture};
use crate::engine::answers::Purpose;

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
    // One import brings both, so a new name for one alone would take the other away.
    assert_eq!(uses("const |Shape", Purpose::Rename).last().unwrap(), "SharedToken user.ts:1:15 Shape");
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
    // Two different functions arrive under one name, and a chain can be longer than anybody writes.
    assert_eq!(ask(&now, "user.ts", user, "|run()"), ["Ambiguous(SeveralMembers)"]);
    assert_eq!(ask(&now, "user.ts", user, "|f()"), ["Unresolved(TooFar)"]);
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
