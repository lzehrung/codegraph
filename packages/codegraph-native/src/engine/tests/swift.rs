//! Swift names as seen by navigation, lists, and calls.

use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, Fixture};
use crate::engine::answers::{references, Purpose};

#[test]
fn swift_results_and_argument_context_follow_the_matching_overload_after_edits() {
    let definitions = "enum Color { case blue }\nenum Shade { case blue }\nstruct Ink { func draw() {} }\nstruct Pen { func draw() {} }\n";
    let make = "func make(using c: Color) -> Ink { Ink() }\nfunc make(with c: Shade) -> Pen { Pen() }\n";
    let app = "func run() { make(using: .blue).draw() }\n";
    let mut files = Fixture::new(&[("Data.swift", definitions), ("Factory.swift", make), ("App.swift", app)]);
    let changed = make.replace("Color", "Shade").replace("Ink", "Pen");
    for (text, color, receiver) in [(Some(make), 1, 3), (Some(changed.as_str()), 2, 4), (None, 0, 0), (Some(make), 1, 3)] {
        files.edit("Factory.swift", text);
        let now = files.now();
        let got = |word| ask(&now, "App.swift", app, word);
        let all = everything(&now);
        if text.is_some() {
            assert_eq!(got(".|blue"), [format!("Data.swift:{color}:19 blue")]);
            assert_eq!(got(".|draw"), [format!("Data.swift:{receiver}:19 draw")]);
            assert!(all.contains(&format!("App.swift:1:6 run Calls Data.swift:{receiver}:19 draw")));
        } else {
            for word in [".|blue", ".|draw"] { assert!(got(word)[0].starts_with("Unresolved")); }
            assert!(!all.iter().any(|line| line.contains("run Calls Data.swift:")));
        }
        assert_eq!(all, everything(&files.fresh()));
        let (disk, stale) = reopen(&files, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(all, everything(&disk));
    }
}

#[test]
fn swift_leading_members_follow_payloads_and_their_written_context() {
    let src = r#"enum D { case ready, done }
struct Item { let code: Int }
enum Work { case send(Item), done }
enum Task { case ready(Work) }
func run(_ task: Task, _ work: Work = .done) -> Work {
    var result: Work = .done
    if case let .ready(.send(item)) = task { print(item.code) }
    switch task {
    case .ready(.send(let other)): print(other.code)
    case .ready(.done): result = .done
    }
    return .done
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (word, declaration) in [
        ("Work = .|done)", "Item), |done"), ("Work = .|done\n", "Item), |done"),
        ("let .|ready", "case |ready("), ("ready(.|send", "case |send"),
        ("item.|code", "let |code"), ("other.|code", "let |code"),
        ("ready(.|done", "Item), |done"), ("result = .|done", "Item), |done"), ("return .|done", "Item), |done"),
    ] {
        let got = |quote| ask(&now, "A.swift", src, quote);
        assert_eq!(got(word), got(declaration), "{word}");
    }
}

#[test]
fn swift_typed_collections_and_tuple_components_do_not_borrow_other_receivers() {
    let src = r#"struct Row { let value: Int }
struct Other { let value: Int }
func run(_ items: [Row], _ lookup: [Int: Row], _ pair: (Other, Row), _ input: Any) {
    let (_, right) = pair
    print(right.value, lookup[0]!.value, items[0].value, (input as! Row).value)
    for row in items { print(row.value) }
    if let row = lookup[0] { print(row.value) }
    print([Row(value: 1)][0].value, ["id": Row(value: 2)]["id"]!.value)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for word in ["right.|value", "lookup[0]!.|value", "items[0].|value", "Row).|value", "row.|value",
        "1)][0].|value", "id\"]!.|value"] {
        assert_eq!(ask(&now, "A.swift", src, word), ["A.swift:1:18 value"], "{word}");
    }
}

#[test]
fn swift_callback_and_local_transfers_are_only_suggestions_even_after_another_hop() {
    use super::support::{describe, file_id, offset_of};
    let src = r#"struct Row { var leaf: Leaf }
struct Leaf { func draw() {} }
struct Other { func draw() {} }
func check(_ f: (Row) -> Void) {}
func run(_ rows: [Row], _ item: Row) {
    let alias = item
    alias.leaf.draw()
    rows.filter { row in row.leaf.draw(); return true }.first?.leaf.draw()
    rows.forEach { $0.leaf.draw() }
    check { arg in arg.leaf.draw() }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let file = file_id(&now, "A.swift");
    for quote in ["alias.leaf.|draw", "row.leaf.|draw", "first?.leaf.|draw", "$0.leaf.|draw", "arg.leaf.|draw"] {
        let mut roles = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, quote));
        let target = roles.find_map(|id| now.likely(file, id));
        assert_eq!(target.map(|r| describe(&now, file, r)).as_deref(), Some("A.swift:2:20 draw"), "{quote}");
    }
    assert!(!everything(&now).iter().any(|line| line.ends_with("Calls A.swift:2:20 draw")));
    let target = declared_in(&now, "A.swift", src, "Leaf { func |draw");
    assert!(references(&now, target, Purpose::Read, 1).sites.is_empty());
}

#[test]
fn swift_matches_literal_constraints_only_inside_the_same_extended_owner() {
    let src = r#"struct Box<T> {}
extension Box { func take() {} }
extension Box where T: Equatable { func take() {} }
extension Box where T: Equatable, T: Hashable { func apply() { take() } }
func outside(_ box: Box<Int>) { box.take() }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |word| ask(&now, "A.swift", src, word);
    assert_eq!(get("apply() { |take"), get("Equatable { func |take"));
    assert_ne!(get("box.|take"), get("Equatable { func |take"));
}

#[test]
fn swift_overloaded_comparisons_do_not_lend_one_operand_to_the_other() {
    let src = r#"enum Left { case warm }
enum Right { case warm }
func compare(_ lhs: Left) -> Bool { lhs == .warm }
func reversed(_ rhs: Right) -> Bool { .warm == rhs }
"#;
    let op = "func == (lhs: Left, rhs: Right) -> Bool { true }\n";
    let member = format!("extension Right {{ static {op} }}\n");
    let mut files = Fixture::new(&[("A.swift", src)]);
    for overload in [None, Some(op), Some(member.as_str()), None] {
        files.edit("Op.swift", overload);
        let now = files.now();
        for (quote, expected) in [("== .|warm", "A.swift:1:18 warm"), (".|warm ==", "A.swift:2:19 warm")] {
            let answer = ask(&now, "A.swift", src, quote);
            if overload.is_none() {
                assert_eq!(answer, [expected]);
            } else {
                assert!(!answer[0].starts_with("A.swift:"), "{answer:?}");
            }
        }
        assert_eq!(everything(&now), everything(&files.fresh()));
    }
}

#[test]
fn swift_an_implicit_catch_error_shadows_the_parameter_but_not_inner_locals() {
    let src = r#"struct Row { func use() {} }
func work(_ error: Row) {
    do { try f() } catch {
        error.use()
        let error = Row()
        error.use()
    }
    do { try f() } catch let other { error.use() }
    error.use()
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert!(get("catch {\n        |error")[0].starts_with("Unresolved"));
    assert!(get("catch {\n        error.|use")[0].starts_with("Unresolved"));
    assert_eq!(get("Row()\n        |error"), ["A.swift:5:13 error"]);
    assert_eq!(get("other { |error"), ["A.swift:2:13 error"]);
    assert_eq!(get("}\n    |error.use()"), ["A.swift:2:13 error"]);
}

#[test]
fn swift_collection_iteration_and_array_literals_can_have_different_elements() {
    use super::support::{describe, file_id, offset_of};
    let src = r#"enum Input { case red; var code: Int { 0 } }
struct Output { let code: Int }
struct Rows: ExpressibleByArrayLiteral, Sequence {
    typealias Element = Output
    init(arrayLiteral items: Input...) {}
}
let rows: Rows = [.red]
for row in rows { print(row.code) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, ".|red"), ["A.swift:1:19 red"]);
    let file = file_id(&now, "A.swift");
    let mut at = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, "row.|code"));
    let target = at.find_map(|id| now.likely(file, id));
    assert_eq!(target.map(|r| describe(&now, file, r)).as_deref(), Some("A.swift:2:21 code"));
}

