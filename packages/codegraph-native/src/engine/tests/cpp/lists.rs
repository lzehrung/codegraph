//! Which lists of uses are complete, each beside something that must not get into it.

use super::super::support::{uses_of, Fixture};
use super::names::text;
use crate::engine::answers::Purpose;

/// What the list of the declaration at the mark says: the uses, and then whatever keeps it from being complete.
fn listed(files: &[(&str, &str)], path: &str, quote: &str) -> String {
    let now = Fixture::new(files).now();
    uses_of(&now, path, text(files, path), quote, Purpose::Read).join(", ")
}

const KIT: (&str, &str) = ("kit.h", "int size(int by);\nclass Box { public: int fill(int by); int size; };\n");

#[test]
fn a_function_can_name_what_other_files_have() {
    let files = [("a.c", "int size = 0;\nint wide(void) { return 1; }\n"), ("main.c", "int use(void) { extern int size; int wide(void); return size + wide(); }\n")];
    let now = Fixture::new(&files).now();
    for quote in ["|size", "|wide"] {
        let found = uses_of(&now, "a.c", files[0].1, quote, Purpose::Read).join(", ");
        assert!(found.contains("main.c"), "{quote}: {found}");
    }
}

#[test]
fn a_declaration_and_its_body_have_one_list() {
    let body = "#include \"kit.h\"\nint size(int by) { return by; }\nint Box::fill(int by) { return size + by; }\n";
    let main = "#include \"kit.h\"\nint use(Box& box) { return size(1) + box.fill(2); }\n";
    let other = "static int size(int by) { return by; }\nint own() { return size(3); }\n";
    let files = [KIT, ("kit.cpp", body), ("main.cpp", main), ("other.cpp", other)];
    assert_eq!(listed(&files, "kit.h", "int |size(int"), "main.cpp:2:28 size");
    assert_eq!(listed(&files, "kit.cpp", "int |size(int"), "main.cpp:2:28 size");
    assert_eq!(listed(&files, "other.cpp", "int |size(int"), "other.cpp:2:20 size");
    assert_eq!(listed(&files, "kit.h", "|fill"), "main.cpp:2:42 fill");
    assert_eq!(listed(&files, "kit.cpp", "|fill"), "main.cpp:2:42 fill");
    assert_eq!(listed(&files, "kit.h", "int |size; }"), "kit.cpp:3:32 size");
}

#[test]
fn a_body_behind_an_opened_namespace_belongs_to_its_class() {
    let kit = "namespace kit { class Box { public: int fill(); int size; }; }\n";
    let body = "#include \"kit.h\"\nusing namespace std;\nusing namespace kit;\nint Box::fill() { return size; }\n";
    let main = "#include \"kit.h\"\nclass Box { public: int fill(); };\nint use(kit::Box a, Box b) { return a.fill() + b.fill(); }\n";
    let files = [("kit.h", kit), ("kit.cpp", body), ("main.cpp", main)];
    assert_eq!(listed(&files, "kit.h", "|fill"), "main.cpp:3:39 fill");
    assert_eq!(listed(&files, "kit.cpp", "|fill"), "main.cpp:3:39 fill");
    assert_eq!(listed(&files, "main.cpp", "|fill(); }"), "main.cpp:3:50 fill");
}

#[test]
fn what_nobody_can_place_keeps_a_list_open() {
    let doubt = |more: (&str, &str), path: &str, quote: &str| {
        let main = "#include \"kit.h\"\nint use() { return size(1); }\n";
        listed(&[KIT, ("main.cpp", main), more], path, quote)
    };
    let own = |rest: &str| format!("main.cpp:2:20 size{rest}");
    assert_eq!(doubt(("other.cpp", "int width() { return 1; }\n"), "kit.h", "int |size(int"), own(""));
    // The body of a macro can mean any of the name.
    let found = doubt(("call.h", "#define CALL(by) size(by)\n"), "kit.h", "int |size(int");
    assert_eq!(found, own(", OpenUse(Unsupported) call.h:1:18 size"));
    // A header can rely on what stands before it.
    let found = doubt(("late.h", "inline int late() { return size(2); }\n"), "kit.h", "int |size(int");
    assert_eq!(found, own(", OpenUse(Unsupported) late.h:1:28 size"));
    // Two programs have a body for what only a third file mentions.
    let files = [("one.c", "int run(void) { return 1; }\n"), ("two.c", "int run(void) { return 2; }\n"), ("main.c", "int run(void);\nint main(void) { return run(); }\n")];
    assert_eq!(listed(&files, "one.c", "|run"), "Linked main.c:1:5 run");
    assert_eq!(listed(&files[1..], "two.c", "|run"), "main.c:2:25 run");
}

