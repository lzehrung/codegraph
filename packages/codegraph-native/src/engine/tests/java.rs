//! Java names in order, and what a missing file changes.
use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, listed_as, Fixture};
use crate::engine::answers::{references, rename_references, Purpose};

fn check(files: &[(&str, &str)], source: &str, sites: &[(&str, &str)]) {
    let files: Vec<_> = files.iter().copied().chain([("Use.java", source)]).collect();
    let g = Fixture::new(&files).now();
    for &(at, wanted) in sites {
        let found = ask(&g, "Use.java", source, at);
        if wanted == "External" {
            assert_eq!(found, ["External"], "{at}");
        } else if wanted.is_empty() {
            assert!(
                matches!(&found[..],[one] if ["Unresolved(", "Ambiguous(", "one of "].iter().any(|open| one.starts_with(open))),
                "{at}: {found:?}"
            );
        } else {
            let (file, quote) = wanted.split_once(':').unwrap_or(("Use.java", wanted));
            let (_, text) = files.iter().find(|(p, _)| *p == file).unwrap();
            let expected = ask(&g, file, text, quote);
            assert!(expected[0].starts_with(file), "{wanted}: {expected:?}");
            assert_eq!(found[0], expected[0], "{at}");
        }
    }
}
#[test]
fn static_contexts_cannot_take_an_instance_or_an_inherited_interface_method() {
    let text = "interface A { static void start(){} } interface B extends A {} class Outer { int n; static int x; void run(){} static void test(){ run(); A.start(); B.start(); } static class Nested { int f(){ return n + x; } } class Inner { int g(){ return n; } } }";
    check(
        &[],
        text,
        &[
            ("test(){ |run", ""),
            ("A.|start", "void |start"),
            ("B.|start", ""),
            ("return |n +", ""),
            ("n + |x", "int |x"),
            ("g(){ return |n", "int |n"),
        ],
    );
}
#[test]
fn imported_names_from_a_static_star_include_enum_constants_and_nested_types() {
    let api = "package p; public enum Traffic {
        WAIT, GO;
        public static class Signal {}
        public static int ready() { return 1; }
        public int hidden() { return 0; }
    }";
    let text = "import static p.Traffic.*;
class Use { Signal s; Object value = GO; int n = ready() + hidden(); }";
    check(&[("Traffic.java", api)], text, &[
        ("{ |Signal", "Traffic.java:class |Signal"), ("= |GO", "Traffic.java:WAIT, |GO"),
        ("= |ready", "Traffic.java:int |ready"), ("+ |hidden", ""),
    ]);
}

#[test]
fn each_accessible_overload_shares_the_static_import_but_not_the_calls() {
    let api = "package p; public class Words {
        public static int pick(int x) { return 1; }
        public static int pick(String x) { return 2; }
        private static int pick(char x) { return 3; }
    }";
    let text = r#"package q;
import static p.Words.pick;
class Use { int run() { return pick(1) + pick("x"); } }"#;
    let g = Fixture::new(&[("Words.java", api), ("Use.java", text)]).now();
    for (formal, call) in [("int", 32), ("String", 42)] {
        let target = declared_in(&g, "Words.java", api, &format!("int |pick({formal}"));
        let read = references(&g, target, Purpose::Read, 1);
        assert_eq!(listed_as(&g, &read)[..read.sites.len()], ["Use.java:2:23 pick".to_string(), format!("Use.java:3:{call} pick")]);
        assert!(!rename_references(&g, target, "choose", 1).obstacles.is_empty());
    }
    let private = declared_in(&g, "Words.java", api, "int |pick(char");
    assert!(references(&g, private, Purpose::Read, 1).sites.is_empty());
}

#[test]
fn a_static_import_does_not_open_a_package_or_a_hidden_field() {
    let api = "package p; public class Box { public static int x; static int y; public int z; }";
    let text = "package q; import static p.Box.*; class Test { int value(){ return x+y+z; } }";
    check(&[("Box.java", api)], text, &[("return |x", "Box.java:int |x"), ("x+|y", ""), ("y+|z", "")]);
}
#[test]
fn the_selector_type_decides_between_a_case_constant_and_an_ordinary_read() {
    let text = "enum Color { RED } class Child { static final int RED=1; Color pick(){return Color.RED;} int f(){return switch (pick()) { case RED -> RED; };} }";
    check(&[], text, &[("case |RED", "Color { |RED"), ("-> |RED", "int |RED")]);
}
#[test]
fn unicode_escapes_keep_a_matching_java_list_open() {
    let text = r"class Box { static void load(){} static void keep(){} void all(){ load(); \u006Coad(); keep(); } }";
    let g = Fixture::new(&[("Box.java", text)]).now();
    for (name, complete) in [("void |load", false), ("void |keep", true)] {
        let target = declared_in(&g, "Box.java", text, name);
        let answer = references(&g, target, Purpose::Read, 1);
        assert_eq!(answer.is_complete(), complete, "{name}");
        assert_eq!(rename_references(&g, target, "fresh", 1).is_complete(), complete, "{name}");
    }
}
#[test]
fn an_unread_base_does_not_erase_outer_members() {
    for base in ["Runnable", "Unknown"] {
        let source = format!(
            "class Screen {{ private static final int LIMIT = 3; int n; private void load(int n) {{}}
void open() {{ new {base}() {{ public void run() {{ load(LIMIT + n); }} }}; }} }}"
        );
        let confidence = if base == "Runnable" { "" } else { "likely" };
        super::likely::check(
            &[("Use.java", &source)],
            &[("run() { |load", confidence, "void |load"), ("load(|LIMIT", confidence, "int |LIMIT"), ("+ |n", confidence, "int |n;")],
        );
        let g = Fixture::new(&[("Use.java", &source)]).now();
        for marker in ["void |load", "int |LIMIT", "int |n;"] {
            let target = declared_in(&g, "Use.java", &source, marker);
            let read = references(&g, target, Purpose::Read, 1);
            assert_eq!(listed_as(&g, &read).len(), 1, "{base}: {marker}");
            assert_eq!(read.is_complete(), base == "Runnable", "{base}: {marker}");
        }
    }
}
#[test]
fn javadoc_labels_must_be_separated_from_the_reference() {
    let text = "class Box { int price(){return 0;}
/** @see #price(); */ void bad(){}
/** @see #price() ; */ void label(){}
/** {@link #price()}; {@link #price();} */ void inline(){}
/** {@link #price(
 * )} */ void continued(){}
}";
    let g = Fixture::new(&[("Box.java", text)]).now();
    let target = declared_in(&g, "Box.java", text, "int |price");
    let read = references(&g, target, Purpose::Read, 1);
    assert_eq!(listed_as(&g, &read), ["Box.java:3:11 price", "Box.java:4:13 price", "Box.java:5:13 price"]);
}
#[test]
fn method_calls_are_not_confined_by_local_variables_of_the_same_name() {
    let parent = "package p; public class Base { public int score(){ return 1; } }";
    let child = "package p; class Use extends Base { int total(){ int score = score(); return score; } }";
    let g = Fixture::new(&[("Base.java", parent), ("Use.java", child)]).now();
    let target = declared_in(&g, "Base.java", parent, "int |score");
    let method = ask(&g, "Base.java", parent, "int |score");
    assert_eq!(ask(&g, "Use.java", child, "= |score"), method);
    assert_ne!(ask(&g, "Use.java", child, "return |score"), method);
    let read = references(&g, target, Purpose::Read, 1);
    assert!(read.is_complete());
    assert_eq!(listed_as(&g, &read), ["Use.java:1:62 score"]);
    assert_eq!(listed_as(&g, &rename_references(&g, target, "price", 1)), listed_as(&g, &read));
}

