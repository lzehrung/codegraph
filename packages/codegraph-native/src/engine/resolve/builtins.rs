//! Names the language itself declares, and what a call of one gives.

use std::rc::Rc;
use std::sync::LazyLock;

use super::ty::{Origin, Ty};
use super::*;
use crate::engine::facts::{List, Term};
use crate::engine::name::HashedSet;

/// Go's universe scope.
static GO: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    let names = "any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune \
                 string uint uint8 uint16 uint32 uint64 uintptr true false iota nil append cap clear close complex copy \
                 delete imag len make max min new panic print println real recover";
    names.split_whitespace().map(Name::new).collect()
});

/// Standard packages with generic functions or types, which can hand back a type of the project.
const GENERIC_GO_PACKAGES: [&str; 8] = ["cmp", "iter", "maps", "slices", "sync", "sync/atomic", "unique", "weak"];

/// Whether an ECMAScript platform uses the name for the object that holds all global names.
pub(super) fn is_global_object(name: Name) -> bool {
    ["globalThis", "window", "self", "global"].into_iter().any(|each| Name::new(each) == name)
}

pub(super) fn is_go_builtin(name: Name) -> bool {
    GO.contains(&name)
}

/// What an outside Go package can hand back. The standard library is known; anything else may be generic.
pub(super) fn go_origin(path: &str) -> Origin {
    let standard = path.split('/').next().is_some_and(|first| !first.contains('.'));
    if standard && !GENERIC_GO_PACKAGES.contains(&path) {
        Origin::Closed
    } else {
        Origin::Open
    }
}

impl<'g> Resolver<'g> {
    /// The type of a call of a predeclared function, or nothing when the callee is something else.
    pub(super) fn builtin_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let Term::Name(id) = *at.at(callee).term() else { return None };
        let name = at.name(id);
        if self.family() != Family::Go || name.of.is_some() || !is_go_builtin(name.name) {
            return None;
        }
        let meant = if at.file() == self.file { self.resolve(id) } else { self.go_outer(at.file(), name.name) };
        if meant != Resolution::External {
            return None;
        }
        let first = at.list(args).next();
        let first = || first.map_or(Ty::Unknown, |argument| self.eval_value(argument));
        let is = |text: &str| name.name == Name::new(text);
        if is("new") {
            return Some(Ty::Pointer(Rc::new(first())));
        }
        let hands_back = ["append", "make", "max", "min"].into_iter().any(is);
        // `string(x)`, `error(x)` and the like are conversions to a type without project members.
        Some(if hands_back { first() } else { Ty::Outside(Origin::Closed) })
    }
}
