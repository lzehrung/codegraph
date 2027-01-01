//! Swift names as seen by navigation, lists, and calls.

use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, Fixture};
use crate::engine::answers::{references, rename_references, Purpose};

#[test]
fn swift_overload_inherited_calls_labels_and_function_values_share_a_choice() {
    let parent = "class A { func f(x: Int) -> Int { x } }\n";
    let src = r#"class B: A { func f(x: String) -> Int { x.count } }
func run(_ b: B, _ n: Int) -> Int {
    let g: (Int) -> Int = b.f
    return b.f(x: 4) + b.f(x: n) + g(2)
}
func other(_ b: B) -> Int { b.f(x: "ab") }
"#;
    let now = Fixture::new(&[("A.swift", parent), ("B.swift", src)]).now();
    let get = |quote| ask(&now, "B.swift", src, quote);
    for quote in ["= b.|f", "b.|f(x: 4", "b.|f(x: n"] {
        assert_eq!(get(quote), ask(&now, "A.swift", parent, "func |f"), "{quote}");
    }
    assert_eq!(get("b.f(|x: 4"), ask(&now, "A.swift", parent, "f(|x:"));
    assert_eq!(get("b.f(|x: \""), get("f(|x: String"));
    assert_eq!(get("b.|f(x: \""), get("func |f"));
    let edges = everything(&now);
    assert!(edges.iter().any(|edge| edge.contains("run Calls A.swift:1:16 f")));
    assert!(!edges.iter().any(|edge| edge.contains("run Calls B.swift:1:")));
    for (file, source, count) in [("A.swift", parent, 3), ("B.swift", src, 1)] {
        let list = references(&now, declared_in(&now, file, source, "func |f"), Purpose::Read, 1);
        assert_eq!(list.sites.len(), count, "{file}");
    }
}

#[test]
fn swift_overload_retains_the_base_but_not_an_overridden_signature() {
    let src = r#"class A { func run(_ x: Int) {}; func run(_ x: String) {} }
class B: A { override func run(_ x: String) {} }
class C: B { func run(_ x: Bool) {} }
func call(_ c: C) { c.run(1); c.run("s"); c.run(true) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    for (call, decl) in [("c.|run(1", "func |run(_ x: Int"), ("c.|run(\"", "override func |run"), ("c.|run(true", "func |run(_ x: Bool")] {
        assert_eq!(get(call), get(decl), "{call}");
    }
}

#[test]
fn swift_overload_open_argument_keeps_both_methods_and_labels_open() {
    let src = "class A { func read(value: Int) {} }\nclass B: A { func read(value: String) {} }\nfunc run(_ b: B) { b.read(value: missing()) }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["func |read(value: Int", "func |read(value: String", "read(|value: Int", "read(|value: String"] {
        let target = declared_in(&now, "A.swift", src, quote);
        let list = references(&now, target, Purpose::Read, 1);
        assert!(!list.is_complete(), "{quote}");
    }
    assert!(!everything(&now).iter().any(|edge| edge.contains("run Calls") && edge.ends_with(" read")));
}

#[test]
fn swift_overload_protocol_extension_competes_with_concrete_methods() {
    let src = r#"protocol P {}
extension P { func f(_ value: Int) {} }
struct S: P { func f(_ value: String) {} }
func run(_ s: S) { s.f(3); s.f("abc") }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("s.|f(3"), get("func |f(_ value: Int"));
    assert_eq!(get("s.|f(\""), get("func |f(_ value: String"));
}

#[test]
fn swift_protocol_requirements_and_implementations_match_self_in_the_receiver() {
    let src = r#"protocol Writer {
    static func build(_ value: Self) -> Self
    func write(_ value: String?)
}
extension Writer {
    func write(_ value: String?) { print(value) }
}
protocol Child: Writer {}
extension Child {
    static func build(_ value: Self) -> Self { value }
}
struct Message: Writer {
    static func build(_ value: Message) -> Message { value }
}
func test<T: Child>(_ value: T, _ message: Message) {
    _ = T.build(value)
    value.write("a")
    _ = Message.build(message)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("T.|build"), get("static func |build(_ value: Self) -> Self\n"));
    assert_eq!(get("value.|write"), get("func |write(_ value: String?)\n"));
    assert_eq!(get("Message.|build"), get("func |build(_ value: Message"));
}

#[test]
fn swift_overload_extension_files_do_not_prefer_the_callers_file() {
    let lib = "extension String { func paint(_ n: Int) {} }\n";
    let app = r#"extension String {
    func paint(_ s: String) {}
    func run() { paint(3); self.paint("hi") }
}
"#;
    let now = Fixture::new(&[("Lib.swift", lib), ("App.swift", app)]).now();
    let get = |quote| ask(&now, "App.swift", app, quote);
    assert_eq!(get("{ |paint(3"), ask(&now, "Lib.swift", lib, "func |paint"));
    assert_eq!(get("self.|paint"), get("func |paint"));
}

#[test]
fn swift_overload_extensions_respect_imports_and_access() {
    let lib = "public extension String { func paint(_ n: Int) {} }\n";
    let app = "import Lib\nextension String { func paint(_ s: String) {}; func run() { paint(3) } }\n";
    let files = [("Sources/Lib/A.swift", lib), ("Sources/App/B.swift", app), ("Sources/Other/A.swift", lib),
        ("Sources/App/C.swift", "extension String { fileprivate func paint(_ n: Int) {} }")];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, files[1].0, app, "{ |paint(3"), ask(&now, files[0].0, lib, "func |paint"));
}

