//! C and C++ in the engine.

mod calls;
mod graph;
mod limits;
mod lists;
mod names;
mod renames;
mod values;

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
        "struct Row { int size() { return 1; } int by; };",
        "struct Row { int size() const; };",
        "import kit;\nint size(void);",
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
    assert_eq!(cpp.map(is_cpp), [true; 9]);
    assert_eq!(c.map(is_cpp), [false; 6]);
    assert_eq!(Language::C.of_text(cpp[1]), Language::C, "a mapped file has the language that it is mapped to");
}
