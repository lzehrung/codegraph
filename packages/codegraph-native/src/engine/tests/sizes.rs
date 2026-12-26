//! How large the facts and rows are of which a project has one for each name, expression or declaration.
//!
//! Memory and the time to read a file follow these numbers. Whoever changes one says here what the bytes are for.

use std::mem::size_of;

use crate::engine::facts::{
    Base, BaseShape, Decl, Import, ItemShape, Lexical, NameShape, Place, Scope, Signature, Tag, Term, TermShape, Use,
    Words,
};
use crate::engine::resolve::Resolution;
use crate::engine::tables::{KeyHash, Row};

#[test]
fn what_a_project_has_most_of_stays_small() {
    let sizes = [
        // Name 4, token 8, description 16, kind 1, meaning 1, flags 4, scope 4. Container, path and stable identity: 8
        // each. Visible from 4, type 8, signature 4, what it narrows 4, the implementation behind an overload 4.
        ("Decl", size_of::<Decl>(), 88),
        // Name 4, token 8, scope 4, place 8, usage with the number of arguments 6, what the file says about it 8, the open
        // scope in between 4, whether a space stands before it 1.
        ("Use", size_of::<Use>(), 44),
        // What it is 4, and one term, name, import or set of bindings 4.
        ("Place", size_of::<Place>(), 8),
        ("Lexical", size_of::<Lexical>(), 8),
        // What it is 4, and up to three numbers, or a path 8 and a flag.
        ("Term", size_of::<Term>(), 16),
        // Parent 4, range 8, kind 1, container 8, two flags 2, declaration 4, start of the body 4, what it opens 12.
        ("Scope", size_of::<Scope>(), 48),
        // Receiver 4, parameters 8, results 8, fewest arguments 2, most arguments 4.
        ("Signature", size_of::<Signature>(), 28),
        // Specifier 16, what it takes 8, local name 4, two tokens 24, scope 4, place 4, three flags and the standing 4.
        ("Import", size_of::<Import>(), 64),
        // Type 8, term 4, token 12, scope 4, place 4, kind 1.
        ("Base", size_of::<Base>(), 40),
        // Item 4, label 4, parameter 4, marks 1. Only arguments and parameters that say more than a value have one.
        ("Tag", size_of::<(u32, Tag)>(), 16),
        // Six lists without room to grow, 16 each: terms, items, tags, signatures, names, imports.
        ("Words", size_of::<Words>(), 96),
        // The words, name 8, kind 1, flags 4, path 8, type 8, signature 4.
        ("ItemShape", size_of::<ItemShape>(), 136),
        // The words and the first term 4, and for a base its kind 1.
        ("TermShape", size_of::<TermShape>(), 104),
        ("BaseShape", size_of::<BaseShape>(), 112),
        // Name 8, term before the dot 4, usage 6, how its file binds it 16.
        ("NameShape", size_of::<NameShape>(), 40),
        // The hash of the key 8, and in the row a declaration: stable identity 8, type 8, flags 4, kind 1.
        ("KeyHash and Row", size_of::<(KeyHash, Row)>(), 40),
        // What it is 4, and a file with a stable identity 12.
        ("Resolution", size_of::<Resolution>(), 24),
    ];
    let changed: Vec<_> = sizes.iter().filter(|(_, now, decided)| now != decided).collect();
    assert!(changed.is_empty(), "bytes now and as decided: {changed:?}");
}