#[test]
fn swift_local_overloads_and_inherited_methods_win_only_their_calls() {
    let src = r#"protocol Routed {}
extension Routed { func all(_ path: String) -> [Int] { [] } }
struct Routes: Routed {
    var all: [Int] { [] }
    func run() { print(all); print(self.all("x")) }
}
func local() {
    func send(to value: Int) {}
    func send(_ value: Int) {}
    send(to: 0); send(1)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (quote, expected) in [
        ("print(|all)", "var |all"),
        ("self.|all", "func |all"),
        ("    |send(to", "func |send(to"),
        ("; |send(1)", "func |send(_"),
    ] {
        assert_eq!(ask(&now, "A.swift", src, quote), ask(&now, "A.swift", src, expected), "{quote}");
        let list = references(&now, declared_in(&now, "A.swift", src, expected), Purpose::Read, 1);
        assert_eq!(list.sites.len(), 1, "{quote}");
    }
}

#[test]
fn swift_capture_initializers_read_outer_names_and_guard_labels_are_not_locals() {
    let src = r#"enum Item { case card(title: Int) }
func run(_ title: Int, _ item: Item, _ x: Item) {
    guard case .card(title: let t) = item else { return }
    _ = { [x, y = x] in print(x, y) }
    print(title, t)
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "y = |x"), ask(&now, "A.swift", src, "_ |x:"));
    assert_eq!(ask(&now, "A.swift", src, "print(|x"), ["A.swift:4:12 x"]);
    let rename = rename_references(&now, declared_in(&now, "A.swift", src, "_ |title"), "caption", 1);
    assert_eq!(super::support::listed_as(&now, &rename), ["A.swift:5:11 title"]);
}

#[test]
fn swift_self_constraints_apply_only_inside_the_extension_that_wrote_them() {
    let src = r#"protocol Base {}
protocol Q { func needed() }
protocol R { func other() }
extension Base where Self: Q & R { func f() { needed(); other() } }
extension Base { func g() { needed() } }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "f() { |needed"), ["A.swift:2:19 needed"]);
    assert_eq!(ask(&now, "A.swift", src, "; |other"), ["A.swift:3:19 other"]);
    assert!(!ask(&now, "A.swift", src, "g() { |needed")[0].starts_with("A.swift:"));
}

