//! What the symbol graph has for things with several declarations.

use super::super::support::{place, Fixture};
use crate::engine::answers::{graph, Declared, EdgeLabel, Extent};
use crate::engine::facts::DeclId;
use crate::engine::generation::Generation;

/// The calls, and the declarations without a node of their own, each with what stands for it.
fn drawn(files: &[(&str, &str)]) -> [Vec<String>; 2] {
    let now = Fixture::new(files).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let name = |now: &Generation, at: Declared| {
        let facts = now.facts(at.file).unwrap();
        let decl = &facts.decls[DeclId::new(at.decl.index())];
        place(now, at.file, decl.span.start, facts.text(decl.name))
    };
    let calls = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls);
    let calls = calls.map(|edge| format!("{} -> {}", name(&now, edge.from), name(&now, edge.to)));
    let joined = graph.joined.iter().map(|(own, one)| format!("{} = {}", name(&now, *own), name(&now, *one)));
    [calls.collect(), joined.collect()]
}

#[test]
fn a_body_stands_for_all_that_announce_it() {
    let kit = "class Row;\nint size(int by);\nclass Box { public: int fill(); static int all; };\n";
    let row = "#include \"kit.h\"\nclass Row { };\nint size(int by) { return by; }\nint Box::fill() { return size(1); }\nint Box::all = 2;\n";
    let main = "#include \"kit.h\"\nint use(Box &box) { int size(int); return size(2) + box.fill(); }\n";
    let [calls, joined] = drawn(&[("kit.h", kit), ("row.cpp", row), ("main.cpp", main)]);
    assert_eq!(calls, [
        "main.cpp:2:5 use -> row.cpp:3:5 size",
        "main.cpp:2:5 use -> row.cpp:4:10 fill",
        "row.cpp:4:10 fill -> row.cpp:3:5 size",
    ]);
    assert_eq!(joined, [
        "kit.h:1:7 Row = row.cpp:2:7 Row",
        "kit.h:2:5 size = row.cpp:3:5 size",
        "main.cpp:2:25 size = row.cpp:3:5 size",
        "kit.h:3:25 fill = row.cpp:4:10 fill",
        "kit.h:3:44 all = row.cpp:5:10 all",
    ]);
}

#[test]
fn what_nobody_here_has_a_body_for_keeps_its_node() {
    let [calls, joined] = drawn(&[("kit.h", "int size(int by);\n"), ("main.c", "#include \"kit.h\"\nint use(void) { return size(1); }\n")]);
    assert_eq!(calls, ["main.c:2:5 use -> kit.h:1:5 size"]);
    assert_eq!(joined, [""; 0]);
    // Each program has a body of its own for what the header says, and one of them includes another header.
    let body = "#include \"kit.h\"\nint size(int by) { return by; }\n";
    let files = [("kit.h", "int size(int by);\n"), ("one.c", body), ("two.c", body), ("other.c", "static int size(int by) { return 1; }\n")];
    assert_eq!(drawn(&files)[1], [""; 0]);
    let own = [files[0], files[1], ("own.h", "int size(int by);\n"), ("two.c", "#include \"own.h\"\nint size(int by) { return by; }\n")];
    assert_eq!(drawn(&own)[1], ["kit.h:1:5 size = one.c:2:5 size", "own.h:1:5 size = two.c:2:5 size"]);
}

/// Other languages have overloads and parts of a type, which are nodes of their own.
#[test]
fn a_family_without_announcements_joins_nothing() {
    let overloads = "export function size(by: string): number;\nexport function size(by: number): number;\nexport function size(by: unknown) { return 1; }\nsize(2);\n";
    assert_eq!(drawn(&[("a.ts", overloads)])[1], [""; 0]);
    let parts = [("a.cs", "partial class Box { partial void Fill(); }"), ("b.cs", "partial class Box { partial void Fill() { } }")];
    assert_eq!(drawn(&parts)[1], [""; 0]);
}

#[test]
fn a_destructor_and_a_function_with_a_body_per_build_call() {
    let kit = "void stop();\nclass Box { public: ~Box(); };\nvoid tick();\n";
    let main = "#include \"kit.h\"
Box::~Box() { stop(); }
#ifdef KIT_FAST
void tick() { stop(); }
#else
void tick() { }
#endif
void run() { tick(); }
";
    let [calls, _] = drawn(&[("kit.h", kit), ("main.cpp", main)]);
    assert_eq!(calls, [
        "main.cpp:2:6 ~Box -> kit.h:1:6 stop",
        "main.cpp:4:6 tick -> kit.h:1:6 stop",
        "main.cpp:8:6 run -> kit.h:3:6 tick",
    ]);
}