#[test]
fn a_statically_imported_type_can_qualify_a_member() {
    let api = "package lib; public class Box { public enum Size { BIG } public static class Cost { public static int value; } }";
    let code = "import static lib.Box.Size; import static lib.Box.Cost; class Use { Size big = Size.BIG; int n = Cost.value; int f(int Cost) { return Cost; } }";
    check(
        &[("Box.java", api)],
        code,
        &[
            ("= |Size.BIG", "Box.java:enum |Size"),
            ("= |Cost.value", "Box.java:class |Cost"),
            ("return |Cost", "int |Cost)"),
        ],
    );
    let g = Fixture::new(&[("Box.java", api), ("Use.java", code)]).now();
    for (token, count) in [("enum |Size", 3), ("class |Cost", 2)] {
        let target = declared_in(&g, "Box.java", api, token);
        let read = references(&g, target, Purpose::Read, 1);
        assert!(read.is_complete(), "{:?}", listed_as(&g, &read));
        assert_eq!(read.sites.len(), count, "{:?}", listed_as(&g, &read));
        assert_eq!(listed_as(&g, &rename_references(&g, target, "NewType", 1)), listed_as(&g, &read));
    }
}

#[test]
fn identifier_ignorable_characters_do_not_create_another_type() {
    check(
        &[("A.java", "package lib; class A\u{200c} {}")],
        "package lib; class Use { A field; }",
        &[("|A field", "A.java:class |A")],
    );
}

#[test]
fn a_qualified_doc_link_names_only_the_last_type_and_not_the_argument_list() {
    let text = "class Outer { static class Child {} }
/** See {@link Outer.Child#f(Outer)}. */
// formatter:off
class Use { Outer.Child child; }";
    check(
        &[],
        text,
        &[("link |Outer", ""), (".|Child#", "class |Child"), ("f(|Outer", ""), (".|Child child", "class |Child")],
    );
}

#[test]
fn a_single_import_wins_then_the_package_then_imports_on_demand() {
    let files = [
        ("A.java", "package first; public class A { public static class Item {} }"),
        ("B.java", "package second; public class A {} class Item {} class B {}"),
        ("C.java", "package here; class A {} class B {}"),
    ];
    check(
        &files,
        "package here; import second.*; import first.A; import static first.A.Item;
class Use { A a; B b; Item i; A.Item j; second.A k; }",
        &[
            ("first.|A;", "A.java:class |A"),
            ("|A a", "A.java:class |A"),
            ("|B b", "C.java:class |B"),
            ("|Item i", "A.java:class |Item"),
            ("A.|Item j", "A.java:class |Item"),
            ("second.|A k", "B.java:class |A"),
        ],
    );
    check(&files, "package here; import missing.A; class Use { A a; }", &[("|A a", "External")]);
    check(&files, "import first.*; import second.*; class Use { A a; B b; }", &[("|A a", ""), ("|B b", "")]);
}

#[test]
fn types_and_values_have_distinct_scopes_and_methods_are_not_locals() {
    let text = "class T {} class Use<T> { T first; <T> T id(T T) { T copy = T; return copy; }
void go(){ class T {} T t = new T(); t.run(); run(); int run = 0; use(run); } T last; }";
    check(
        &[],
        text,
        &[
            ("|T first", "Use<|T"),
            ("|T id", " <|T> T id"),
            ("|T copy", " <|T> T id"),
            ("= |T;", "id(T |T"),
            ("return |copy", "T |copy"),
            ("|T t =", "go(){ class |T"),
            ("new |T", "go(){ class |T"),
            ("|T last", "Use<|T"),
            ("t.|run", ""),
            ("; |run();", ""),
            ("use(|run)", "int |run"),
        ],
    );
}

#[test]
fn patterns_resources_loops_and_lambdas_only_bind_their_own_bodies() {
    let source = "class Use { void f(Object o, String[] values) {
if(o instanceof String s && s.isEmpty()) print(s); else print(s);
if(!(o instanceof String name)) return; print(name);
for(String x: values) { task(x, y -> print(y)); } print(x);
try(Resource r = open()) { run(r); } catch(Exception e) { log(e, r); }
switch(o){ case Pair(String z, var v) when ok(z) -> print(v); default -> print(z); }
} } record Pair(String a, String b) {}";
    check(
        &[],
        source,
        &[
            ("&& |s", "String |s"),
            ("print(|s)", "String |s"),
            ("else print(|s)", ""),
            ("print(|name)", "String |name"),
            ("task(|x", "String |x"),
            ("print(|y)", "|y ->"),
            ("print(|x)", ""),
            ("run(|r)", "Resource |r"),
            ("log(|e", "Exception |e"),
            ("e, |r)", ""),
            ("ok(|z", "String |z"),
            ("print(|v)", "var |v"),
            ("default -> print(|z)", ""),
        ],
    );
}

