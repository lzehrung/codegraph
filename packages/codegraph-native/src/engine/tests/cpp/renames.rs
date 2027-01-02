//! Which new names are safe, and what takes one together.

use super::super::support::{listed_as, declared_in, Fixture};
use super::names::text;
use crate::engine::answers::rename_references;

/// What gets the new name besides the declaration at the mark, its other declarations last, and whatever stands against it.
fn renamed(files: &[(&str, &str)], path: &str, quote: &str, name: &str) -> String {
    let now = Fixture::new(files).now();
    let found = rename_references(&now, declared_in(&now, path, text(files, path), quote), name, 1);
    let twin = |at: &crate::engine::answers::Declared| {
        let (facts, decl) = (now.facts(at.file).unwrap(), at.get(&now).unwrap());
        super::super::support::place(&now, at.file, decl.span.start, facts.text(decl.name))
    };
    let twins = found.twins.iter().map(|at| format!("+ {}", twin(at)));
    listed_as(&now, &found).into_iter().chain(twins).collect::<Vec<_>>().join(", ")
}

const KIT: &str = "class Base { public: virtual ~Base(); virtual int fill(int by); int size; };
class Box : public Base { public: Box(int by); ~Box(); int fill(int by) override; };
int width(int by);
";

#[test]
fn a_header_and_its_sources_change_together() {
    let body = "#include \"kit.h\"\nint width(int by) { return by; }\nBox::Box(int by) { size = by; }\nBox::~Box() {}\nint Box::fill(int by) { return by; }\nint Base::fill(int by) { return width(by); }\n";
    let main = "#include \"kit.h\"\nint use(Base& base) { Box box(1); return base.fill(2) + box.fill(3); }\n";
    let files = [("kit.h", KIT), ("kit.cpp", body), ("main.cpp", main)];
    assert_eq!(renamed(&files, "kit.h", "int |width", "height"), "kit.cpp:6:33 width, + kit.cpp:2:5 width");
    let uses = "main.cpp:2:47 fill, main.cpp:2:61 fill";
    assert_eq!(renamed(&files, "kit.h", "virtual int |fill", "pour"), format!("{uses}, + kit.cpp:6:11 fill, + kit.h:2:60 fill, + kit.cpp:5:10 fill"));
    let class = "kit.cpp:3:1 Box, kit.cpp:4:1 Box, kit.cpp:4:7 Box, kit.cpp:5:5 Box, kit.h:2:49 Box, main.cpp:2:23 Box";
    assert_eq!(renamed(&files, "kit.h", "class |Box", "Lid"), format!("{class}, + kit.cpp:3:6 Box, + kit.h:2:35 Box"));
}

#[test]
fn a_string_finds_no_member() {
    let main = "struct store { int save; };\nint run(struct store *by) { puts(\"save\"); return by->save; }\n";
    assert_eq!(renamed(&[("main.c", main)], "main.c", "int |save", "keep"), "main.c:2:54 save");
}

#[test]
fn what_others_need_by_its_name_keeps_it() {
    let kit = "#include <exception>\nclass Error : public std::exception { public: const char *what() const; int code(); int begin(); };\nint begin(Error &error);\nnamespace kit { int size(); }\n";
    let refuses = |quote: &str, kind: &str| {
        let found = renamed(&[("kit.h", kit)], "kit.h", quote, "other");
        assert!(found.contains(kind), "{quote}: {found}");
    };
    refuses("|what", "Framework");
    refuses("|code", "Outside");
    refuses("int |begin();", "Framework");
    refuses("int |begin(Error", "Framework");
    assert_eq!(renamed(&[("main.c", "int begin(void) { return 1; }\n")], "main.c", "|begin", "other"), "");
    assert_eq!(renamed(&[("kit.h", kit)], "kit.h", "|size", "other"), "");
}

#[test]
fn a_name_that_something_has_already_is_taken() {
    let kit = "#define LIMIT 4\n#define TWICE(by) (by + other)\nint size(void);\nint width(void);\n";
    let main = "#include \"kit.h\"\nint use(int by) { int own = by; return own + size() + printf(\"\"); }\n";
    let files = [("kit.h", kit), ("main.c", main)];
    let refuses = |path: &str, quote: &str, name: &str, kind: &str| {
        let found = renamed(&files, path, quote, name);
        assert!(found.contains(kind), "{quote} to {name}: {found}");
    };
    refuses("kit.h", "int |size", "width", "Taken");
    refuses("kit.h", "int |size", "LIMIT", "Captured");
    refuses("kit.h", "int |size", "other", "Captured");
    refuses("kit.h", "int |size", "printf", "Captured");
    refuses("main.c", "int |own", "by", "Captured");
    assert_eq!(renamed(&files, "main.c", "int |own", "mine"), "main.c:2:40 own");
}

#[test]
fn a_macro_that_looks_at_the_name_keeps_it() {
    let kit = "#define KIT_NAME(x) #x
#define KIT_LONG(x) KIT_NAME(x)
#define KIT_MAKE(x) int get_##x(void)
#define KIT_PASS(x) (x)
#define KIT_END(x) x##_end
";
    let main = "#include \"kit.h\"
static int size, width, high, deep, low_end;
int use(void) { KIT_NAME(size); KIT_LONG(1 + width); KIT_PASS(high); return KIT_END(low); }
KIT_MAKE(deep);
";
    let files = [("kit.h", kit), ("main.c", main)];
    let kept = |quote: &str| {
        let found = renamed(&files, "main.c", quote, "other");
        assert!(["Generated", "OpenUse"].iter().any(|kind| found.contains(kind)), "{quote}: {found}");
    };
    ["static int |size", ", |width", ", |deep", ", |low_end"].into_iter().for_each(kept);
    assert_eq!(renamed(&files, "main.c", ", |high", "other"), "main.c:3:63 high");
}