#[test]
fn swift_a_selected_metatype_remains_a_likely_static_receiver_through_a_guard() {
    use super::support::{describe, file_id, offset_of};
    let src = r#"protocol Command { static var title: String { get } }
func run(_ commands: [Command.Type]) {
    guard let command = commands.last else { return }
    print(command.title, commands.first?.title)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let file = file_id(&now, "A.swift");
    for word in ["command.|title", "first?.|title"] {
        let mut at = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, word));
        let target = at.find_map(|id| now.likely(file, id));
        assert_eq!(target.map(|r| describe(&now, file, r)).as_deref(), Some("A.swift:1:31 title"), "{word}");
    }
}

#[test]
fn swift_nested_element_extensions_and_catch_casts_keep_the_written_type() {
    let src = r#"struct Outer { enum Element: Error { case failed } }
extension Outer.Element { func explain() {} }
func run(_ value: Outer.Element) {
    value.explain()
    do { throw value } catch let e as Outer.Element {
        switch e { case .failed: e.explain() }
    } catch { return }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["value.|explain", "e.|explain"] {
        assert_eq!(ask(&now, "A.swift", src, quote), ["A.swift:2:32 explain"], "{quote}");
    }
    assert_eq!(ask(&now, "A.swift", src, ".|failed"), ["A.swift:1:43 failed"]);
}

#[test]
fn swift_a_concrete_type_does_not_choose_between_inherited_protocol_defaults() {
    let src = r#"protocol Read { associatedtype Item }
extension Read { func take(from key: Int) {} }
extension Read where Item: Equatable { func take(from key: Int) {} }
struct Box<T: Equatable>: Read {
    typealias Item = T
    func run() { self.take(from: 1) }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["self.|take", "take(|from:"] {
        let answer = ask(&now, "A.swift", src, quote);
        assert!(!answer[0].starts_with("A.swift:"), "{quote}: {answer:?}");
    }
    assert!(!everything(&now).iter().any(|line| line.contains("run Calls A.swift:")));
}

#[test]
fn swift_a_metatype_passes_through_a_collection_without_becoming_an_instance() {
    let src = r#"protocol Command { static var title: String { get } }
struct Other { var title: Int }
func run(_ commands: [Command.Type], _ other: Other) {
    for command in commands { print(command.title) }
    print(other.title)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |word| ask(&now, "A.swift", src, word);
    assert_eq!(get("command.|title"), get("static var |title"));
    assert_eq!(get("other.|title"), get("Other { var |title"));
}

#[test]
fn swift_context_uses_the_payload_type_not_its_attributes_or_default() {
    let src = r#"enum Mode { case plain(Int, debug: Bool = false), custom(@Sendable () -> Void) }
struct Box {
    let mode: Mode
    static let normal = Self(mode: .plain(1))
    static let loud = Self(mode: .plain(1, debug: true))
}
func work(_ action: @Sendable () -> Void) -> Mode { .custom(action) }
func _start(by n: Int) {}
func run() { _start(by: 2) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |word| ask(&now, "A.swift", src, word);
    assert_eq!(get(".|plain(1)"), get("case |plain"));
    assert_eq!(get("1, |debug"), get("Int, |debug"));
    assert_eq!(get(".|custom"), get("false), |custom"));
    assert_eq!(get("_start(|by:"), get("_start(|by n"));
}

#[test]
fn swift_switch_projects_dictionary_values_and_tuple_slots() {
    let src = r#"enum Color { case red }
enum Shade { case red }
typealias Colors = [Int: Color]
func compare(_ a: Colors.Value, _ b: Shade) {
    switch (a, b) {
    case (.red, .red): break
    }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |word| ask(&now, "A.swift", src, word);
    assert_eq!(get("(.|red"), get("Color { case |red"));
    assert_eq!(get(", .|red"), get("Shade { case |red"));
}

#[test]
fn swift_parenthesized_negation_does_not_drop_its_operand_or_hide_later_members() {
    let src = "struct Limits { let size: Int; var next: Int { -(size + 1) - size } }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["-(|size", "- |size"] {
        assert_eq!(ask(&now, "A.swift", src, quote), ["A.swift:1:21 size"]);
    }
}

#[test]
fn swift_suggests_static_extensions_of_unlisted_types_but_not_for_a_shadow() {
    use super::support::{describe, file_id, offset_of};
    let src = "func test() { Platform.run() }\nfunc unknown(_ Platform: Any) { Platform.run() }\nfunc conditional() { Platform.debug() }\n";
    let extensions = "extension Platform { static func run() {} }\n#if DEBUG\nextension Platform { static func debug() {} }\n#endif\n";
    let now = Fixture::new(&[("A.swift", src), ("Ext.swift", extensions)]).now();
    let file = file_id(&now, "A.swift");
    let likely = |quote| {
        let mut roles = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, quote));
        roles.find_map(|id| now.likely(file, id)).map(|r| describe(&now, file, r))
    };
    assert_eq!(likely("test() { Platform.|run").as_deref(), Some("Ext.swift:1:34 run"));
    assert_eq!(likely("Any) { Platform.|run"), None);
    assert_eq!(likely("Platform.|debug"), None);
}

#[test]
fn swift_projections_require_a_wrapper_and_never_replace_a_written_binding() {
    use super::support::{describe, file_id, offset_of};
    let src = r#"@propertyWrapper struct Field { var wrappedValue: Int; var projectedValue: Int { wrappedValue } }
struct Record {
    @Field var size: Int
    var count: Int
    func test() { print($size, _size.wrappedValue, _count); let _size = 0; print(_size) }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let file = file_id(&now, "A.swift");
    let likely = |quote| {
        let mut roles = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, quote));
        roles.find_map(|id| now.likely(file, id)).map(|r| describe(&now, file, r))
    };
    for quote in ["|$size", "|_size."] {
        assert_eq!(likely(quote).as_deref(), Some("A.swift:3:16 size"), "{quote}");
    }
    assert_eq!(likely(".|wrappedValue").as_deref(), Some("A.swift:1:37 wrappedValue"));
    assert_eq!(likely("|_count"), None);
    assert_eq!(ask(&now, "A.swift", src, "print(|_size"), ask(&now, "A.swift", src, "let |_size"));
}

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
