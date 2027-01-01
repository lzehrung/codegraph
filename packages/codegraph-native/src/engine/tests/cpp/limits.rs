//! Extreme text, which neither ends the process nor takes long.

use crate::engine::facts::{lower, Language, LowerError};

pub(super) fn nested(opening: &str, middle: &str, closing: &str, depth: usize) -> String {
    format!("{}{middle}{}", opening.repeat(depth), closing.repeat(depth))
}

/// Forms that hold others of their own kind, each with what stands around it.
pub(super) const FORMS: [(&str, [&str; 3]); 14] = [
    ("int first = #;", ["(", "1", ")"]),
    ("int first() {#}", ["{", "", "}"]),
    ("#", ["#if KIT\n", "int first;\n", "#endif\n"]),
    ("#", ["#ifdef KIT\n", "", "#else\nint first;\n#endif\n"]),
    ("#", ["namespace kit {", "", "}"]),
    ("#", ["class Box {", "", "};"]),
    ("int #;", ["*", "first", ""]),
    ("int #;", ["(", "first", ")"]),
    ("int first#;", ["(int (*)", "", ")"]),
    ("Box<#> first;", ["Box<", "int", ">"]),
    ("int first = #;", ["kit::", "size", ""]),
    ("void first() { #; }", ["if (size) {} else ", "", ""]),
    ("int first = #;", ["size + ", "size", ""]),
    ("int first = size#;", ["[1]", "", ".by()"]),
];

fn refuses(language: Language) {
    for (form, [opening, middle, closing]) in FORMS {
        let text = |depth| form.replace('#', &nested(opening, middle, closing, depth));
        // The macros make the parser fail, so this text is read once more.
        let broken = format!("KIT_BEGIN\n{}\nKIT_API KIT_API int second();\n", text(2_000));
        for deep in [text(20_000), broken] {
            let problem = lower(language, "", &deep, None).1;
            assert!(matches!(problem, None | Some(LowerError::TooDeep)), "{form}: {problem:?}");
        }
        assert_eq!(lower(language, "", &text(3), None).1, None, "{form}");
    }
}

#[test]
fn deep_text_of_c_does_not_end_the_process() {
    refuses(Language::C);
}

#[test]
fn deep_text_of_cpp_does_not_end_the_process() {
    refuses(Language::Cpp);
}