#[test]
fn a_class_below_can_replace_what_is_virtual() {
    let main = "struct A { virtual int a() = 0; int b(); virtual ~A(); };\nstruct B : A { int a() override; int c(); };\nnamespace kit { int size(); }\nint kit::size() { return 1; }\n";
    let now = Fixture::new(&[("main.cpp", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let members = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::MemberOf);
    let facts = now.facts(now.listed()[0]).unwrap();
    let members: Vec<_> = members.map(|edge| (facts.text(facts.decls[edge.from.decl].name), edge.is_overridable)).collect();
    assert_eq!(members, [("a", true), ("b", false), ("~A", true), ("a", true), ("c", false)]);
}

#[test]
fn a_declaration_uses_what_its_types_are_made_of() {
    let kit = "enum { LIMIT = 3 };\nclass Row { };\nclass Far { };\n";
    let main = "#include \"kit.h\"\nclass Box { Row held; int all[LIMIT]; };\nFar far;\nRow make();\nusing Near = Far;\nint own;\n";
    let now = Fixture::new(&[("kit.h", kit), ("main.cpp", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let name = |at: Declared| now.facts(at.file).map(|facts| facts.text(facts.decls[at.decl].name)).unwrap();
    let mut uses: Vec<_> = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::Uses).map(|edge| [name(edge.from), name(edge.to)]).collect();
    uses.sort();
    assert_eq!(uses, [["Box", "LIMIT"], ["Box", "Row"], ["Near", "Far"], ["far", "Far"], ["make", "Row"]]);
}

#[test]
fn a_macro_with_one_definition_is_called() {
    // A library can have the ones in small letters. Each build has one `KIT_SIZE`.
    let kit = "#ifndef KIT_PRINT
#include <stdio.h>
#define KIT_PRINT(text) puts(text)
#endif
#ifdef KIT_DEBUG
#define kit_log(text) puts(text)
#endif
#ifndef isodd
#define isodd(by) ((by) & 1)
#endif
#if KIT_WIDE
#define KIT_SIZE(by) (by)
#else
#define KIT_SIZE(by) (2 * (by))
#endif
";
    let main = "#include \"kit.h\"
#ifdef KIT_OWN_PRINT
void KIT_PRINT(const char *text);
#endif
static int old(by) int by; { return by; }
int use(void) { KIT_PRINT(\"\"); kit_log(\"\"); return isodd(3) + KIT_SIZE(4) + old(5); }
";
    let calls = drawn(&[("kit.h", kit), ("main.c", main)])[0].clone();
    let called = ["KIT_PRINT", "KIT_SIZE", "old"].map(|name| calls.iter().filter(|call| call.ends_with(&format!(" {name}"))).count());
    assert_eq!((called, calls.len()), ([1; 3], 3), "{calls:?}");
}

#[test]
fn what_a_function_has_itself_is_no_relation() {
    let main = "int limit;\nint use(int by) { int own = by; return own + limit; }\n";
    let now = Fixture::new(&[("main.c", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let to = |at: Declared| now.facts(at.file).map(|facts| facts.text(facts.decls[at.decl].name)).unwrap();
    assert_eq!(graph.edges.iter().map(|edge| to(edge.to)).collect::<Vec<_>>(), ["limit"]);
}

#[test]
fn a_value_that_is_made_by_the_name_of_its_type_is_a_call() {
    let kit = "struct Row { int by; explicit Row(int by); };\nstruct Far { int by; };\nusing days = long;\n";
    let main = "#include \"kit.h\"\nint use(Row row) { Far far; Row made = Row(1); return made.by + Far().by + (int)days(3); }\n";
    let calls = drawn(&[("kit.h", kit), ("main.cpp", main)])[0].clone();
    let called = ["Row", "Far", "days"].map(|name| calls.iter().filter(|call| call.ends_with(&format!(" {name}"))).count());
    assert_eq!((called, calls.len()), ([1; 3], 3), "{calls:?}");
}

#[test]
fn a_field_is_used_where_it_stands() {
    let main = "struct Row { int size; int (*apply)(int); };\nint use(struct Row *by) {\n  struct Own { int size; };\n  struct Own own = {4};\n  return own.size + by->apply(1) + by->apply(2);\n}\n";
    for path in ["main.c", "main.cpp"] {
        let now = Fixture::new(&[(path, main)]).now();
        let graph = graph(&now, now.listed(), Extent::All, 1);
        let facts = now.facts(now.listed()[0]).unwrap();
        let fields = graph.edges.iter().filter(|edge| edge.site.is_some());
        let fields: Vec<_> = fields.map(|edge| (facts.text(facts.decls[edge.to.decl].name), facts.decls[edge.to.decl].span.start > 60, edge.site.unwrap().start)).collect();
        let at = |quote: &str| main.find(quote).unwrap() as u32;
        assert_eq!(fields, [("size", true, at("own.size") + 4), ("apply", false, at("by->apply(1)") + 4), ("apply", false, at("by->apply(2)") + 4)], "{path}");
    }
}