#[test]
fn what_runs_without_its_name_has_an_open_list() {
    let main = "struct Row { Row(int by); ~Row(); int by; };\nint use() { Row row(1); return Row(2).by; }\n";
    let found = listed(&[("main.cpp", main)], "main.cpp", "|Row(int");
    assert!(found.contains("OpenUse"), "{found}");
    assert_eq!(listed(&[("main.cpp", main)], "main.cpp", "struct |Row"), "main.cpp:1:28 Row, main.cpp:2:13 Row, main.cpp:2:32 Row");
}

#[test]
fn a_text_in_the_middle_of_a_function_knows_its_variables() {
    let main = "int use(int by) {\n  int size = 1;\n#include \"rows.h\"\n  return size;\n}\nint other(int by) { int size = by; return size; }\n";
    let files = [("main.c", main), ("rows.h", "int first;\n")];
    assert_eq!(listed(&files, "main.c", "int |size = 1"), "main.c:4:10 size, OpenUse(Unsupported) main.c:2:7 size");
    assert_eq!(listed(&files, "main.c", "int |size = by"), "main.c:6:43 size");
}

#[test]
fn a_macro_that_makes_another_name_of_what_it_gets_says_nothing() {
    let kit = "#define FIELD(row, name) ((row)->name)
#define CALL(row, name) FIELD(row, name)
#define SAME(row, name) ((row)->by + (name))
struct row { int size; int by; };
";
    let main = "#include \"kit.h\"
static int size;
int use(struct row *row) { return FIELD(row, size) + CALL(row, size) + SAME(row, size); }
";
    let files = [("kit.h", kit), ("main.c", main)];
    let open = "OpenUse(Unsupported) main.c:3:46 size, OpenUse(Unsupported) main.c:3:64 size";
    assert_eq!(listed(&files, "main.c", "int |size;"), format!("main.c:3:82 size, {open}"));
    assert_eq!(listed(&files, "kit.h", "int |size;"), open);
    assert_eq!(listed(&files, "main.c", "*|row)"), "main.c:3:41 row, main.c:3:59 row, main.c:3:77 row");
}

#[test]
fn a_name_from_outside_is_no_proof_where_the_text_is_odd() {
    let kit = "int size(void);\nstruct Box { int fill(); };\n";
    let doubt = |path: &str, text: &str, quote: &str| listed(&[("kit.h", kit), (path, text)], "kit.h", quote);
    assert_eq!(doubt("other.cpp", "int other() { return size(); }\n", "int |size"), "OpenUse(Unsupported) other.cpp:1:22 size");
    // A header in a namespace is a part of it.
    let inside = "namespace kit {\n#include \"kit.h\"\n}\nint use() { return kit::size(); }\n";
    assert!(doubt("wrapped.cpp", inside, "int |size").contains("OpenUse"));
    // A macro makes the class.
    let made = "#define LIST(name) class name##_list : public Box { };\nLIST(Row)\nint use(Row_list &rows) { return rows.fill(); }\n";
    assert_eq!(doubt("made.cpp", made, "|fill"), "OpenUse(UnknownName) made.cpp:3:39 fill");
    let plain = "int use(Row_list &rows) { return rows.fill(); }\n";
    assert_eq!(doubt("plain.cpp", plain, "|fill"), "");
    // A declaration in a function is the one that other files have.
    let inner = "int use(void) { int size(void); return size(); }\n";
    assert_eq!(doubt("inner.c", inner, "int |size"), "inner.c:1:40 size");
}

#[test]
fn a_body_that_lost_its_class_keeps_the_lists_open() {
    let files = [("kit.h", "namespace { struct Box { static int size; }; }\nint Box::size = 0;\nstruct Row { static int size; int by; };\n")];
    assert!(listed(&files, "kit.h", "static int |size; }; }").contains("Linked"));
    assert_eq!(listed(&files, "kit.h", "|by"), "");
    let lost = [("kit.h", "namespace kit { int fill(int by); int wide(int by); }\n"), ("kit.cpp", "#include \"kit.h\"\nnamespace kit { int a() { ) } }\nint fill(int by) { return by; }\n}\n")];
    assert!(listed(&lost, "kit.h", "|fill").contains("Linked"));
    assert_eq!(listed(&lost, "kit.h", "|wide"), "");
}