#[test]
fn swift_memberwise_labels_belong_to_the_field_also_with_explicit_init() {
    let src = "struct Point { var x: Int }\nlet a: Point = .init(x: 0)\nlet b = Point.init(x: 1)\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in [".init(|x: 0", ".init(|x: 1"] {
        assert_eq!(ask(&now, "A.swift", src, quote), ["A.swift:1:20 x"]);
    }
    let edits = rename_references(&now, declared_in(&now, "A.swift", src, "var |x"), "left", 1);
    assert_eq!(edits.sites.len(), 2);
}

#[test]
fn swift_an_optional_closure_accepts_a_trailing_closure_but_a_tuple_does_not() {
    let src = r#"func add(done: (() -> Int)? = nil) -> Int { done?() ?? 1 }
func add(pair: (() -> Int, Int)) -> Int { pair.1 }
func run() -> Int { add { 3 } }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("{ |add {"), get("func |add(done"));
    let edges = everything(&now);
    assert!(edges.iter().any(|line| line.contains("run Calls A.swift:1:6 add")));
    assert!(!edges.iter().any(|line| line.contains("run Calls A.swift:2:6 add")));
}

#[test]
fn swift_calls_function_properties_but_not_a_string() {
    let src = r#"struct Box {
    static let text = "text"
    static let draw: (Int) -> Int = { $0 }
    static var close = { (x: Int) in x }
}
func run() { _ = Box.text(); _ = Box.draw(1); _ = Box.close(1) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let edges = everything(&now);
    for (word, expected) in [("draw", true), ("close", true), ("text", false)] {
        assert_eq!(edges.iter().any(|line| line.contains("run Calls") && line.ends_with(word)), expected);
    }
}

#[test]
fn swift_defaults_read_the_outer_scope_before_binding_parameters() {
    let src = r#"let size = 3
func render(size: Int = size, copy: Int = size) -> Int { size + copy }
struct Card {
    static let size = 4
    let size: Int
    init(size: Int = size) { self.size = size }
    func run(size: Int = size, make: () -> Int = { size }) -> Int { size + make() }
}
func outer(_ count: Int) {
    func inner(count: Int = count) { print(count) }
    inner()
}
"#;
    let now = Fixture::new(&[("Main.swift", src)]).now();
    let get = |quote| ask(&now, "Main.swift", src, quote);
    for quote in ["render(size: Int = |size", "copy: Int = |size"] {
        assert_eq!(get(quote), get("let |size = 3"), "{quote}");
    }
    for quote in ["init(size: Int = |size", "run(size: Int = |size", "Int = { |size"] {
        assert_eq!(get(quote), get("static let |size"), "{quote}");
    }
    assert_eq!(get("count: Int = |count"), get("outer(_ |count"));
    assert_eq!(get("print(|count"), get("inner(|count"));
    assert_eq!(get("self.size = |size"), get("init(|size"));
    assert_eq!(get("|size + copy"), get("render(|size"));
    for (quote, sites) in [("let |size = 3", 2), ("static let |size", 3), ("render(|size", 1)] {
        let target = declared_in(&now, "Main.swift", src, quote);
        assert_eq!(references(&now, target, Purpose::Read, 1).sites.len(), sites, "{quote}");
    }
}

#[test]
fn swift_defaults_and_arguments_rename_only_their_own_tokens() {
    let src = "let size = 3\nfunc render(size: Int = size) -> Int { size }\nprint(render(size: size))\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (quote, expected) in [
        ("let |size", ["A.swift:2:25 size", "A.swift:3:20 size"]),
        ("render(|size", ["A.swift:2:40 size", "A.swift:3:14 size"]),
    ] {
        let edits = rename_references(&now, declared_in(&now, "A.swift", src, quote), "amount", 1);
        assert!(edits.is_complete() && edits.obstacles.is_empty(), "{quote}");
        assert_eq!(super::support::listed_as(&now, &edits), expected);
    }
}

#[test]
fn swift_defaults_can_use_type_parameters_but_not_parameters_with_the_same_name() {
    let src = r#"let count = 3
func save<T>(_ value: T, count: Int = count, type: T.Type = T.self) { print(value, count) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("= |T.self"), get("save<|T"));
    assert_eq!(get("= |count"), get("let |count"));
    assert_eq!(get("value, |count"), get("|count: Int"));
}