#[test]
fn everyday_suppliers_and_both_matching_branches_provide_the_value_type() {
    let source = "import java.util.function.Supplier;
class T { int hit(){return 1;} }
class U { int hit(){return 2;} }
class Use { void read(boolean b, Supplier<T> s){
    var a = b ? new T() : new T();
    var mixed = b ? new T() : new U();
    a.hit(); s.get().hit(); mixed.hit();
} }";
    check(&[], source, &[("a.|hit", "int |hit(){return 1"), ("get().|hit", "int |hit(){return 1"), ("mixed.|hit", "")]);
}
#[test]
fn everyday_enum_values_and_anonymous_objects_keep_their_members() {
    let source = "enum State { PAID { int cost(){return 2;} }; int cost(){return 1;} int n; }
interface View { int show(); }
class Use { void test(){
    var s = State.PAID;
    int n = s.n + State.PAID.cost() + State.values()[0].n + State.valueOf(\"PAID\").cost();
    var v = new View() { public int show(){return 3;} int extra; };
    int m = v.show() + v.extra;
} }";
    check(
        &[],
        source,
        &[
            ("s.|n", "int |n;"),
            ("PAID.|cost", "; int |cost"),
            ("[0].|n", "int |n;"),
            ("PAID\").|cost", "; int |cost"),
            ("v.|show", "public int |show"),
            ("v.|extra", "int |extra"),
        ],
    );
}
#[test]
fn records_annotations_enums_and_documented_parameters() {
    let text = "@interface Mark { Class<?> type(); } enum Color { RED, BLUE }
/** @param <V> the value */
@Mark(type=Color.class) record Use<V>(V value) {
Use { require(value); }
/** Returns {@link Color#RED}.
 * @param count how many
 * @see Use
 */
Color get(int count){ return Color.RED; }
}";
    check(
        &[],
        text,
        &[
            ("@|Mark(", "interface |Mark"),
            ("type=|Color", "enum |Color"),
            ("param <|V", "Use<|V"),
            ("require(|value)", "V |value"),
            ("link |Color", "enum |Color"),
            ("Color#|RED", "{ |RED"),
            ("param |count", "int |count"),
            ("see |Use", "record |Use"),
            ("Color.|RED", "{ |RED"),
        ],
    );
}

#[test]
fn an_edit_reopens_only_files_that_asked_for_the_name() {
    let user = "package app; import kit.*; class Use { Later later; }";
    let tool = "package kit; public class Tool {}";
    let mut project = Fixture::new(&[
        ("Use.java", user),
        ("Tool.java", tool),
        ("Other.java", "package app; import kit.*; class Other { Tool t; }"),
    ]);
    compare(&project);
    project.edit("More.java", Some("package kit; class More {}"));
    assert_eq!(project.last.dropped_results, 0);
    compare(&project);
    let later = "package kit; public class Later {}";
    project.edit("More.java", Some(later));
    // The edited file and the reader of Later, but not the reader of Tool.
    assert_eq!(project.last.dropped_results, 2);
    compare(&project);
    assert!(ask(&project.now(), "Use.java", user, "|Later")[0].starts_with("More.java:"));
    project.rename("More.java", "Later.java");
    compare(&project);
    project.edit("Later.java", None);
    compare(&project);
    project.edit("Later.java", Some(later));
    compare(&project);
}

fn compare(p: &Fixture) {
    let want = everything(&p.fresh());
    assert_eq!(everything(&p.now()), want);
    let (restored, stale) = reopen(p, &kept(&p.now()));
    assert!(stale.is_empty());
    assert_eq!(everything(&restored), want);
}
#[test]
fn written_results_receivers_bounds_and_generated_record_accessors() {
    let files=[("Item.java", "package api; public record Item(int id) { public Item next() { return this; } }"),
 ("Base.java", "package data; import api.Item; public class Base<T> { public Item fetched(){ return null; } public T get(){ return null; } public T field; }")];
    let text="package app; import data.Base; import api.Item; class Use<T extends Item> extends Base<Item>{
 Item empty=null;
 Item start(T entry){var current = fetched(); current.next(); empty.next(); this.get().id(); super.field.next(); return entry.next();}
 }";
    check(
        &files,
        text,
        &[
            ("= |fetched", "Base.java:Item |fetched"),
            ("current.|next", "Item.java:Item |next"),
            ("empty.|next", "Item.java:Item |next"),
            ("this.|get", "Base.java:T |get"),
            ("get().|id", "Item.java:int |id"),
            ("super.|field", "Base.java:T |field"),
            ("field.|next", "Item.java:Item |next"),
            ("entry.|next", "Item.java:Item |next"),
        ],
    );
}
#[test]
fn imported_and_outer_members_survive_anonymous_receivers_and_overrides() {
    let files=[("Store.java","package api; public class Store { public static int SIZE; public static Store create(){return null;} public int count(){return 1;} }")];
    let text="package app; import static api.Store.create; import static api.Store.*; interface Tool { default int total(){ return 1; } }
 class Use implements Tool { int sum(){return total();} class Inner { int read(){ var store=create(); return Use.this.sum()+store.count()+SIZE; }}
 Tool newTool(){ return new Tool(){ public int total(){return Tool.super.total()+sum();} }; }}";
    check(
        &files,
        text,
        &[
            ("Store.|create", "Store.java:Store |create"),
            ("return |total", "int |total(){ return 1"),
            ("=|create", "Store.java:Store |create"),
            ("this.|sum", "int |sum"),
            ("store.|count", "Store.java:int |count"),
            ("+|SIZE", "Store.java:int |SIZE"),
            ("super.|total", "int |total(){ return 1"),
            ("+|sum", "int |sum"),
        ],
    );
}
#[test]
fn exact_then_boxed_then_variable_arguments_and_no_guess_between_unknowns() {
    let text = r#"class Use { void take(long n){} void take(Integer boxed){} void take(int... more){} void pick(Integer n){} void pick(int... more){} void read(String name){} void read(Integer id){}
 void test(Integer n){take(1); take(n); take(1,2); pick(3); read("a"); read(missing());} }"#;
    check(
        &[],
        text,
        &[
            ("|take(1);", "|take(long"),
            ("|take(n)", "|take(Integer"),
            ("|take(1,2)", "|take(int..."),
            ("|pick(3)", "|pick(Integer"),
            ("|read(\"a", "|read(String"),
            ("|read(missing", ""),
        ],
    );
}
#[test]
fn streams_take_their_element_from_a_type_not_a_first_value() {
    let text="import java.util.*; class Item { int id; Item next(){return this;} } class Use { void test(List<Item> items, Map<String,Item> byId) {
 for(var item:items){ item.next(); } byId.get(null).next(); items.stream().filter(i->i.id>0).map(x->x.next()).findFirst().get().next();
 items.stream().map(Item::next).forEach(last->last.next()); var guesses=List.of(new Item()); guesses.get(0).next(); } }";
    check(
        &[],
        text,
        &[
            ("item.|next", "Item |next"),
            ("get(null).|next", "Item |next"),
            ("i.|id", "int |id"),
            ("x.|next", "Item |next"),
            ("get().|next", "Item |next"),
            ("Item::|next", "Item |next"),
            ("last.|next", "Item |next"),
            ("get(0).|next", ""),
        ],
    );
}
#[test]
fn a_change_to_a_return_type_or_its_import_reopens_a_chained_call() {
    let code = "package app; import svc.Store; class Use {int f(Store db){return db.get().id;} }";
    let mut project = Fixture::new(&[
        ("A.java", "package a; public class A {public int id;}"),
        ("B.java", "package b; public class A {public int id;}"),
        ("Store.java", "package svc; import a.A; public class Store {public A get(){return null;}}"),
        ("Use.java", code),
    ]);
    for (pkg, file) in [("a", "A.java"), ("b", "B.java")] {
        project.edit(
            "Store.java",
            Some(&format!("package svc; import {pkg}.A; public class Store {{public A get(){{return null;}}}}")),
        );
        assert!(ask(&project.now(), "Use.java", code, "get().|id")[0].starts_with(file));
        compare(&project);
    }
}

