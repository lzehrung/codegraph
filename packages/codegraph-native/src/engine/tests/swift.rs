//! Swift names as seen by navigation, lists, and calls.

use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, Fixture};
use crate::engine::answers::{references, Purpose};

#[test]
fn swift_parts_retarget_after_an_edit_delete_move_and_restore() {
    let owner = "public struct Card { public let size: Int }\n";
    let part = "extension Card { public func print(to n: Int) -> Int { self.size + n } }\n";
    let other = "extension Card { public func print(at n: Int) -> Int { n } }\n";
    let app = "import Kit\nfunc run(_ c: Card) -> Int { c.print(to: 1) }\n";
    let path = "Sources/Kit/Print.swift";
    let user = "Sources/App/Main.swift";
    let mut project = Fixture::new(&[
        ("Sources/Kit/Card.swift", owner), (path, part), ("Sources/Kit/At.swift", other),
        ("Sources/Other/Card.swift", owner), ("Sources/Other/Print.swift", part), (user, app),
    ]);
    let check = |project: &Fixture, present: bool| {
        let now = project.now();
        let answer = ask(&now, user, app, "c.|print");
        let label = ask(&now, user, app, "print(|to");
        let all = everything(&now);
        let edge = "Sources/App/Main.swift:2:6 run Calls Sources/Kit/Print.swift:1:30 print";
        assert_eq!(all.iter().any(|each| each == edge), present, "{all:?}");
        if present {
            assert_eq!(answer, ["Sources/Kit/Print.swift:1:30 print"]);
            assert_eq!(label, ["Sources/Kit/Print.swift:1:36 to"]);
            assert_eq!(ask(&now, path, part, "self.|size"), ["Sources/Kit/Card.swift:1:33 size"]);
            let target = declared_in(&now, path, part, "func |print");
            for purpose in [Purpose::Read, Purpose::Rename] {
                let list = references(&now, target, purpose, 1);
                assert!(!list.is_complete());
                assert_eq!(list.sites.len(), 1);
            }
        } else {
            for result in [answer, label] {
                assert!(result[0].starts_with("Unresolved"), "{result:?}");
            }
        }
        assert_eq!(all, everything(&project.fresh()));
        let (disk, stale) = reopen(project, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(all, everything(&disk));
    };
    check(&project, true);
    project.edit(path, Some(&part.replace("to n", "by n")));
    check(&project, false);
    project.edit(path, None);
    check(&project, false);
    project.edit(path, Some(part));
    project.rename(path, "Sources/Far/Print.swift");
    check(&project, false);
    project.rename("Sources/Far/Print.swift", path);
    check(&project, true);
}

#[test]
fn swift_literal_target_directories_join_files_until_the_manifest_changes() {
    let manifest = "import PackageDescription\nlet package = Package(name: \"Client\", targets: [.target(name: \"Kit\", path: \"Sources\"), .executableTarget(name: \"App\", path: \"Tools\")])\n";
    let owner = "public struct Card { let count: Int }\n";
    let part = "extension Card { public func size() -> Int { count } }\n";
    let app = "import Kit\nfunc read(_ c: Kit.Card) -> Int { c.size() }\n";
    let mut project = Fixture::new(&[
        ("Package.swift", manifest), ("Sources/Cache/Card.swift", owner),
        ("Sources/Other/Read.swift", part), ("Tools/Read.swift", app),
    ]);
    for now in [true, false, true] {
        let path = "Sources/Other/Read.swift";
        if !now {
            project.edit("Package.swift", Some(&manifest.replace("\"Sources\"", "\"Sources/Cache\"")));
        }
        let active = project.now();
        let found = ask(&active, path, part, "{ |count");
        let read = ask(&active, "Tools/Read.swift", app, "c.|size");
        if now {
            assert_eq!(found, ["Sources/Cache/Card.swift:1:26 count"]);
            assert_eq!(read, ["Sources/Other/Read.swift:1:30 size"]);
        } else {
            assert!(found[0].starts_with("Unresolved"), "{found:?}");
            assert!(read[0].starts_with("Unresolved"), "{read:?}");
        }
        assert_eq!(everything(&active), everything(&project.fresh()));
        if !now { project.edit("Package.swift", Some(manifest)); }
    }
}

#[test]
fn swift_bindings_start_after_their_input_and_stop_before_else() {
    let src = "func run(_ item: Int?) {\n  if let item = item { f(item) } else { g(item) }\n  guard let item = item else { h(item); return }\n  let use = { [item = item] in j(item) }\n  switch item { case let x: k(x) }\n  for item in [item] { m(item) }\n  n(item)\n}";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (at, dest) in [
        ("if let item = |item", "1:12 item"), ("f(|item", "2:10 item"), ("g(|item", "1:12 item"),
        ("h(|item", "1:12 item"), ("[item = |item", "3:13 item"), ("j(|item", "4:16 item"),
        ("k(|x", "5:26 x"), ("m(|item", "6:7 item"), ("n(|item", "3:13 item"),
    ] {
        assert_eq!(ask(&now, "A.swift", src, at), [format!("A.swift:{dest}")], "{at}");
    }
}

#[test]
fn swift_requirements_defaults_witnesses_and_aliases() {
    let kit = "protocol P { func read() }\nextension P { func read() {} }\nstruct A: P { func read() {} }\nstruct B: P {}\ntypealias Book = A\n";
    let app = "func run<T: P>(_ t: T, _ a: Book) { t.read(); a.read(); B().read() }\n";
    let now = Fixture::new(&[("P.swift", kit), ("Use.swift", app)]).now();
    for (at, dest) in [("t.|read", "1:19"), ("a.|read", "3:20"), ("B().|read", "2:20")] {
        assert_eq!(ask(&now, "Use.swift", app, at), [format!("P.swift:{dest} read")]);
    }
}

#[test]
fn swift_special_declarations_have_their_own_token() {
    let src = "class A {\n  init() {}\n  deinit {}\n  subscript(i: Int) -> Int { i }\n  static func + (l: A, r: A) -> A { l }\n}";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (word, pos) in [("init", "2:3"), ("deinit", "3:3"), ("subscript", "4:3"), ("+", "5:15")] {
        assert_eq!(ask(&now, "A.swift", src, word), [format!("A.swift:{pos} {word}")]);
    }
}

#[test]
fn swift_conditional_bindings_do_not_escape_their_alternatives() {
    let src = "func run() {\n#if DEBUG\n let value = 0\n print(value)\n#elseif os(Linux)\n let value = 1\n consume(value)\n#else\n let value = 2\n#endif\n use(value)\n}\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "print(|value"), ["A.swift:3:6 value"]);
    assert_eq!(ask(&now, "A.swift", src, "consume(|value"), ["A.swift:6:6 value"]);
    assert!(!ask(&now, "A.swift", src, "use(|value")[0].contains("A.swift:"));
}

#[test]
fn swift_labels_are_not_locals_and_overloads_do_not_share_references() {
    let src = "struct Box<T> { let from: Int }\nextension Box where T: Equatable {\n func read(from x: Int, by n: Int = 0, body: () -> Void) -> Int { from + x + n }\n func read(to x: Int, body: () -> Void) -> Int { x }\n}\nfunc use(_ b: Box<Int>) { b.read(from: 1) { } }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "where |T"), ["A.swift:1:12 T"]);
    assert_eq!(ask(&now, "A.swift", src, "{ |from +"), ["A.swift:1:21 from"]);
    for token in ["read(from x", "read(to x"] {
        let def = declared_in(&now, "A.swift", src, token);
        assert!(references(&now, def, Purpose::Read, 1).twins.is_empty());
    }
}

#[test]
fn swift_nested_extension_does_not_use_the_outer_instance_as_self() {
    let src = "struct S<T> { let base: T }\nextension S where T: Hashable { struct Index { let base: T } }\nextension S.Index where T: Hashable { func run() { use(base) } }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_ne!(ask(&now, "A.swift", src, "use(|base"), ["A.swift:1:19 base"]);
    let outer = declared_in(&now, "A.swift", src, "let |base");
    assert!(references(&now, outer, Purpose::Read, 1).sites.is_empty());
}

#[test]
fn swift_protocol_constraints_see_inherited_associated_types() {
    let src = "protocol Base { associatedtype Value }\nprotocol Refined: Base where Value: Comparable {}\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "where |Value"), ["A.swift:1:32 Value"]);
}

#[test]
fn swift_struct_construction_calls_the_type_without_spelling_its_initializer() {
    let src = "struct A { init(i: Int) {} }\nfunc run() { let a = A(i: 1) }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "= |A("), ["A.swift:1:8 A"]);
    let init = declared_in(&now, "A.swift", src, "|init");
    assert!(references(&now, init, Purpose::Read, 1).sites.is_empty());
    assert!(everything(&now).iter().any(|line| line == "A.swift:2:6 run Calls A.swift:1:8 A"));
}

#[test]
fn swift_extended_generics_see_outer_parameters_and_their_where_bounds() {
    let model = "protocol P { static func make(_ x: Self) }\nprotocol R: P {}\nstruct Bag<T> where T: R { struct Index {} }\n";
    let part = "extension Bag { func run(_ x: T) { T.make(x) } }\nextension Bag.Index where T: Equatable { typealias Element = T }\n";
    let now = Fixture::new(&[("Bag.swift", model), ("Part.swift", part)]).now();
    assert_eq!(ask(&now, "Part.swift", part, "T.|make"), ["Bag.swift:1:26 make"]);
    for quote in ["where |T", "Element = |T"] {
        assert_eq!(ask(&now, "Part.swift", part, quote), ["Bag.swift:3:12 T"]);
    }
}

#[test]
fn swift_optional_binding_declares_a_new_name_without_repeating_the_old_use() {
    let src = "func run(_ name: String?) { if let name { print(name) } }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "print(|name"), ["A.swift:1:36 name"]);
    let original = declared_in(&now, "A.swift", src, "_ |name");
    let uses = references(&now, original, Purpose::Read, 1);
    assert!(uses.sites.is_empty());
    assert!(!uses.is_complete());
}

#[test]
fn swift_stored_members_have_constructor_labels_even_with_attributes() {
    let src = "struct Card {\n @usableFromInline internal let id: Int\n var name: String?\n}\nfunc run() { let card = Card(id: 1) }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "Card(|id"), ["A.swift:2:33 id"]);
}

#[test]
fn swift_receivers_after_operators_and_inherited_properties() {
    let src = "class Parent { var name: String { \"\" } }\nclass Child: Parent { func name(_ n: Int) -> String { \"\" } }\nfunc f(_ c: Child) -> String { c.name + c.name(1) }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "c.|name +"), ["A.swift:1:20 name"]);
    assert_eq!(ask(&now, "A.swift", src, "c.|name(1)"), ["A.swift:2:28 name"]);
}