#[test]
fn swift_a_joint_parameter_and_its_labels_move_but_other_labels_do_not() {
    let lib = "func send(size: Int) -> Int { size }\nfunc next(size n: Int) -> Int { n }\n";
    let app = "let size = send(size: next(size: 2))\n";
    let now = Fixture::new(&[("Lib.swift", lib), ("App.swift", app)]).now();
    let at = |quote| declared_in(&now, "Lib.swift", lib, quote);
    for (quote, want) in [
        ("send(|size", vec!["App.swift:1:17 size", "Lib.swift:1:31 size"]),
        ("next(|size", vec!["App.swift:1:28 size"]),
        ("size |n:", vec!["Lib.swift:2:33 n"]),
    ] {
        let edits = rename_references(&now, at(quote), "amount", 1);
        let mut got = super::support::listed_as(&now, &edits);
        got.sort();
        assert_eq!(got, want);
    }
}

#[test]
fn swift_rename_alone_links_a_requirement_with_its_default_and_witness() {
    let api = "protocol Job { func work(size: Int) }\n";
    let body = "extension Job { func work(size: Int) {} }\n";
    let item = "struct Card: Job { func work(size: Int) {} }\n";
    let calls = "func run(_ anyJob: Job, _ card: Card) { anyJob.work(size: 1); card.work(size: 2) }\n";
    let now = Fixture::new(&[("API.swift", api), ("Body.swift", body), ("Item.swift", item), ("Use.swift", calls)]).now();
    for (quote, new_name) in [("func |work", "send"), ("work(|size", "count")] {
        for (file, source, uses) in [("API.swift", api, 1), ("Body.swift", body, 0), ("Item.swift", item, 1)] {
            let target = declared_in(&now, file, source, quote);
            let list = references(&now, target, Purpose::Read, 1);
            assert_eq!(list.sites.len(), uses);
            let edits = rename_references(&now, target, new_name, 1);
            assert!(edits.doubts.is_empty() && edits.obstacles.is_empty(), "{:?}", super::support::listed_as(&now, &edits));
            assert_eq!(edits.twins.len(), 2);
            assert_eq!(edits.sites.len(), 2);
        }
    }
}

#[test]
fn swift_explicit_self_captures_bind_reads_in_their_own_body() {
    let src = "class C { func run() {\n_ = { [unowned self] in\n_ = self\n_ = { [self] in self }\n}\n} }\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    assert_eq!(ask(&now, "A.swift", src, "_ = |self"), ["A.swift:2:16 self"]);
    assert_eq!(ask(&now, "A.swift", src, "[self] in |self"), ["A.swift:4:8 self"]);
    let first = declared_in(&now, "A.swift", src, "unowned |self");
    assert!(!references(&now, first, Purpose::Rename, 1).is_complete());
}

#[test]
fn swift_conformers_share_only_members_of_their_contract() {
    let src = r#"protocol Tag {}
protocol Job { func run() }
struct A: Job, Tag { func run() {} }
struct B: Tag { func run() {} }
func test(_ a: A, _ b: B) { a.run(); b.run() }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let job = declared_in(&now, "A.swift", src, "Job { func |run");
    let list = rename_references(&now, job, "start", 1);
    assert_eq!(list.twins.len(), 1);
    assert_eq!(super::support::listed_as(&now, &list), ["A.swift:5:31 run"]);
}

#[test]
fn swift_macro_and_operator_declarations_cannot_be_renamed_as_functions() {
    let src = "macro stringify(_ value: Int) = #externalMacro(module: \"M\", type: \"T\")\ninfix operator **\n";
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["macro |stringify", "operator |**"] {
        let target = declared_in(&now, "A.swift", src, quote);
        let list = rename_references(&now, target, "run", 1);
        assert!(!list.doubts.is_empty() || !list.obstacles.is_empty());
    }
}

#[test]
fn swift_a_label_in_another_file_uses_that_files_scope() {
    let api = "protocol Job { func work(size: Int) }\nfunc test(_ job: Job) { job.work(size: 1) }\n";
    let body = "struct A { func b() {} }\nstruct B: Job { func work(size: Int) { print(size) } }\n";
    let now = Fixture::new(&[("API.swift", api), ("Body.swift", body)]).now();
    let target = declared_in(&now, "API.swift", api, "work(|size");
    let edits = rename_references(&now, target, "amount", 1);
    assert!(edits.doubts.is_empty() && edits.obstacles.is_empty());
    assert_eq!(edits.sites.len(), 2);
    assert_eq!(edits.twins.len(), 1);
}