#[test]
fn a_null_argument_fits_only_references_and_a_stream_peek_preserves_the_stream() {
    check(
        &[],
        r#"import java.util.List; class Use {
       void pick(char c){} void pick(Character c){}
       void receive(String name){} void receive(Character c){}
       Use next(){return this;}
       void go(List<Use> values){pick(null);pick(Character.valueOf('a'));receive(null);
          values.stream().peek(x -> x.next()).findFirst().get().next();}
    }"#,
        &[
            ("|pick(null)", "|pick(Character"),
            ("|pick(Character.valueOf", "|pick(Character"),
            ("|receive(null)", ""),
            ("x.|next", "Use |next"),
            ("get().|next", "Use |next"),
        ],
    );
}
#[test]
fn an_enum_switch_does_not_choose_the_field_of_the_same_name() {
    check(&[],"enum Mode { LEFT, RIGHT } class Use { int LEFT; int n(Mode mode) { return switch(mode){case LEFT -> 1; case RIGHT -> 0;}; }}",&[("case |LEFT","Mode { |LEFT"),("case |RIGHT",", |RIGHT")]);
}
#[test]
fn a_package_can_start_a_chain_that_includes_a_generic_field() {
    check(&[("Box.java","package tools; public class Box<T> {public T content; public static Box<Box<String>> get(){return null;} public void read(){} }")],"class Use { void test(){ tools.Box.get().content.read(); } }", &[("tools.|Box","Box.java:class |Box"),("Box.|get", "Box.java:>> |get"),("content.|read","Box.java:void |read")]);
}

#[test]
fn platform_overloads_distinguish_text_from_writers_and_readers() {
    let text = r#"import java.io.*; import java.nio.file.Path; class Use {
   void add(CharSequence text,Appendable to){} void add(char c,Appendable to){}
   void parse(Reader source){} void parse(String source){}
   void save(File file){} void save(Path path){}
   void run(Appendable to, char c, File f, StringBuilder text) {
      add(c,to); add(System.lineSeparator(), to); add(text.substring(1),to);
      parse(new StringReader("")); save(f.toPath());
   }
 }"#;
    check(
        &[],
        text,
        &[
            ("|add(c,to)", "|add(char"),
            ("|add(System", "|add(CharSequence"),
            ("|add(text.", "|add(CharSequence"),
            ("|parse(new", "|parse(Reader"),
            ("|save(f.", "|save(Path"),
        ],
    );
}

#[test]
fn a_nested_type_of_another_file_supplies_the_switch_labels() {
    check(
        &[("Box.java", "class Box { enum State { OPEN, CLOSED } Box.State state; }")],
        "class Use {void f(Box b){switch(b.state){case OPEN: break; case CLOSED: break;}}}",
        &[("case |OPEN", "Box.java:{ |OPEN"), ("case |CLOSED", "Box.java:, |CLOSED")],
    );
}

#[test]
fn bare_documentation_members_belong_to_the_type_being_documented() {
    check(
        &[],
        "/** See {@link #count()}. */ class Use { /** Read {@link #value}. */ int count(){return value;} int value; }",
        &[("#|count", "int |count"), ("#|value", "int |value")],
    );
}

#[test]
fn wildcard_arguments_do_not_hide_a_java_override() {
    let base = "package node; import java.util.function.Consumer; public class Node { public Node visit(Consumer<? super Node> action) { return this; } }";
    let element = "package node; import java.util.function.Consumer; public class Element extends Node { @Override public Element visit(Consumer<? super Node> action) { return this; } public String text() { return null; } public void text(String value) {} }";
    let doc = "package node; public class Document extends Element {}";
    let call = "import node.*; class Use { void test(Document doc) { doc.visit(n -> { keep(n); }); doc.visit(n -> keep(n)); } void keep(Node n) {} Object ref = Element::text; }";
    let files = [("node/Node.java", base), ("node/Element.java", element), ("node/Document.java", doc)];
    check(&files, call, &[("doc.|visit(n -> {", "node/Element.java:Element |visit"), ("doc.|visit(n -> keep", "node/Element.java:Element |visit"), ("Element::|text", "")]);
    let ordinary = "import java.util.function.Consumer; class N { N visit(Consumer<? super N> c) { return this; } } class E extends N { E visit(Consumer<? super N> c) { return this; } } class Use { void test(E e) { e.visit(n -> {}); } }";
    check(&[], ordinary, &[("e.|visit", "E |visit")]);
}
#[test]
fn written_function_targets_supply_lambdas_and_disambiguate_method_references() {
    // A BiFunction takes the receiver and key of an unbound method reference.
    let contracts = "interface Visit<T> { int visit(T item); default int level(){return 0;} }";
    let text = r#"import java.util.function.*;
 class Item { int count; int key(String id){return 0;} int key(int n){return n;} }
 class Use { static int key(String id){return 0;} static int key(int n){return n;}
   void run(Item item){
    Visit<Item> own = x -> x.count;
    Function<String,Integer> byText = item::key;
    Function<String,Integer> staticText = Use::key;
    BiFunction<Item,Integer,Integer> byInt = Item::key;
    Consumer<Item> show = x -> print(x.count);
   }
 }"#;
    check(
        &[("Visit.java", contracts)],
        text,
        &[
            ("x.|count;", "int |count"),
            ("item::|key", "int |key(String"),
            ("Use::|key", "static int |key(String"),
            ("Item::|key", "int |key(int"),
            ("print(x.|count", "int |count"),
        ],
    );
}

#[test]
fn a_call_argument_does_not_prove_a_mutable_collection_element() {
    check(
        &[],
        r#"import java.util.List; class Item { int code; } class Use {
  <T> List<T> wrap(T value) {return null;} List<Item> fixed(Item ignored) {return null;}
  int run(Item item){ var a=wrap(item); var b=fixed(item); return a.get(0).code + b.get(0).code; }
 }"#,
        &[("a.get(0).|code", ""), ("b.get(0).|code", "int |code")],
    );
}

#[test]
fn a_constructor_is_not_a_method_of_the_same_name() {
    check(
        &[],
        "class Use { Use(){} int Use(){return 4;} int run(){return this.Use();} }",
        &[("this.|Use", "int |Use")],
    );
}

#[test]
fn an_unseen_single_static_import_stands_in_front_of_a_star() {
    let files = [(
        "Other.java",
        "package p; public class Other { public static int flag; public static int read(){return 0;} }",
    )];
    check(&files,"import static missing.Api.flag; import static missing.Api.read; import static p.Other.*; class Use { int x = flag + read(); }",&[("Api.|flag",""),("Api.|read",""),("= |flag",""),("+ |read","")]);
    check(
        &files,
        "import static p.Other.*; class Use { int x = flag + read(); }",
        &[("= |flag", "Other.java:int |flag"), ("+ |read", "Other.java:int |read")],
    );
}
#[test]
fn a_written_return_or_cast_supplies_a_function_target() {
    let text = r#"import java.util.function.Function;
 class Item { int id; int lookup(String key){ return id; } int lookup(int k){return k;} }
 class Use { Function<Item,Integer> make(){return it -> it.id;}
  Object pick(Item value){return (Function<String,Integer>) value::lookup;}
 }"#;
    check(&[], text, &[("it.|id", "int |id"), ("value::|lookup", "int |lookup(String")]);
}
#[test]
fn a_qualified_collection_type_owns_the_element_but_not_a_conditional_remove() {
    let text = "class Item { int id; } class Use { void test(java.util.List<Item> items, java.util.Map<String,Item> map) { items.get(0).id++; map.remove(null).id++; map.remove(null, null).id++; } }";
    check(&[], text, &[("get(0).|id", "int |id"), ("remove(null).|id", "int |id"), ("null, null).|id", "")]);
}

