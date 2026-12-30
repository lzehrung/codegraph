//! What is known about the type of an expression, reduced to what decides its members.

use std::rc::Rc;

use crate::engine::facts::{DeclKind, SignatureId, TypePath, GENERIC};
use crate::engine::name::Name;
use crate::engine::tables::{FileId, PathKey, Symbol, ThingKey, UnitId, Written};

/// Something an import can bind as a whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Module {
    /// A Go package and one of its files.
    Package(UnitId, FileId),
    File(FileId),
    /// A directory that imports go on from, and that has no file of its own.
    Directory(PathKey),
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
    /// The type that code writes by this name. What it was given stands beside it ([`Ty::Applied`]).
    Named(Name),
    /// Something of a package that nobody here has read. It is not the project's, but what it has or gives can be.
    Unread,
    /// What such a package has or gives, or a type made of its types. It can be the project's.
    Handed,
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
        key: ThingKey,
        kind: DeclKind,
    },
    /// A type whose members are written in place, or one that only its members were asked of so far. That one can have a
    /// name: this is then the identity of its first declaration.
    Inline(ThingKey, Option<Symbol>),
    /// The expression names the type itself, not a value of it.
    TypeName(Rc<Ty<'g>>),
    /// A qualified contract with an explicit receiver, evaluated only on member lookup.
    Dispatch(Written<'g>),
    Module(Module),
    Pointer(Rc<Ty<'g>>),
    Sequence(Rc<Ty<'g>>),
    Channel(Rc<Ty<'g>>),
    Map(Rc<Ty<'g>>, Rc<Ty<'g>>),
    /// A function; the term only says in which file to read the signature. The path is that of a declared one, which can
    /// have names of its own, such as those that a namespace adds.
    Function(Written<'g>, SignatureId, Option<TypePath>),
    /// The results of calling such a function, when it has more than one.
    Results(Written<'g>, SignatureId),
    /// `Promise<T>`
    Promised(Rc<Ty<'g>>),
    /// Another type in each build.
    PerBuild(Rc<[Ty<'g>]>),
    /// What a type parameter stands for. Code inside the declaration that owns the parameter knows it by its
    /// constraint; anywhere else an argument or a default takes its place, which nothing here infers.
    Parameter {
        symbol: Symbol,
        /// Its position among the parameters of a Go declaration.
        index: usize,
        constraint: Rc<Ty<'g>>,
    },
    /// A generic type or function with what its parameters stand for, or a list that has a type at each place.
    Applied(Rc<Ty<'g>>, Rc<[Ty<'g>]>),
}

impl<'g> Ty<'g> {
    /// The type that a value has when this is its written type.
    pub(crate) fn value(self) -> Self {
        match self {
            Self::TypeName(ty) => ty.as_ref().clone(),
            Self::PerBuild(types) => Self::PerBuild(types.iter().cloned().map(Self::value).collect()),
            other => other,
        }
    }

    pub(crate) fn type_name(self) -> Self {
        match self {
            Self::TypeName(_) => self,
            other => Self::TypeName(Rc::new(other)),
        }
    }

    /// The written type whose values are this: `typeof value`. [`Self::value`] undoes it, also for a class, where
    /// [`Self::type_name`] would take the class for a name of its own values.
    pub(crate) fn as_written(self) -> Self {
        Self::TypeName(Rc::new(self))
    }

    /// A type written in a generic declaration, for these arguments of the declaration.
    pub(crate) fn with(&self, args: &Rc<[Self]>) -> Self {
        self.with_each(&[(0, args.clone())])
    }

    /// The same for several declarations around each other, each with the number of its first type parameter.
    pub(crate) fn with_each(&self, given: &[(usize, Rc<[Self]>)]) -> Self {
        let inner = |ty: &Rc<Self>| Rc::new(ty.with_each(given));
        let all = |types: &Rc<[Self]>| types.iter().map(|ty| ty.with_each(given)).collect();
        match self {
            Self::Parameter { index, .. } => {
                let own = given.iter().find(|(first, _)| (*first..first + GENERIC).contains(index));
                own.map_or(self.clone(), |(first, args)| args.get(index - first).cloned().unwrap_or(Self::Unknown))
            }
            // What a function gives back is only read when somebody calls it.
            Self::Function(..) | Self::Results(..) => match given {
                [(0, args)] => Self::Applied(Rc::new(self.clone()), args.clone()),
                _ => self.clone(),
            },
            Self::Applied(of, own) => Self::Applied(of.clone(), all(own)),
            Self::Promised(ty) => Self::Promised(inner(ty)),
            Self::TypeName(ty) => Self::TypeName(inner(ty)),
            Self::Pointer(ty) => Self::Pointer(inner(ty)),
            Self::Sequence(ty) => Self::Sequence(inner(ty)),
            Self::Channel(ty) => Self::Channel(inner(ty)),
            Self::Map(key, value) => Self::Map(inner(key), inner(value)),
            Self::PerBuild(types) => Self::PerBuild(all(types)),
            other => other.clone(),
        }
    }

    /// Whether it says something about type parameters, for which others can stand.
    pub(crate) fn is_generic(&self) -> bool {
        match self {
            Self::Parameter { .. } | Self::Function(..) | Self::Results(..) => true,
            Self::TypeName(ty) | Self::Pointer(ty) | Self::Sequence(ty) | Self::Channel(ty) | Self::Promised(ty) => {
                ty.is_generic()
            }
            Self::Map(key, value) => key.is_generic() || value.is_generic(),
            Self::Applied(_, args) | Self::PerBuild(args) => args.iter().any(Self::is_generic),
            _ => false,
        }
    }

    /// The generic type behind one with arguments, which decide nothing about the names of its members.
    pub(crate) fn unapplied(self) -> Self {
        match self {
            Self::Applied(ty, _) => ty.as_ref().clone(),
            other => other,
        }
    }

    /// The key of its members, and the identity of a declaration if it can have one.
    pub(super) fn thing(&self) -> Option<(ThingKey, Option<Symbol>)> {
        match *self {
            Self::Named { key, symbol, .. } => Some((key, Some(symbol))),
            Self::Inline(key, symbol) => Some((key, symbol)),
            _ => None,
        }
    }

    /// Whether both are certainly one type.
    pub(crate) fn is_same(&self, other: &Self) -> bool {
        match (self, other) {
            // What one build declares is another type than what the next one does, although both have one key.
            (Self::Named { key: left, symbol: one, .. }, Self::Named { key: right, symbol: other, .. }) => {
                left == right && one == other
            }
            (Self::Inline(left, _), Self::Inline(right, _)) => left == right,
            (Self::Parameter { symbol: left, .. }, Self::Parameter { symbol: right, .. }) => left == right,
            (Self::Outside(left), Self::Outside(right)) => left == right,
            (Self::Plain, Self::Plain) => true,
            (Self::Applied(left, given), Self::Applied(right, other)) => {
                left.is_same(right)
                    && given.len() == other.len()
                    && given.iter().zip(other.iter()).all(|(left, right)| left.is_same(right))
            }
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
        let of = if let Self::Applied(of, _) = self { of } else { self };
        !matches!(of, Self::Outside(Origin::Handed))
            && matches!(of, Self::Outside(_) | Self::Plain | Self::Sequence(_) | Self::Map(..) | Self::Promised(_))
    }

    /// Whether the type mentions, or may mention, a declaration of the project.
    pub(crate) fn touches_project(&self) -> bool {
        match self {
            Self::Outside(origin) => !matches!(origin, Origin::Closed | Origin::Open | Origin::Named(_)),
            Self::Plain => false,
            Self::TypeName(ty) | Self::Pointer(ty) | Self::Sequence(ty) | Self::Channel(ty) | Self::Promised(ty) => {
                ty.touches_project()
            }
            Self::Map(key, value) => key.touches_project() || value.touches_project(),
            Self::Applied(of, args) => of.touches_project() || args.iter().any(Self::touches_project),
            _ => true,
        }
    }
}
