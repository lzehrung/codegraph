//! C and C++ in the engine.

use super::support::{ask, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::facts::Language;

#[test]
fn the_text_of_a_header_says_which_of_the_two_it_is() {
    let is_cpp = |text: &str| Language::CHeader.of_text(text) == Language::Cpp;
    // The grammar of C reads the first one without a complaint, with `namespace` as the type of a function.
    let cpp = [
        "namespace kit { int size(void); }",
        "class Box { public: int size; };",
        "template <typename T> T first(T* from);",
        "inline int& last(int& from) { return from; }",
        "using Size = unsigned;",
        "int kit::size();",
    ];
    let c = [
        "struct row { int size; };\nint first(struct row *from);",
        "/* class Box { } */ typedef int size; const char *name = \"std::string\";",
        "struct token { int class, template, namespace; };",
        "#ifdef __cplusplus\nextern \"C\" {\n#endif\nint size(void);\n#ifdef __cplusplus\n}\n#endif",
        // A macro defeats both grammars, and nothing here is C++.
        "KIT_API(int) size(void) KIT_END struct KIT_EXPORT row { int size; };",
        "",
    ];
    assert_eq!(cpp.map(is_cpp), [true; 6]);
    assert_eq!(c.map(is_cpp), [false; 6]);
    assert_eq!(Language::C.of_text(cpp[1]), Language::C, "a mapped file has the language that it is mapped to");
}

#[test]
fn a_name_without_a_rule_is_open_and_leads_nowhere() {
    let (kit, main) = ("int size(void);\n", "#include \"kit.h\"\nint size(void) { return 1; }\nint main(void) { return size(); }\n");
    let project = Fixture::new(&[("kit.h", kit), ("main.c", main), ("app.go", "package app\n\nfunc size() {}\n")]);
    let now = project.now();
    let found = ask(&now, "main.c", main, "return |size()");
    assert!(matches!(&found[..], [only] if only.starts_with("Unresolved(")), "{found:?}");
    let of_macro = "#define TWICE(row) (size() * 2)\n";
    let macros = Fixture::new(&[("kit.h", of_macro)]).now();
    let found = ask(&macros, "kit.h", of_macro, "(|size()");
    assert!(matches!(&found[..], [only] if only.starts_with("Unresolved(")), "{found:?}");
    // Words of one family are no doubt for a list of another one.
    assert_eq!(uses_of(&now, "app.go", "package app\n\nfunc size() {}\n", "func |size", Purpose::Read), [""; 0]);
}
