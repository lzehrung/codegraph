//! What is known about the type of an expression, reduced to what decides its members.

use std::rc::Rc;

use crate::engine::facts::{DeclKind, SignatureId};
use crate::engine::tables::{FileId, Symbol, TypeKey, UnitId, Written};

/// Something an import can bind as a whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Module {
    /// A Go package and one of its files.
    Package(UnitId, FileId),
    File(FileId),
    /// The object whose members are the names that every ECMAScript file sees.
    Globals,
}

/// What an outside type or function can hand back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    /// Only other outside types: predeclared types, a standard package without generic functions.
    Closed,
    /// A project type, if it is given one: a generic function infers it from an argument.
    Open,
    /// It was given a project type: `atomic.Pointer[Config]`.
    Carrier,
}

#[derive(Clone)]
pub(crate) enum Ty<'g> {
    Unknown,
    /// Declared outside the project, so its members are too.
    Outside(Origin),
    /// A value that certainly has no members of the project: a number, a comparison.
    Plain,
    /// A type the project declares.
    Named {
        symbol: Symbol,
        key: TypeKey,
        kind: DeclKind,
    },
    /// A type whose members are written in place.
    Inline(TypeKey),
    /// The expression names the type itself, not a value of it.
    TypeName(Rc<Ty<'g>>),
    Module(Module),
    Pointer(Rc<Ty<'g>>),
    Sequence(Rc<Ty<'g>>),
    Channel(Rc<Ty<'g>>),
    Map(Rc<Ty<'g>>, Rc<Ty<'g>>),
    /// A function; the term only says in which file to read the signature. The key leads to the names that a namespace
    /// adds to a declared one.
    Function(Written<'g>, SignatureId, Option<TypeKey>),
    /// The results of calling such a function, when it has more than one.
    Results(Written<'g>, SignatureId),
    /// `Promise<T>`
    Promised(Rc<Ty<'g>>),
    /// Another type in each build.
    PerBuild(Rc<[Ty<'g>]>),
    /// What a type parameter stands for. Code inside the declaration that owns the parameter knows it by its
    /// constraint; anywhere else an argument or a default takes its place, which nothing here works out.
    Parameter {
        symbol: Symbol,
        constraint: Rc<Ty<'g>>,
    },
}

impl<'g> Ty<'g> {
    /// The type that a value has when this is its written type.
    pub(crate) fn value(self) -> Self {
        match self {
            Self::TypeName(ty) => ty.as_ref().clone(),
            other => other,
        }
    }

    pub(crate) fn type_name(self) -> Self {
        match self {
            Self::TypeName(_) => self,
            other => Self::TypeName(Rc::new(other)),
        }
    }

    pub(crate) fn awaited(self) -> Self {
        match self {
            Self::Promised(ty) => ty.as_ref().clone(),
            Self::Outside(Origin::Carrier) => Self::Unknown,
            other => other,
        }
    }

    /// Whether both are certainly one type.
    pub(crate) fn is_same(&self, other: &Self) -> bool {
        match (self, other) {
            // One type can have a declaration for each build.
            (Self::Named { key: left, .. }, Self::Named { key: right, .. }) => left == right,
            (Self::Inline(left), Self::Inline(right)) => left == right,
            (Self::Parameter { symbol: left, .. }, Self::Parameter { symbol: right, .. }) => left == right,
            (Self::Outside(left), Self::Outside(right)) => left == right,
            (Self::Plain, Self::Plain) => true,
            (Self::TypeName(left), Self::TypeName(right))
            | (Self::Pointer(left), Self::Pointer(right))
            | (Self::Sequence(left), Self::Sequence(right))
            | (Self::Promised(left), Self::Promised(right)) => left.is_same(right),
            _ => false,
        }
    }

    pub(crate) fn dereferenced(self) -> Self {
        match self {
            Self::Pointer(ty) => ty.as_ref().clone(),
            other => other,
        }
    }

    /// Whether an ECMAScript type has only members that nothing in the project declares.
    pub(super) fn is_of_platform(&self) -> bool {
        matches!(self, Self::Outside(_) | Self::Plain | Self::Sequence(_) | Self::Map(..) | Self::Promised(_))
    }

    /// Whether the type mentions, or may mention, a declaration of the project.
    pub(crate) fn touches_project(&self) -> bool {
        match self {
            Self::Outside(origin) => *origin == Origin::Carrier,
            Self::Plain => false,
            Self::TypeName(ty) | Self::Pointer(ty) | Self::Sequence(ty) | Self::Channel(ty) | Self::Promised(ty) => {
                ty.touches_project()
            }
            Self::Map(key, value) => key.touches_project() || value.touches_project(),
            _ => true,
        }
    }
}