#[test]
fn unresolved_formals_and_bases_do_not_leave_a_certain_winner() {
    let files = [(
        "Api.java",
        "package external; public class Api { public static int value; public static int calc(){return 1;} }",
    )];
    let source = r#"import static external.Api.*; import missing.Unknown;
 class Use extends Unknown {
   void parse(String s){} void parse(Unknown source){}
   int run(){ parse("file"); return value + calc(); }
 }"#;
    super::likely::check(
        &[files[0], ("Use.java", source)],
        &[("|parse(\"file", "", "void |parse(String"), ("return |value", "likely", "int |value"), ("+ |calc", "likely", "int |calc")],
    );
    let g = Fixture::new(&[files[0], ("Use.java", source)]).now();
    for name in ["int |value", "int |calc"] {
        let target = declared_in(&g, "Api.java", files[0].1, name);
        assert!(!references(&g, target, Purpose::Read, 1).is_complete());
    }
}
#[test]
fn constructors_and_static_imports_follow_the_full_written_path() {
    let files = [("Tag.java", "package model; public enum Tag { VAL; public int id; }")];
    check(
        &files,
        "import static model.Tag.VAL; class Use { int f() { return VAL.id; } }",
        &[("Tag.|VAL", "Tag.java:{ |VAL"), ("return |VAL", "Tag.java:{ |VAL")],
    );
    let files = [("Box.java", "package model; public class Box { public int id; }")];
    check(
        &files,
        "class Use { int f() { var x = new model.Box(); return x.id; } }",
        &[("model.|Box", "Box.java:class |Box"), ("x.|id", "Box.java:int |id")],
    );
}

fn renamed(text: &str, quote: &str, next: &str, edits: usize) {
    let g = Fixture::new(&[("Use.java", text)]).now();
    let target = declared_in(&g, "Use.java", text, quote);
    let answer = rename_references(&g, target, next, 1);
    let places = (listed_as(&g, &answer), answer.obstacles.iter().map(|x| x.kind).collect::<Vec<_>>());
    let safe = answer.is_complete() && answer.obstacles.is_empty();
    assert_eq!(safe, edits != 0, "{quote} to {next}: {places:?}");
    if safe {
        let sites: std::collections::HashSet<_> = answer
            .sites
            .iter()
            .map(|site| g.facts(site.file).unwrap().uses[site.at].span.start)
            .chain(std::iter::once(target).chain(answer.twins.iter().copied()).map(|t| t.get(&g).unwrap().span.start))
            .collect();
        assert_eq!(sites.len(), edits, "{quote} to {next}: {places:?}");
    }
}
#[test]
fn rename_follows_implementation_and_override_but_not_an_overload() {
    let code="interface Task { int work(int a); } class Base { public int work(int n){return n;} int work(){return 4;} } class Job extends Base implements Task { public int work(int n){return super.work(n);} int run(Task t){return t.work(1)+work(2)+work();} }";
    renamed(code, "Task { int |work", "apply", 6);
    renamed(code, "Base { public int |work", "apply", 6);
    renamed(code, "Job extends Base implements Task { public int |work", "run", 0);
    renamed("class Box extends External { public int value(){ return 1; } }", "int |value", "size", 0);
    renamed("class Box implements java.io.Serializable { int value(){return 1;} }", "int |value", "size", 1);
}
#[test]
fn rename_keeps_types_constructors_components_and_enum_uses_together() {
    let code = "class Box { Box(){} Box(int i){} static Box make(){return new Box(1);} }";
    renamed(code, "class |Box", "Crate", 5);
    renamed(code, "|Box()", "Crate", 5);
    renamed("public class Use { Use(){} }", "class |Use", "NewName", 0);
    renamed(
        "record Box(int size) { Box { if(size < 0) throw new Error(); } int read(){return size();} }",
        "int |size",
        "count",
        3,
    );
    renamed("record Box(int size) { Box(int size) { this.size = size; } }", "int |size)", "count", 4);
    renamed("enum State { OPEN, CLOSED; boolean open(){return this==OPEN;} }", "{ |OPEN", "ACTIVE", 2);
}
#[test]
fn rename_refuses_new_meanings_and_runtime_names() {
    let code = "class Use { int cost; int read(int value){ int local=value; return cost+local; } }";
    renamed(code, "int |cost", "value", 0);
    renamed(code, "int |value", "local", 0);
    renamed(code, "int |local", "charge", 2);
    renamed(code, "int |value", "input", 2);
    renamed(code, "int |cost", "price", 2);
    renamed(code, "int |read", "main", 0);
    renamed(code, "int |read", "readObject", 0);
    renamed(code, "int |read", "class", 0);
    renamed("class Use { public static void main(String[] a){} }", "void |main", "go", 0);
}
#[test]
fn rename_respects_string_lookups_and_generated_accessors() {
    for text in [
        "@Entity class Use { int size; }",
        "@Data class Use { int size; }",

        "class Use { int size; void run(){mapper.read(\"size\");} }",
        "class Use { int size; void run(){mapper.write(this);} }",
        "import org.springframework.data.jpa.repository.JpaRepository; class Use { int size; } interface UseRepository extends JpaRepository<Use,Integer> { Use findBySize(int s); }",
    ] {
        renamed(text, "int |size", "length", 0);
    }
    for call in ["log.info(\"size\")", "checkState(true, \"size\")", "throw new IllegalArgumentException(\"size\")"] {
        let text = format!("class Use {{ int size; void run(){{ {call}; }} }}");
        renamed(&text, "int |size", "length", 1);
    }
    renamed(
        "class Use { int getSize(){ return 1; } void run(){ mapper.lookup(\"size\"); } }",
        "int |getSize",
        "getLength",
        0,
    );
    renamed("import org.springframework.data.repository.Repository; interface PetRepository extends Repository<Pet,Integer> { int findByLastName(String s); }", "int |findByLastName", "read", 0);
    renamed("class Use { private int size; int getSize(){return size;} }", "int |size", "length", 2);
}