#[test]
fn swift_calls_within_extensions_of_one_external_owner() {
    let lib = "extension Collection { func indexed() {} }\n";
    let app = "extension Collection where Element: Equatable { func a() { self.indexed() } }\n";
    let other = "extension Stream.Collection { func indexed() {} }\n";
    let mut files = Fixture::new(&[("Lib.swift", lib), ("App.swift", app), ("Other.swift", other)]);
    let edges = |files: &mut Fixture| everything(&files.now()).iter().any(|line| line.contains("Calls Lib.swift:1:29 indexed"));
    assert!(edges(&mut files));
    files.edit("Other.swift", Some("extension Collection where Element: Custom { func indexed() {} }\n"));
    assert!(!edges(&mut files));
}

#[test]
fn swift_implicit_contracts_and_derived_names_are_not_free_to_change() {
    let src = r#"@resultBuilder struct Text { static func buildBlock(_ value: Int) -> Int { value } }
struct Card: Codable { var title: String }
enum Mode: String { case fast, slow = "S" }
struct Worker { func callAsFunction() {} }
struct Iterator: Remote { func step() {} }
class Base { func open() {} }
class Child: Base { override func open() {} }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let rename = |quote| rename_references(&now, declared_in(&now, "A.swift", src, quote), "changed", 1);
    for quote in ["buildBlock", "title", "fast", "callAsFunction", "step"] {
        let list = rename(quote);
        assert!(!list.obstacles.is_empty() || !list.doubts.is_empty(), "{quote}");
    }
    let pair = rename("Base { func |open");
    assert_eq!(pair.twins.len(), 1);
    assert!(pair.obstacles.is_empty());
}