/// A macro with a definition for each build takes a new name in all of them. A build can give it from outside if the text asks.
#[test]
fn a_macro_of_each_build_is_renamed_as_one() {
    let kit = "#if KIT_LARGE
#define KIT_ROWS 8
#else
#define KIT_ROWS 2
#endif
#ifndef KIT_SIZE
#define KIT_SIZE 8
#endif
";
    let main = "#include \"kit.h\"\nint use(void) { return KIT_ROWS + KIT_SIZE; }\n#ifdef KIT_ROWS\n#undef KIT_ROWS\n#endif\n";
    let files = [("kit.h", kit), ("main.c", main)];
    for quote in ["|KIT_ROWS 8", "|KIT_ROWS 2"] {
        let other = if quote.ends_with('8') { "+ kit.h:4:9 KIT_ROWS" } else { "+ kit.h:2:9 KIT_ROWS" };
        let uses = "main.c:2:24 KIT_ROWS, main.c:3:8 KIT_ROWS, main.c:4:8 KIT_ROWS";
        assert_eq!(renamed(&files, "kit.h", quote, "KIT_LINES"), format!("{uses}, {other}"));
    }
    let asked = renamed(&files, "kit.h", "|KIT_SIZE 8", "KIT_WIDTH");
    assert!(asked.starts_with("kit.h:6:9 KIT_SIZE, main.c:2:35 KIT_SIZE, ") && asked.contains("Configured"), "{asked}");
}

#[test]
fn a_static_function_overrides_nothing() {
    let kit = "#include <exception>\nclass Error : public std::exception { public: static int make(); private: int code(); };\n";
    assert_eq!(renamed(&[("kit.h", kit)], "kit.h", "|make", "other"), "");
    assert!(renamed(&[("kit.h", kit)], "kit.h", "|code", "other").contains("Outside"));
}

#[test]
fn a_call_in_a_template_can_mean_another_function_later() {
    let main = "int show(long by);
namespace kit { struct Row {}; int show(Row row); int deep(Row row); }
template <class T> int all(T by) { return show(by) + wide(by); }
int wide(long by);
";
    let found = renamed(&[("main.cpp", main)], "main.cpp", "int |show(long", "other");
    assert!(found.contains("Alike"), "{found}");
    assert_eq!(renamed(&[("main.cpp", main)], "main.cpp", "|deep", "other"), "");
}

#[test]
fn a_member_of_one_of_several_templates_keeps_its_name() {
    let kit = "template <class T> struct Box { typedef T held; }; template <class T> struct Box<const T> { typedef T held; };
template <class T> struct Row { typedef T held; }; template <class T> typename Box<T>::held open(T by);
";
    let files = [("kit.h", kit)];
    assert!(renamed(&files, "kit.h", "struct Box { typedef T |held", "other").contains("Linked"));
    assert!(renamed(&files, "kit.h", "Box<const T> { typedef T |held", "other").contains("Linked"));
    assert!(!renamed(&files, "kit.h", "struct Row { typedef T |held", "other").contains("Linked"));
}

#[test]
fn a_part_of_the_library_keeps_its_name() {
    let text = "#include <functional>\nstruct Row {};\nnamespace std { template <> struct hash<Row> { int size(); }; }\n";
    assert!(renamed(&[("main.cpp", text)], "main.cpp", "struct |hash", "other").contains("Outside"));
}

#[test]
fn a_namespace_takes_a_new_name_with_all_of_its_parts() {
    let (kit, main) = ("#include <vector>\nnamespace kit { int size(); }\n", "#include \"kit.hpp\"\nnamespace kit { int by; }\nint use() { return kit::size(); }\n");
    let new = |kit: &str| renamed(&[("kit.hpp", kit), ("main.cpp", main)], "kit.hpp", "namespace |kit", "box");
    assert_eq!(new(kit), "main.cpp:3:20 kit, + main.cpp:2:11 kit");
    // A library can have a part of it, and a macro can open one.
    assert!(new(&kit.replace("<vector>", "<kit/core.hpp>")).contains("Linked"));
    assert!(new(&kit.replace("#include <vector>", "#define KIT_BEGIN namespace kit {")).contains("Linked"));
}

#[test]
fn only_what_the_library_can_call_keeps_its_name() {
    let kit = "struct Table { int first(int by); int front(); int size(int by); };\n";
    assert_eq!(renamed(&[("kit.hpp", kit)], "kit.hpp", "int |first", "other"), "");
    assert_eq!(renamed(&[("kit.hpp", kit)], "kit.hpp", "int |size", "other"), "");
    assert!(renamed(&[("kit.hpp", kit)], "kit.hpp", "int |front", "other").contains("Framework"));
}

#[test]
fn a_static_function_in_an_arm_is_all_there_is() {
    let arm = "#ifdef KIT_LOG\nstatic int log_it(void) { return 1; }\nint use(void) { return log_it(); }\n#endif\n";
    for path in ["main.c", "main.cpp"] {
        assert_eq!(renamed(&[(path, arm)], path, "int |log_it", "other"), format!("{path}:3:24 log_it"));
        assert!(renamed(&[(path, &arm.replace("static ", ""))], path, "int |log_it", "other").contains("Linked"));
    }
}

#[test]
fn a_module_keeps_its_name() {
    let files = [("core.cppm", "export module core;\n"), ("main.cpp", "import core;\n")];
    assert_eq!(renamed(&files, "core.cppm", "module |core", "other"), "main.cpp:1:8 core, Fixed core.cppm:1:15 core");
}