#[test]
fn rename_keeps_implicit_java_names_and_avoids_capture_in_nested_functions() {
    renamed("@interface Flags { int value(); } @Flags(4) class Use {}", "int |value", "count", 0);
    renamed("enum Size { SMALL; int scale(){return 1;} }", "int |scale", "ordinal", 0);
    renamed(
        "class Box { int size; int getSize(){ return size; } } class Use {void run(Box box){ serializer.write(box); }}",
        "int |getSize",
        "getCost",
        0,
    );
    renamed(
        "class Use { int run(int input){ java.util.function.IntUnaryOperator f = x -> x+1; return input; }}",
        "int |input",
        "x",
        0,
    );
    renamed(
        "class Use { int run(int input){ java.util.function.IntUnaryOperator f = x -> x+1; return input; }}",
        "= |x ->",
        "input",
        0,
    );
    renamed("class Use { void take(int key){ int n=0; } void give(int count){} }", "int |key", "count", 1);
}
#[test]
fn rename_keeps_generated_accessor_overrides_and_enum_constant_bodies() {
    renamed("interface Api { int size(); } record Box(int size) implements Api {} class Read { int read(Api it) { return it.size(); } }", "int |size()", "count", 3);
    renamed(
        "enum Size { SMALL { int scale(){return 1;} }; abstract int scale(); int read(){return scale();} }",
        "abstract int |scale",
        "amount",
        3,
    );
    let source =
        "class Use { int data; } class Outer { Use getValue(){return new Use();} void run(){sink.write(this);} }";
    // A library call alone does not read member names. A serializer can do so through the getter.
    renamed(source, "int |data", "count", 1);
    renamed(&source.replace("sink", "serializer"), "int |data", "count", 0);
    renamed("class Item implements java.io.Serializable { int data; }", "int |data", "count", 0);
}
#[test]
fn a_documentation_link_can_start_on_the_next_line() {
    let code = "class Box { void check(){} /** See {@link\n * #check}. */ void run(){} }";
    let g = Fixture::new(&[("Box.java", code)]).now();
    let read = references(&g, declared_in(&g, "Box.java", code, "void |check"), Purpose::Read, 1);
    assert!(read.is_complete(), "{:?}", listed_as(&g, &read));
    assert_eq!(listed_as(&g, &read), ["Box.java:2:5 check"]);
    renamed(code, "void |check", "verify", 2);
}
#[test]
fn references_include_imports_documentation_and_constructor_calls() {
    let primary = "package p; public class Box { public Box(){} public static int make(){return 1;} }";
    let client =
        "package q; import static p.Box.make; /** See {@link p.Box#make()}. */ class Use { p.Box box=new p.Box(); }";
    let g = Fixture::new(&[("Box.java", primary), ("Use.java", client)]).now();
    let read = |at| references(&g, declared_in(&g, "Box.java", primary, at), Purpose::Read, 1);
    let method = read("int |make");
    assert!(method.is_complete(), "{:?}", listed_as(&g, &method));
    assert_eq!(method.sites.len(), 2, "{:?}", listed_as(&g, &method));
    // `p.Box box` names the type and runs nothing.
    let made = read("public |Box()");
    assert!(made.is_complete(), "{:?}", listed_as(&g, &made));
    assert_eq!(listed_as(&g, &made), ["Use.java:1:99 Box"]);
}

#[test]
fn inaccessible_imports_and_calls_do_not_prove_a_rename() {
    let api = "package p; public class Api { private static int secret(){return 1;} public static int visible(){return secret();} } class Hidden { public int read(){ return 1; } }";
    let text = "package q; import p.Hidden; import static p.Api.secret; import static p.Api.visible; class Use {int run(){return new Hidden().read()+secret()+visible();}}";
    check(
        &[("Api.java", api)],
        text,
        &[
            ("import p.|Hidden", ""),
            ("Api.|secret", ""),
            ("new |Hidden", ""),
            (".|read()", ""),
            ("+|secret()", ""),
            ("+|visible()", "Api.java:int |visible"),
        ],
    );
    let g = Fixture::new(&[("Api.java", api), ("Use.java", text)]).now();
    for quote in ["int |secret", "class |Hidden", "int |read"] {
        let list = rename_references(&g, declared_in(&g, "Api.java", api, quote), "updated", 1);
        assert!(!list.is_complete() || !list.obstacles.is_empty(), "{quote}");
    }
}

#[test]
fn class_literals_are_not_instances() {
    let code = "class Row { String getName(){return null;} void put(Row n){} void put(Class<?> c){} void f(){put(this); put(Row.class); Row.class.getName(); this.getName();} }";
    check(
        &[],
        code,
        &[("|put(this)", "|put(Row n)"), ("|put(Row.class)", "|put(Class"), ("this.|getName", "String |getName")],
    );
    let g = Fixture::new(&[("Use.java", code)]).now();
    let get = declared_in(&g, "Use.java", code, "String |getName");
    assert_eq!(references(&g, get, Purpose::Read, 1).sites.len(), 1);
    renamed(code, "String |getName", "label", 2);
}
#[test]
fn qualified_super_uses_the_enclosing_superclass_or_the_named_interface() {
    let parent = "class Base { int n; int run(){return n;} } interface Task { default int run(){return 0;} }";
    let code = "class Child extends Base implements Task { int n; public int run(){return Task.super.run();} class Inner { int f(){return Child.super.n + Child.this.n + Child.super.run();} } }";
    check(
        &[("Base.java", parent)],
        code,
        &[
            ("Child.super.|run", "Base.java:int |run"),
            ("Child.super.|n", "Base.java:int |n"),
            ("Child.this.|n", "Task { int |n"),
            ("Task.super.|run", "Base.java:default int |run"),
        ],
    );
}
#[test]
fn delegating_parameter_is_not_a_record_component_even_at_equal_arity() {
    let code="record Row(int n, int m) { Row(int n){this(n,0);} Row(String n, int m){this(n.length(),m);} Row(int n, int m){this.n=n;this.m=m;} } class Use { int read(Row r){return r.n();} }";
    renamed(code, "Row(int |n)", "count", 2);
    renamed(code, "String |n", "count", 2);
    renamed(code, "record Row(int |n", "count", 5);
}
#[test]
fn package_access_ends_at_the_package_boundary() {
    let base = "package p; public class Base { int run(){return 1;} int call(){return run();} }";
    let child =
        "package q; public class Child extends p.Base { public int run(){return 2;} int call(){return run();} }";
    let peer = "package p; class Peer extends Base { public int run(){return 3;} }";
    let g = Fixture::new(&[("Base.java", base), ("Child.java", child), ("Peer.java", peer)]).now();
    let target = declared_in(&g, "Base.java", base, "int |run");
    let uses = references(&g, target, Purpose::Read, 1);
    assert_eq!(listed_as(&g, &uses), ["Base.java:1:71 run"]);
    let answer = rename_references(&g, target, "step", 1);
    assert!(answer.is_complete() && answer.obstacles.is_empty());
    assert_eq!(answer.twins, vec![declared_in(&g, "Peer.java", peer, "int |run")]);
}

