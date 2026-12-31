//! The syntax of C and C++ to facts.

use super::Language;
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// Tokens with a kind of their own that spell no name, in both grammars.
pub(crate) const NOT_NAMES: &[&str] = &[
    "access_specifier",
    "auto",
    "break_statement",
    "character",
    "continue_statement",
    "default_method_clause",
    "delete_method_clause",
    "escape_sequence",
    "false",
    "gnu_asm_qualifier",
    "lambda_default_capture",
    "lambda_specifier",
    "ms_call_modifier",
    "ms_restrict_modifier",
    "ms_signed_ptr_modifier",
    "ms_unaligned_ptr_modifier",
    "ms_unsigned_ptr_modifier",
    "null",
    "number_literal",
    "preproc_directive",
    "primitive_type",
    "pure_virtual_clause",
    "raw_string_delimiter",
    "ref_qualifier",
    "seh_leave_statement",
    "storage_class_specifier",
    "this",
    "true",
    "variadic_parameter",
    "virtual_specifier",
];

/// Words of C++ that the grammar of C takes for the name of a type, as in `namespace kit { int size(void); }`.
const WORDS: [&str; 6] = ["class", "constexpr", "namespace", "template", "typename", "using"];

/// What only C++ has. A text full of macros can look better to that grammar by chance.
const ONLY_CPP: [&str; 10] = [
    "access_specifier",
    "alias_declaration",
    "class_specifier",
    "namespace_alias_definition",
    "namespace_definition",
    "operator_name",
    "qualified_identifier",
    "reference_declarator",
    "template_declaration",
    "using_declaration",
];

/// A `.h` is C++ if the grammar of C fails on it, and that of C++ fails less and finds what C has not. Its text alone
/// decides, and not the files that include it.
pub(crate) fn of_header(source: &str) -> Language {
    let Some((in_c, _)) = defects(Language::C, source) else { return Language::C };
    let is_better = |(in_cpp, has_own): (usize, bool)| has_own && in_cpp < in_c;
    if in_c > 0 && defects(Language::Cpp, source).is_some_and(is_better) {
        Language::Cpp
    } else {
        Language::C
    }
}

/// How many places of a text a grammar fails on, and whether it finds what only C++ has.
fn defects(language: Language, source: &str) -> Option<(usize, bool)> {
    let tree = parse_source(source, language.id(), &language_for_id(language.id())?).ok()?;
    let (mut count, mut has_own, mut cursor) = (0, false, tree.walk());
    loop {
        let node = cursor.node();
        let is_word = || node.kind() == "type_identifier" && WORDS.contains(&&source[node.byte_range()]);
        count += usize::from(node.is_error() || node.is_missing() || is_word());
        has_own |= ONLY_CPP.contains(&node.kind());
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Some((count, has_own));
            }
        }
    }
}