#[test]
fn swift_tuple_and_pattern_labels_do_not_declare_or_use_an_ordinary_name() {
    let src = r#"enum Mode { case active(next: Int) }
func take(_ mode: Mode, _ width: Int) -> (width: Int, height: Int) {
    switch mode {
    case let .active(next: height): return (width: width, height: height)
    }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let edits = rename_references(&now, declared_in(&now, "A.swift", src, "_ |width"), "count", 1);
    assert_eq!(edits.sites.len(), 1);
    assert!(edits.is_complete());
    for quote in ["active(|next: height", "return (|width", "width, |height:"] {
        assert!(!ask(&now, "A.swift", src, quote).iter().any(|where_| where_.starts_with("A.swift:")));
    }
}

#[test]
fn swift_inseparable_words_and_repeated_pattern_bindings_are_not_closed_lists() {
    let src = r#"func product(_ a: Int, _ b: Int) -> Int { a*b }
enum Choice { case left(Int), right(Int) }
func read(_ c: Choice) -> Int {
    switch c {
    case .left(let value), .right(let value): return value
    }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["_ |a:", "_ |b:", "left(let |value", "right(let |value"] {
        let at = declared_in(&now, "A.swift", src, quote);
        let list = references(&now, at, Purpose::Read, 1);
        assert!(!list.is_complete() || !list.sites.is_empty(), "{quote}");
    }
}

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
fn swift_overload_conditional_members_never_win_by_comparing_where_text() {
    let src = r#"protocol Base {}
protocol Child: Base {}
struct Box<T> { func paint() {} }
extension Box where T: Base {
    func paint() {}
    func wash() {}
    func copy<U>(_ other: Box<U>) { other.wash(); self.wash() }
}
extension Box where T: Child { func draw() { paint(); wash() } }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for quote in ["Box<T> { func |paint", "T: Base {\n    func |paint"] {
        let target = declared_in(&now, "A.swift", src, quote);
        assert!(!references(&now, target, Purpose::Read, 1).is_complete(), "{quote}");
        assert!(!rename_references(&now, target, "write", 1).is_complete(), "{quote}");
    }
    let edges = everything(&now);
    assert!(!edges.iter().any(|edge| edge.contains("draw Calls") && edge.ends_with(" paint")));
    assert!(edges.iter().any(|edge| edge.contains("draw Calls") && edge.ends_with(" wash")));
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("self.|wash"), get("func |wash"));
    assert_ne!(get("other.|wash"), get("func |wash"));
}

#[test]
fn swift_a_protocol_requirement_and_default_share_an_optional_alias() {
    let src = r#"struct Request { typealias Data = [Int: String] }
protocol Client { func send(_ value: Request.Data?) }
extension Client { func send(_ value: Request.Data?) {} }
func run(_ client: any Client) { client.send(nil) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("client.|send"), get("protocol Client { func |send"));
    let edges = everything(&now);
    assert!(edges.iter().any(|edge| edge.contains("run Calls A.swift:2:") && edge.ends_with(" send")));
    assert!(!edges.iter().any(|edge| edge.contains("run Calls A.swift:3:") && edge.ends_with(" send")));
}

#[test]
fn swift_conditional_overloads_suggest_the_result_the_caller_returns() {
    use super::support::{describe, file_id, offset_of};
    let src = r#"protocol Tag {}
struct Box<T> { func read(_ key: Int) -> T? { nil } }
extension Box where T: Tag { func read(_ key: Int) -> T { fatalError() } }
extension Box where T: Tag, T: Hashable {
    func run() -> T { return read(1) }
}
extension Box where T: Hashable {
    func attempt() -> T? { return read(2) }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let file = file_id(&now, "A.swift");
    for (quote, target) in [("return |read(1", "Tag { func |read"), ("return |read(2", "Box<T> { func |read")] {
        let mut roles = now.facts(file).unwrap().uses_at(offset_of("A.swift", src, quote));
        let likely = roles.find_map(|id| now.likely(file, id)).unwrap();
        assert_eq!(ask(&now, "A.swift", src, target), [describe(&now, file, likely)]);
    }
    assert!(!everything(&now).iter().any(|edge| edge.contains(" Calls ") && edge.ends_with(" read")));
}

#[test]
fn swift_a_different_optional_or_generic_argument_does_not_override_a_base_method() {
    let src = r#"struct Box<T> {}
class Parent { func read(_ x: Int) {}; func put(_ x: Box<Int>) {} }
class Child: Parent { func read(_ x: Int?) {}; func put(_ x: Box<String>) {} }
func run(_ c: Child, _ box: Box<Int>) { c.read(3); c.put(box) }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("c.|read"), get("Parent { func |read"));
    assert_eq!(get("c.|put"), get("func |put(_ x: Box<Int>"));
}

#[test]
fn swift_conditional_rivals_are_suggestions_even_with_the_same_written_constraint() {
    let src = r#"struct Box<T> {}
extension Box { func take() {} }
extension Box where T: Equatable { func take() {} }
extension Box where T: Equatable, T: Hashable { func apply() { take() } }
func outside(_ box: Box<Int>) { box.take() }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |word| ask(&now, "A.swift", src, word);
    for quote in ["apply() { |take", "box.|take"] {
        assert!(get(quote)[0].starts_with("one of "));
    }
    assert!(!everything(&now).iter().any(|edge| edge.ends_with(" take") && edge.contains(" Calls ")));
}

#[test]
fn swift_same_generic_operands_preserve_the_context_of_other_comparisons() {
    let src = "enum Mode { case quick }\nfunc test(_ mode: Mode) -> Bool { mode == .quick }\n";
    let tree = "struct Tree<T> { static func == (lhs: Tree<T>, rhs: Tree<T>) -> Bool { true } }\n";
    let now = Fixture::new(&[("Mode.swift", src), ("Tree.swift", tree)]).now();
    assert_eq!(ask(&now, "Mode.swift", src, ".|quick"), ["Mode.swift:1:18 quick"]);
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
fn swift_implicit_locals_have_no_written_target_or_edit() {
    let src = r#"let oldValue = 1
let newValue = 2
let error = 3
struct Box {
    var current = 0 {
        willSet { print(newValue) }
        didSet { print(oldValue); do { try work() } catch { print(error, oldValue) } }
    }
    var score: Int { get { current } set { current = newValue } }
    var other = 0 {
        willSet(next) { print(next, newValue) }
        didSet(last) { print(last, oldValue) }
    }
    var value: Int { get { current } set(amount) { print(amount, newValue) } }
}
print(oldValue, newValue, error)
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    for quote in ["print(|newValue)", "print(|oldValue)", "print(|error,", "print(error, |oldValue", "current = |newValue"] {
        assert_eq!(get(quote), ["NotAReference"], "{quote}");
    }
    for (quote, decl) in [("print(|next", "willSet(|next"), ("print(|last", "didSet(|last"), ("print(|amount", "set(|amount"),
        ("next, |newValue", "let |newValue"), ("last, |oldValue", "let |oldValue"), ("amount, |newValue", "let |newValue")] {
        assert_eq!(get(quote), get(decl), "{quote}");
    }
    for (quote, count) in [("let |oldValue", 2), ("let |newValue", 3), ("let |error", 1)] {
        let target = declared_in(&now, "A.swift", src, quote);
        for list in [references(&now, target, Purpose::Read, 1), rename_references(&now, target, "changed", 1)] {
            assert_eq!(list.sites.len(), count, "{quote}");
            assert!(list.is_complete() && list.obstacles.is_empty(), "{quote}");
        }
    }
}

#[test]
fn swift_implicit_locals_hide_members_but_not_qualified_or_nested_locals() {
    let src = r#"struct Box {
    var oldValue = 1
    var size = 0 { didSet {
        print(oldValue, self.oldValue)
        let oldValue = 2
        print(oldValue)
    } }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("print(|oldValue,"), ["NotAReference"]);
    assert_eq!(get("self.|oldValue"), get("var |oldValue"));
    assert_eq!(get("print(|oldValue)"), get("let |oldValue"));
}

#[test]
fn swift_implicit_locals_block_a_rename_that_would_capture_a_use() {
    let src = r#"let size = 1
var current = 0 {
    willSet { print(size) }
    didSet { print(size) }
}
func run(_ code: Int) { do { try work() } catch { print(code) } }
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    for (quote, name) in [("let |size", "oldValue"), ("let |size", "newValue"), ("_ |code", "error")] {
        let target = declared_in(&now, "A.swift", src, quote);
        assert!(!rename_references(&now, target, name, 1).obstacles.is_empty(), "{name}");
        assert!(rename_references(&now, target, "fresh", 1).obstacles.is_empty(), "{name}");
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
    assert_eq!(get("catch {\n        |error"), ["NotAReference"]);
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
        assert_eq!(ask(&now, "A.swift", src, quote), ["A.swift:3:16 size"], "{quote}");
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
                assert!(list.is_complete(), "{:?}", super::support::listed_as(&now, &list));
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
fn swift_overload_static_and_instance_members_follow_the_enclosing_member() {
    let src = r#"struct Card {
    static let size = 1
    let size = 2
    static func display() -> Int { size }
    func render() -> Int { size }
}
extension Card {
    static var width: Int { size }
    var height: Int { size }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    for quote in ["display() -> Int { |size", "width: Int { |size"] {
        assert_eq!(get(quote), get("static let |size"), "{quote}");
    }
    for quote in ["render() -> Int { |size", "height: Int { |size"] {
        assert_eq!(get(quote), get("let |size = 2"), "{quote}");
    }
}

#[test]
fn swift_a_nested_type_sees_outer_static_members_but_has_no_outer_instance() {
    let src = r#"struct Outer {
    static func paint() {}
    func paint() {}
    struct Inner { func run() { paint() } }
}
extension Outer {
    static func draw() {}
    struct Child { func run() { draw() } }
}
"#;
    let now = Fixture::new(&[("A.swift", src)]).now();
    let get = |quote| ask(&now, "A.swift", src, quote);
    assert_eq!(get("{ |paint()"), get("static func |paint"));
    assert_eq!(get("{ |draw()"), get("static func |draw"));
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