#[test]
fn named_annotation_elements_belong_only_to_the_annotation() {
    let code = r#"@interface Audit { String label(); } @Audit(label="x") @Other(label="z") class Use { int label; }"#;
    check(&[], code, &[("Audit(|label", "String |label")]);
    renamed(code, "int |label", "caption", 1);
    renamed(code, "String |label", "caption", 2);
}
#[test]
fn a_project_method_of_an_external_subtype_and_a_generic_contract() {
    let code="interface Repo extends External<Item> { Item byName(Integer n); } class Item { int key; int read(Repo r){return r.byName(7).key;} }";
    check(&[], code, &[("(7).|key", "int |key")]);
    let g = Fixture::new(&[("Use.java", code)]).now();
    let site = ask(&g, "Use.java", code, "r.|byName");
    let target = ask(&g, "Use.java", code, "Item |byName");
    assert_eq!(site[0], format!("{} + Ambiguous(MayBeHidden)", target[0]));
    let list = references(&g, declared_in(&g, "Use.java", code, "Item |byName"), Purpose::Read, 1);
    assert_eq!(list.sites.len(), 1);
    assert!(!list.is_complete());
    renamed(code, "Item |byName", "lookup", 0);
    let code="abstract class Base<T> { abstract T read(int i); } class Item extends Base<Item> { Item read(int i){return this;} Item get(Base<Item> b){return b.read(0);} }";
    renamed(code, "T |read", "lookup", 3);
}
#[test]
fn graph_includes_anonymous_construction_enum_owners_and_foreign_fields() {
    use crate::engine::answers::{graph, Declared, Extent};
    let code="interface Task { void run(); } class Job { Task make(){return new Task(){ public void run(){int k=Else.KEY;} };} } enum State { OPEN { int step(){return 1;} }; abstract int step(); }";
    let g = Fixture::new(&[("Use.java", code), ("Else.java", "class Else {static int KEY;}")]).now();
    let name = |at: Declared| {
        let facts = g.facts(at.file).unwrap();
        facts.text(facts.decls[at.decl].name)
    };
    let graph = graph(&g, g.listed(), Extent::All, 1);
    let edges: Vec<_> = graph.edges.iter().map(|e| format!("{} {:?} {}", name(e.from), e.label, name(e.to))).collect();
    for (expected, n) in
        [("make Instantiates Task", 1), ("step MemberOf State", 2), ("run Uses KEY", 1), ("run MemberOf Job", 0)]
    {
        assert_eq!(edges.iter().filter(|e| e.as_str() == expected).count(), n, "{expected}: {edges:?}");
    }
}

#[test]
fn a_framework_must_use_the_name_to_keep_it() {
    renamed("class Use { @Column(name=\"size\") int size; }", "int |size", "length", 1);
    for annotation in ["@Test", "@BeforeEach", "@GetMapping", "@Bean(\"item\")"] {
        let text = format!("class Use {{ int cost; {annotation} void testConnection() {{}} }}");
        renamed(&text, "void |testConnection", "verify", 1);
        renamed(&text, "int |cost", "price", 1);
    }
    for annotation in ["RequestParam", "PathVariable", "Param"] {
        for (argument, n) in
            [("", 0), ("(\"id\")", 2), ("(value=\"id\")", 2), ("(name=\"id\")", 2), ("(required=false)", 0)]
        {
            let text = format!("class Use {{ int read(@{annotation}{argument} int id) {{return id;}} }}");
            renamed(&text, "int |id", "key", n);
        }
    }
    renamed("class Use { @Bean Object reader(){return null;} }", "Object |reader", "source", 0);
    renamed("class Use { @Value int key; @JsonIgnore int test; }", "int |key", "other", 1);
    renamed("import lombok.Value; @Value class Use { int key; }", "int |key", "other", 0);
    renamed("class Use { @JsonProperty(\"key\") int key; }", "int |key", "other", 1);
    renamed("class Use { @JsonProperty int key; }", "int |key", "other", 0);
    renamed(
        "import junit.framework.TestCase; class Use extends TestCase { public void testRead(){} }",
        "void |testRead",
        "other",
        0,
    );
}
#[test]
fn only_a_name_lookup_or_a_package_exposes_a_bean() {
    let text = r#"import java.util.*; class Item { int size; String label="size"; static void add(List<Item> items, Item it){Objects.requireNonNull(it);items.add(it);items.stream().forEach(i->{});} }"#;
    renamed(text, "int |size", "count", 1);
    renamed(r#"class Item { int size; void f(){Item.class.getDeclaredField("size");} }"#, "int |size", "count", 0);
    renamed("@Entity class Item { static int size; int getCost(int by){ return by; } }", "int |size", "count", 1);
    renamed("@Entity class Item { int getCost(int by){ return by; } }", "int |getCost", "read", 1);
    renamed("interface Cache { int getByKey(String key); } class Entry { int key; }", "int |getByKey", "load", 1);
    renamed("interface Cache { int getByKey(String key); } class Entry { int key; }", "int |key;", "id", 1);
}

#[test]
fn override_rename_work_tracks_the_number_of_classes() {
    use crate::engine::work::counted;
    let cost = |n: usize| {
        let mut files = vec![("D0.java".to_owned(), "class D0 { public int step() {return 1;} }".to_owned())];
        for i in 1..n {
            let text = format!("class D{i} extends D{} {{ public int step() {{return super.step()+1;}} }}", i - 1);
            files.push((format!("D{i}.java"), text));
        }
        let refs = files.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect::<Vec<_>>();
        let g = Fixture::new(&refs).now();
        let target = declared_in(&g, refs[0].0, refs[0].1, "int |step");
        let (answer, work) = counted(|| rename_references(&g, target, "advance", 1));
        assert_eq!(answer.twins.len(), n - 1);
        assert_eq!(answer.sites.len(), n - 1);
        assert!(answer.is_complete() && answer.obstacles.is_empty());
        work.values().sum::<usize>()
    };
    let (small, big) = (cost(12), cost(24));
    assert!(big * 10 <= small * 23, "{small} -> {big}");
}

#[test]
fn resources_and_qualified_constructions_have_the_type_of_the_expression() {
    let code="class Outer { class Inner { int fee; } } class Inner { int fee; } class Use { Outer.Inner open(){return null;} int read(Outer o){ try(var item=open()){return item.fee+o.new Inner().fee;} } }";
    check(
        &[],
        code,
        &[("item.|fee", "Inner { int |fee"), ("new |Inner", "Outer { class |Inner"), ("().|fee", "Inner { int |fee")],
    );
}
#[test]
fn a_static_or_private_method_cannot_hide_an_inherited_name() {
    for keyword in ["private", "static"] {
        let code =
            format!("class Base {{ public void run(){{}} }} class Sub extends Base {{ {keyword} void go(){{}} }}");
        renamed(&code, "void |go", "run", 0);
        renamed(&code, "void |go", "walk", 1);
    }
    let code = "class Base { public static int go(){return 1;} } class Sub extends Base { int run(){return 2;} }";
    renamed(code, "int |go", "run", 0);
    renamed(code, "int |go", "step", 1);
}
#[test]
fn immediate_platform_factories_and_stream_operations_preserve_written_element_types() {
    // Optional handles a missing record, BiConsumer a map callback, and Collectors build a report.
    let code = r#"import java.util.*; import java.util.stream.*;
class Item { int fee; } class Other { int fee; }
class Use { void read(Item value, List<Item> list, Map<String, Item> map) {
    list.stream().takeWhile(a -> a.fee>0).sorted((b,c)->b.fee-c.fee).mapToInt(d->d.fee).sum();
    Optional.ofNullable(value).ifPresentOrElse(e->log(e.fee), ()->{});
    List.of(value).stream().map(f->f.fee).count();
    Stream.of(value).collect(Collectors.toList()).get(0).fee++;
    list.stream().collect(Collectors.toMap(g->g.fee,h->h));
    map.computeIfPresent("k",(key,i)->{i.fee++;return i;});
    list.stream().reduce((j,k)->j.fee>k.fee?j:k);
    list.stream().collect(Collectors.groupingBy(l->l.fee));
    list.stream().collect(Collectors.toCollection(ArrayList::new)).forEach(m->log(m.fee));
} }"#;
    for s in ["a.", "b.", "c.", "d.", "e.", "f.", "get(0).", "g.", "i.", "j.", "k.", "l.", "m."] {
        check(&[], code, &[(&format!("{s}|fee"), "Item { int |fee")]);
    }
}
#[test]
fn map_iteration_and_singleton_lists_retain_the_item_not_the_key() {
    // A Java service groups prices by ID in HashMap or LinkedHashMap, then exports the entries.
    let code = r#"import java.util.*; import java.util.Map.Entry;
class Item { int cost; } class Key { int cost; }
class Use { int total(HashMap<Key, Item> prices, LinkedHashMap<Key, Item> sorted, Entry<Key, Item> entry) {
    int sum = entry.getKey().cost + entry.getValue().cost;
    for (var e : prices.entrySet()) sum += e.getValue().cost;
    return sum + Collections.singletonList(sorted.get(null)).get(0).cost;
} }"#;
    check(
        &[],
        code,
        &[
            ("entry.getKey().|cost", "Key { int |cost"),
            ("entry.getValue().|cost", "Item { int |cost"),
            ("e.getValue().|cost", "Item { int |cost"),
            ("get(0).|cost", "Item { int |cost"),
        ],
    );
}

#[test]
fn a_star_from_a_missing_package_does_not_displace_the_only_known_class_or_static_call() {
    let files = [("Prices.java", "package lib; public class Prices { public static int fee() { return 7; } }")];
    check(
        &files,
        "import lib.*; import other.*; import static lib.Prices.*; class Use { Prices p; int n = fee(); }",
        &[("|Prices p", "Prices.java:class |Prices"), ("= |fee", "Prices.java:int |fee")],
    );
}

#[test]
fn links_with_a_signature_never_open_the_field_of_the_same_name() {
    let text = "class Parent { int cost(){return 0;} }
/** See {@link #cost()} and {@link #cost}. */ class Use extends Parent { int cost;
/** See {@link Use#cost()} and {@link Use#amount(int)}. */ int amount; int amount(int x){return x;} }";
    check(
        &[],
        text,
        &[
            ("#|cost()}", "int |cost()"),
            ("#|cost}.", "int |cost;"),
            ("Use#|cost", "int |cost()"),
            ("Use#|amount", "int |amount(int"),
        ],
    );
}

#[test]
fn a_pattern_is_bound_only_where_it_has_matched() {
    let text = "class A { int n;
int a(Object o) { if (o instanceof Integer n) return n + 1; else return n + 2; }
int b(Object o) { if (!(o instanceof Integer n)) { return n + 3; } return n + 4; }
int c(Object o) { if (o instanceof Integer n) { return n + 5; } return n + 6; } }";
    let own = "int |n;";
    let sites = [
        ("|n + 1", "o) { if (o instanceof Integer |n) return n + 1"),
        ("|n + 2", own),
        ("|n + 3", own),
        ("|n + 4", "!(o instanceof Integer |n"),
        ("|n + 5", "o) { if (o instanceof Integer |n) { return n + 5"),
        ("|n + 6", own),
    ];
    check(&[], text, &sites);
}