#[test]
fn a_friend_and_its_body_are_one_function() {
    let files = [("kit.h", "namespace kit { class Box { friend int fill(int by); int all; }; inline int fill(int by) { return by; } int use() { return fill(1); } }\n")];
    for quote in ["friend int |fill", "inline int |fill"] {
        assert_eq!(listed(&files, "kit.h", quote), "kit.h:1:124 fill", "{quote}");
    }
}

#[test]
fn a_value_among_the_types_of_a_template_is_a_use() {
    let main = "namespace kit { template <class T> constexpr int count() { return 1; } struct Box { static const int size = 2; }; }\ntemplate <int N> struct Shelf {};\nShelf<kit::count<int>()> one;\nShelf<kit::Box::size> two;\n";
    let files = [("main.cpp", main)];
    assert_eq!(listed(&files, "main.cpp", "int |count"), "main.cpp:3:12 count");
    assert_eq!(listed(&files, "main.cpp", "int |size"), "main.cpp:4:17 size");
}

#[test]
fn a_class_behind_a_macro_is_one_with_its_announcement() {
    let kit = "#define API\nclass API Box;\nclass API Box { public: int size; };\nint get(Box &box) { return box.size; }\n";
    // The other declaration is a part of it and no use.
    let both = "kit.h:4:9 Box";
    for quote in ["class API |Box;", "class API |Box {"] {
        assert_eq!(listed(&[("kit.h", kit)], "kit.h", quote), both, "{quote}");
    }
    // The macro can be a class that stands elsewhere, and then this is a variable.
    let odd = "struct API Box;\nstruct API Box { int size; };\n";
    assert!(listed(&[("kit.hpp", odd)], "kit.hpp", "struct API |Box {").contains("Linked"));
}

#[test]
fn a_name_behind_a_macro_that_opens_a_namespace_keeps_a_list_open() {
    let kit = "#define OPEN namespace lib {\n#define CLOSE }\nnamespace lib { struct Item { int get(); }; }\n";
    let main = "#include \"kit.h\"\nOPEN\nItem made();\nCLOSE\n";
    let files = [("kit.h", kit), ("main.cpp", main), ("other.cpp", "#include \"kit.h\"\nlib::Item other();\n")];
    assert_eq!(listed(&files, "kit.h", "struct |Item"), "other.cpp:2:6 Item, OpenUse(Unsupported) main.cpp:3:1 Item");
}

#[test]
fn a_module_of_two_files_leaves_each_list_open() {
    let [one, two] = [1, 2].map(|by| format!("export module twice;\nexport int both() {{ return {by}; }}\nint own() {{ return 1; }}\n"));
    let files = [("one.cppm", &*one), ("two.cppm", &*two), ("main.cpp", "import twice;\n")];
    assert_eq!(listed(&files, "one.cppm", "|both()"), "UnresolvedImport main.cpp");
    assert_eq!(listed(&files, "one.cppm", "|own()"), "");
    // The body does not repeat the `export`.
    let apart = "export module twice;\nexport int both();\nexport namespace kit { int wide(); }\nint both() { return 1; }\nint kit::wide() { return 2; }\n";
    let files = [("one.cppm", apart), ("two.cppm", &*two), ("main.cpp", "import twice;\n")];
    assert!(listed(&files, "one.cppm", "\nint |both() {").contains("UnresolvedImport main.cpp"));
    assert!(listed(&files, "one.cppm", "int kit::|wide").contains("UnresolvedImport main.cpp"));
}

#[test]
fn what_two_texts_write_in_two_ways_can_be_one() {
    let other = "#include \"kit.hpp\"\nint area(int by) { return by; }\n";
    let files = [("kit.hpp", "typedef int Width;\nint area(Width by);\nint size(Width by);\n"), ("kit.cpp", other)];
    assert_eq!(listed(&files, "kit.hpp", "int |area"), "Linked kit.cpp:2:5 area");
    assert_eq!(listed(&files, "kit.cpp", "int |area"), "Linked kit.hpp:2:5 area");
    assert_eq!(listed(&files, "kit.hpp", "int |size"), "");
    let plain = [("kit.hpp", "extern \"C\" {\nint area(int by);\n}\n"), ("kit.cpp", other), ("far.hpp", "int area(int by);\n")];
    assert_eq!(listed(&plain, "kit.hpp", "int |area"), "Linked far.hpp:1:5 area");
    // Two programs have a body, and nobody says which of them the other header is for.
    let two = [("kit.hpp", "int area(int by);\n"), ("one.cpp", other), ("two.cpp", other), ("far.hpp", "int area(int by);\n")];
    assert!(listed(&two, "one.cpp", "int |area").contains("Linked far.hpp:1:5 area"));
}

