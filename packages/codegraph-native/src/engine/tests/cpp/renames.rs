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
    refuses("namespace |kit", "Linked");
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