#[test]
fn a_field_beside_a_method_of_its_name_is_another_thing() {
    let text = "class A { private int mark; void mark(int n) { mark = n; } void go() { mark(1); } }";
    let g = Fixture::new(&[("Use.java", text)]).now();
    for declared in ["int |mark", "void |mark"] {
        let read = references(&g, declared_in(&g, "Use.java", text, declared), Purpose::Read, 1);
        assert!(read.is_complete(), "{declared}");
        assert_eq!(read.sites.len(), 1, "{declared}");
    }
    renamed(text, "int |mark", "limit", 2);
    renamed(text, "void |mark", "limit", 2);
}
/// An import of a type that stands in an unread file is not one of a library. A Java file has the name of its type, so the
/// other imports stay as they are.
#[test]
fn an_unread_file_can_hold_what_an_import_names() {
    let text = "package app; import store.Repo; import far.Kit; import java.util.List;
class Use extends Kit { Repo repo; Kit kit; List list; String text; void go(Repo r) { r.save(); } }";
    let sites = ["|Repo repo", "|Kit kit", "|List list", "|String text", "r.|save"];
    let mut project = Fixture::new(&[("store/Repo.java", super::support::UNREAD), ("app/Use.java", text)]);
    let found = |g: &_| sites.map(|site| ask(g, "app/Use.java", text, site).join(", "));
    let unread = found(&project.now());
    assert_eq!(unread[..4], ["Unresolved(MissingModule)", "External", "External", "External"]);
    assert!(unread[4].starts_with("Unresolved("), "{unread:?}");
    let now = project.edit("store/Repo.java", Some("package store; public class Repo { public void save() {} }"));
    assert_eq!(found(&now)[0], "store/Repo.java:1:29 Repo");
    assert_eq!(found(&now)[4], "store/Repo.java:1:48 save");
    assert_eq!(everything(&now), everything(&project.fresh()));
    let now = project.edit("store/Repo.java", Some(super::support::UNREAD));
    assert_eq!(found(&now), unread);
    assert_eq!(everything(&now), everything(&project.fresh()));
}
/// `load(load)`: a variable has the name of a method, and a call never means the variable.
#[test]
fn a_call_looks_past_the_variables_around_it() {
    let kit = ("Kit.java", "package p; public class Kit { public static void sent(int n) {} }");
    let text = "import static p.Kit.sent;
class Use { void load(int n) {} void go(int load, int sent) { load(load); sent(sent); Runnable r = () -> load(1); } }";
    let sites = [
        ("{ |load(", "void |load"),
        ("load(|load", "int |load"),
        (" |sent(sent", "Kit.java:void |sent"),
        ("sent(|sent", "int |sent"),
        ("-> |load", "void |load"),
    ];
    check(&[kit], text, &sites);
    let mut g = Fixture::new(&[kit, ("Use.java", text)]);
    let list = references(&g.now(), declared_in(&g.now(), "Use.java", text, "void |load"), Purpose::Read, 1);
    assert_eq!((list.sites.len(), list.is_complete()), (2, true));
}