#[test]
fn a_macro_can_name_a_local() {
    let files = [("kit.h", "#define KIT_LOCAL local\n"), ("main.c", "#include \"kit.h\"\nint use(void) { int KIT_LOCAL = 0; return 0; }\n")];
    let found = listed(&files, "kit.h", "define |KIT_LOCAL");
    assert!(found.contains("main.c:2:21 KIT_LOCAL"), "{found}");
}

#[test]
fn only_the_same_family_imports_a_module() {
    let module = "export module kit;\nexport int size();\n";
    let files = [("one.cppm", module), ("two.cppm", module), ("main.cpp", "import kit;\n"), ("Main.java", "import kit.*;\nclass Main {}\n")];
    assert_eq!(listed(&files, "one.cppm", "int |size"), "UnresolvedImport main.cpp");
}

#[test]
fn a_member_that_only_later_gets_its_object_leaves_a_doubt() {
    let kit = "struct Left { int size() { return 1; } int wide; int tall; int port_rx; };\nstatic int port_tx = 2;\n";
    let main = "#include \"kit.h\"
#define OF(type, member) __builtin_offsetof(type, member)
#define PORT(name, suffix) name##suffix
int use(Left by) { auto count = []<class T>(T one) { return one.size(); }; return count(by); }
int places() { return OF(Left, wide) + PORT(port, _tx); }
";
    let files = [("kit.h", kit), ("main.cpp", main)];
    assert_eq!(listed(&files, "kit.h", "int |size"), "OpenUse(UnknownReceiver) main.cpp:4:65 size");
    assert_eq!(listed(&files, "kit.h", "|wide"), "OpenUse(UnknownName) main.cpp:5:32 wide");
    assert_eq!(listed(&files, "kit.h", "|tall"), "");
    assert!(listed(&files, "kit.h", "|port_tx").contains("main.cpp:5:45"));
}

/// No file can see two classes of one name, so a macro hides the namespace of one of them.
#[test]
fn a_class_behind_a_macro_is_not_the_one_of_another_file() {
    let kit = "#define KIT_BEGIN namespace kit {\n#define KIT_END }\nKIT_BEGIN\nclass Facet { public: virtual int put(int by); int size(); };\nKIT_END\n";
    let main = "#include \"kit.h\"\nclass Facet : public kit::Facet { public: int put(int by) override; };\nint Facet::put(int by) { return by; }\n";
    let files = [("kit.h", kit), ("main.cpp", main)];
    assert!(listed(&files, "kit.h", "|put").contains("Linked"));
    assert!(listed(&files, "main.cpp", "|put").contains("Linked"));
}

#[test]
fn another_name_that_a_file_does_not_see_takes_no_use_from_its_class() {
    let main = "template <class T> struct text { T held; };\nint use() { text<int> own{}; return own.held; }\n";
    let files = [("kit.h", "template <class T> struct basic { };\nusing text = basic<char>;\n"), ("main.cpp", main)];
    assert_eq!(listed(&files, "main.cpp", "struct |text"), "main.cpp:2:13 text");
}

#[test]
fn a_body_that_the_parser_takes_for_a_variable_can_be_the_function() {
    let kit = "#include <vector>\nstruct Box { std::vector<int>\n  fill(std::vector<std::vector<std::vector<std::vector<int>>>> *rows); int size(); };\n";
    let main = "#include \"kit.h\"\nstd::vector<int>\nBox::fill(\n    std::vector<std::vector<std::vector<std::vector<int>>>>\n        *rows) {\n  return {};\n}\nint Box::size() { return 1; }\n";
    let files = [("kit.h", kit), ("kit.cpp", main)];
    // Nobody knows what such a variable is, so neither list is complete. Another member has nothing to do with it.
    assert_eq!(listed(&files, "kit.h", "|fill"), "Linked kit.cpp:3:6 fill");
    assert_eq!(listed(&files, "kit.cpp", "Box::|fill"), "Linked kit.h:3:3 fill");
    assert_eq!(listed(&files, "kit.h", "|size"), "");
}

#[test]
fn an_arm_before_an_else_leaves_a_doubt() {
    let arm = |body: &str| format!("int next(const char *by) {{\n  if (*by == 0) return 0;\n#ifdef KIT_COLOR\n  {body}\n#endif\n  else return *by;\n}}\n");
    for path in ["main.c", "main.cpp"] {
        for body in ["else if (*by == 3) return 1;", "if (*by == 3) return 1;"] {
            let found = listed(&[(path, &arm(body))], path, "char *|by");
            assert!(found.contains("OpenUse") || found.contains("SyntaxError"), "{path} {body}: {found}");
        }
    }
    // Whatever stands behind the `else` is in the list or keeps it open.
    for rest in ["return by[0];", "return by;", "by = 0;", "other = by;", "next(by);", "{ next(by); }", "while (*by) by++;", "*by = 3;", "by->size = 3;"] {
        for path in ["main.c", "main.cpp"] {
            let text = arm("if (*by == 3) return 1;").replace("return *by;\n}", &format!("{rest}\n}}"));
            let found = listed(&[(path, &text)], path, "char *|by");
            let last = text.lines().nth(5).unwrap().matches("by").count();
            assert!(found.contains("OpenUse") || found.contains("SyntaxError") || found.matches(":6:").count() == last, "{path} {rest}: {found}");
        }
    }
    let plain = "int next(const char *by) {\n  if (*by == 0) return 0;\n  else return *by;\n}\n";
    assert_eq!(listed(&[("main.c", plain)], "main.c", "char *|by"), "main.c:2:8 by, main.c:3:16 by");
}

#[test]
fn a_word_in_a_text_is_no_name() {
    let main = "#define KIT_TRACE(row, what) trace(row, what);\nvoid trace(const char *row, const char *what);\nstruct Row { char *text; };\nvoid use(struct Row *row) {\n  char *all = row->text;\n  KIT_TRACE(all, \"text\")\n  KIT_TRACE(row->text, \"all\")\n  all = 0;\n}\n";
    for path in ["main.c", "main.cpp"] {
        let used = |quote| listed(&[(path, main)], path, quote).replace(path, "");
        assert_eq!(used("char *|all"), ":6:13 all, :8:3 all");
        assert_eq!(used("char *|text; }"), ":5:20 text, :7:18 text");
    }
}

#[test]
fn a_class_that_is_only_announced_has_its_uses() {
    let files = [("kit.hpp", "class Shape;\nint width(Shape &by);\n"), ("shape.cpp", "#include \"kit.hpp\"\nclass Shape { int all; };\nint width(Shape &by) { return 1; }\n")];
    let used = "kit.hpp:2:11 Shape, shape.cpp:3:11 Shape";
    for (path, quote) in [("kit.hpp", "class |Shape"), ("shape.cpp", "class |Shape")] {
        assert_eq!(listed(&files, path, quote), used, "{path}");
    }
}

#[test]
fn another_name_beside_an_opened_namespace_leaves_a_doubt() {
    let kit = "namespace kit { class Row { }; class Far { }; }\ntypedef kit::Row Row;\n";
    let main = "#include \"kit.hpp\"\nusing namespace kit;\nint use(Row *by, Far *far);\n";
    let arms = kit.replace("typedef kit::Row Row;", "#ifdef KIT_OLD\ntypedef kit::Row Row;\n#else\ntypedef struct Row Row;\n#endif");
    for kit in [kit, &arms] {
        let used = |quote| listed(&[("kit.hpp", kit), ("main.cpp", main)], "kit.hpp", quote);
        assert!(used("class |Row").contains("main.cpp:3:9 Row"), "{}", used("class |Row"));
        assert!(used("class |Row").contains("OpenUse"), "{}", used("class |Row"));
        assert_eq!(used("class |Far"), "main.cpp:3:18 Far");
    }
    // In another namespace its own class hides the one that stands outside of it.
    let hidden = "#include \"kit.hpp\"\nnamespace own { class Far { }; using namespace kit; Far *by; }\n";
    let files = [("kit.hpp", kit), ("main.cpp", hidden)];
    assert_eq!(listed(&files, "main.cpp", "class |Far"), "main.cpp:2:53 Far");
    assert_eq!(listed(&files, "kit.hpp", "class |Far"), "");
    let inner = "namespace own { namespace inner { class Row { }; } using namespace inner; typedef inner::Row Row; Row *by; }\n";
    let found = listed(&[("main.cpp", inner)], "main.cpp", "class |Row");
    assert!(found.contains("OpenUse") && found.contains("main.cpp:1:99 Row"), "{found}");
}
