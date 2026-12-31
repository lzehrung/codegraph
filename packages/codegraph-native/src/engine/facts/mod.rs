//! What one source file says, without a syntax tree and without knowledge of any other file.
//!
//! A language module walks the tree once and fills a [`FileFacts`]. Resolving, updates and answers only read facts, so
//! the tree is dropped as soon as they are built, and equal text always gives equal facts.

mod arms;
mod builder;
pub(crate) mod csharp;
mod docs;
pub(crate) mod ecma;
mod flow;
pub(crate) mod go;
pub(crate) mod jvm;
mod language;
mod lexical;
mod lower;
mod lowering;
pub(crate) mod python;
pub(crate) mod rust;
mod shape;
mod spelling;
mod stored;
mod tokens;

use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::Arc;

use crate::engine::arena::{Arena, Id};
use crate::engine::name::Name;
use crate::engine::rules::Rules;
use crate::engine::text::{LineStarts, Span};
pub(crate) use builder::{first_part, parts, Builder, EXPORTS_PATH, GLOBAL_PATH, ROOT_PATH, WHOLE};
pub(crate) use language::{Family, Language, JSON_GRAMMAR, LANGUAGES};
pub(crate) use lexical::{bound_around, has_parts};
pub(crate) use lower::{in_other_build, lower, words_of, Beside, LowerError, Script};
pub(crate) use shape::{Bound, ImportShape, NameShape, Print, GENERIC};
use stored::Later;
pub(crate) use stored::{AtRest, Bytes, Stored};
pub(crate) use tokens::{Kind, Roles};

/// For tests that lower a language of their own, or lower one with a rule missing.
#[cfg(test)]
pub(crate) mod testing {
    use std::cell::{Cell, RefCell};

    use super::{Arc, FileFacts, Language, Place, Roles, Rules, Term};

    pub(crate) use super::builder::{Builder, ROOT_PATH};
    pub(crate) use super::ecma::lower as lower_ecma;
    pub(crate) use super::flow::{Exit, Held};
    pub(crate) use super::tokens::{kinds_of, Tokens};

    /// The parts of a node as a list, for rules that pick them by their place.
    pub(crate) fn parts<'t>(node: tree_sitter::Node<'t>) -> Vec<tree_sitter::Node<'t>> {
        super::builder::parts(node).collect()
    }

    /// What goes wrong while a text is read.
    #[derive(Clone, PartialEq)]
    pub(crate) enum Defect {
        /// No rule exists for the kind of node.
        NoRule(String),
        /// The rule for the kind of node panics.
        Panics(String),
        /// In the text with this source, the rules forget that the name which starts there has this role as well.
        Forgets { source: Arc<str>, start: u32, role: Roles },
    }

    thread_local! {
        static DEFECT: RefCell<Option<Defect>> = const { RefCell::new(None) };
        static RULES: Cell<Option<fn(&str) -> FileFacts>> = const { Cell::new(None) };
        static TABLE: Cell<Option<&'static Rules>> = const { Cell::new(None) };
    }

    /// The text that the rules of a language read, with blanks for what the build leaves out.
    pub(crate) fn read_arms(language: Language, source: &str) -> String {
        let grammar = crate::languages::language_for_id(language.id()).unwrap();
        let tree = crate::parser_pool::parse_source(source, language.id(), &grammar).unwrap();
        let active = language.rules().symbols.and_then(|symbols| {
            super::arms::active(source, tree.root_node(), &symbols.hold, symbols.declare)
        });
        active.map_or(source.to_string(), |(text, _)| text)
    }

    /// Runs `work` as if every text were written in the language that `rules` read.
    pub(crate) fn with_rules<T>(rules: fn(&str) -> FileFacts, work: impl FnOnce() -> T) -> T {
        RULES.set(Some(rules));
        let result = work();
        RULES.set(None);
        result
    }

    /// Runs `work` as if every language answered the questions of the engine like this.
    pub(crate) fn with_table<T>(table: Rules, work: impl FnOnce() -> T) -> T {
        TABLE.set(Some(Box::leak(Box::new(table))));
        let result = work();
        TABLE.set(None);
        result
    }

    pub(crate) fn table() -> Option<&'static Rules> {
        TABLE.get()
    }

    pub(super) fn read_by_rules(source: &str) -> Option<FileFacts> {
        RULES.get().map(|rules| rules(source))
    }

    pub(crate) fn with_defect<T>(defect: Defect, work: impl FnOnce() -> T) -> T {
        DEFECT.set(Some(defect));
        let result = work();
        DEFECT.set(None);
        result
    }

    /// Runs `work` with a rule for the node kind that panics.
    pub(crate) fn with_broken_rule<T>(kind: &str, work: impl FnOnce() -> T) -> T {
        with_defect(Defect::Panics(kind.to_string()), work)
    }

    /// Gives a worker the defect and the rules of the thread that started it.
    pub(crate) fn in_worker<T>(work: impl Fn() -> T) -> impl Fn() -> T {
        let (defect, rules, table) = (DEFECT.with_borrow(Option::clone), RULES.get(), TABLE.get());
        move || {
            DEFECT.set(defect.clone());
            RULES.set(rules);
            TABLE.set(table);
            work()
        }
    }

    pub(super) fn is_removed(kind: &str) -> bool {
        DEFECT.with_borrow(|defect| match defect {
            Some(Defect::Panics(of)) => {
                assert!(of != kind, "the rule for {kind} is broken");
                false
            }
            Some(Defect::NoRule(of)) => of == kind,
            _ => false,
        })
    }

    /// Takes back what the rules made of one name in one role, as if none of them had thought of it.
    pub(super) fn forget(builder: &mut Builder) {
        let Some(Defect::Forgets { source, start, role }) = DEFECT.with_borrow(Option::clone) else { return };
        if *source != *builder.source {
            return;
        }
        let nameless = builder.name("");
        let facts = &mut builder.facts;
        let mut moved = Vec::new();
        for each in std::mem::take(&mut facts.uses).into_iter() {
            let is_lost = each.span.start == start && Roles::of(each.place, &facts.decls) == role;
            if let (Place::Declaration(decl), true) = (each.place, is_lost) {
                facts.decls[decl].name = nameless;
                builder.bindings.retain(|_, chain| chain.decls().all(|each| each != decl));
            }
            moved.push((!is_lost).then(|| facts.uses.push(each)));
        }
        for term in facts.terms.as_mut_slice() {
            if let Term::Name(id) = *term {
                *term = moved[id.index()].map_or(Term::Unknown, Term::Name);
            }
        }
    }
}

pub(crate) type NameId = Id<Names>;
pub(crate) type ScopeId = Id<Scope>;
pub(crate) type DeclId = Id<Decl>;
pub(crate) type UseId = Id<Use>;
pub(crate) type TermId = Id<Term>;
pub(crate) type SignatureId = Id<Signature>;
pub(crate) type ImportId = Id<Import>;
pub(crate) type ExportId = Id<Export>;
pub(crate) type AmongId = Id<Among>;

/// The names of a file, each once. A string of its own for each would take four times the room.
#[derive(Debug, Default)]
pub(crate) struct Names {
    names: Vec<Name>,
    /// All of them behind one another.
    texts: String,
    /// Where each text ends.
    ends: Vec<u32>,
}

impl Names {
    pub(crate) fn push(&mut self, name: Name, text: &str) -> NameId {
        self.names.push(name);
        self.texts.push_str(text);
        self.ends.push(self.texts.len() as u32);
        Id::new(self.names.len() - 1)
    }

    pub(crate) fn len(&self) -> usize {
        self.names.len()
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (NameId, Name)> + '_ {
        self.names.iter().enumerate().map(|(index, name)| (Id::new(index), *name))
    }

    pub(crate) fn name(&self, id: NameId) -> Name {
        self.names[id.index()]
    }

    fn text(&self, id: NameId) -> &str {
        let start = id.index().checked_sub(1).map_or(0, |before| self.ends[before]);
        &self.texts[start as usize..self.ends[id.index()] as usize]
    }

    fn shrink(&mut self) {
        self.names.shrink_to_fit();
        self.texts.shrink_to_fit();
        self.ends.shrink_to_fit();
    }
}

/// The identity of a type inside its unit: the hash of its path of names. It leaves out the file, so every
/// declaration of one type (a merged interface, the receiver of a Go method) has the same path.
///
/// Every name has two sides, told apart by the lowest bit: what a value of the type has, and what stands behind the
/// name itself, such as static members or the names of a namespace.
///
/// The second bit marks what only its own file can mean: a type without a name, one inside a function, and whatever they
/// contain. Two files can have such paths in common by chance, so [`crate::engine::tables::ThingKey`] keeps them apart.
/// The third one marks what each file can have a part of: what [`GLOBAL_PATH`] or a `declare module "name"` contains.
pub(crate) type TypePath = u64;

const OWN_FILE: TypePath = 1 << 1;

/// Whether only the file itself can mean the type, whatever unit it belongs to.
pub(crate) fn is_own_file(path: TypePath) -> bool {
    path & OWN_FILE != 0
}

/// The path of a type that only its own file can mean, from a hash that is unique in the file.
fn own_file_path(unique: u64) -> TypePath {
    of_values(unique) & !GLOBAL_PATH | OWN_FILE
}

/// The side of a path that holds the members of its values.
pub(crate) fn of_values(path: TypePath) -> TypePath {
    path & !1
}

/// The side of a path that holds what stands behind the name.
pub(crate) fn of_name(path: TypePath) -> TypePath {
    path | 1
}

/// The path of `name` inside a container.
pub(crate) fn path_of(container: TypePath, name: Name) -> TypePath {
    const MARKS: TypePath = OWN_FILE | GLOBAL_PATH;
    of_values(crate::engine::name::hash_of((container, name))) & !MARKS | container & MARKS
}

/// The identity of the `nth` declaration with one path, counted from 1.
pub(crate) fn numbered_path(path: TypePath, nth: u32) -> u64 {
    crate::engine::name::hash_of((path, nth))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ScopeKind {
    /// A whole file.
    Module,
    /// The body of a namespace, whose names others reach through the name of the namespace.
    Namespace,
    /// A function, method or function literal, with its parameters.
    Function,
    Block,
    /// The head of a type declaration, which holds its type parameters.
    Head,
    /// The body of a class. Its members are reached through a receiver, never by a bare name.
    Type,
}

/// The ways to write a function without a name, in the order in which Node knows them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Unnamed {
    Function,
    /// `() => value`
    Arrow,
    Lambda,
    Closure,
}

#[derive(Debug)]
pub(crate) struct Scope {
    pub parent: Option<ScopeId>,
    pub span: Span,
    pub kind: ScopeKind,
    /// The path that names declared directly in this scope have in front.
    pub container: TypePath,
    /// What a function is called that has no name. Callers of the graph are told.
    pub unnamed: Unnamed,
    /// Checked by the compiler but never run, such as the body of a Go blank function or the names in documentation.
    pub is_discarded: bool,
    /// The function or class this is the body of; nothing for a function literal.
    pub decl: Option<DeclId>,
    /// Where its own code begins. What a function writes before that is also there for whoever calls it.
    pub body: u32,
    /// Names this scope gets from elsewhere. Only resolving can tell which.
    pub opening: Option<Opening>,
}

/// Why a scope binds names its own text does not list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code, reason = "only the fit tests construct those of functions so far")]
pub(crate) enum Opening {
    /// Members of whatever type the term has are visible: a Kotlin lambda with receiver, C++ `using namespace`.
    MembersOf(TermId),
    /// One of the wildcard imports in this scope. They compete as a group.
    Globs(ImportId),
    /// The receiver of the parameter that this lambda is passed to, as the callee declares it.
    ReceiverOfArgument { call: TermId, argument: u32 },
    /// No rule says what the function opens, so a bare name in it can be a member of anything.
    Unsaid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum DeclKind {
    Function,
    Class,
    Interface,
    /// Any other named type.
    Type,
    Enum,
    Namespace,
    Variable,
    Label,
}

impl DeclKind {
    /// The side of its path that a declaration of the kind stands for: what its values have, or what is behind its name.
    fn side(self, path: TypePath) -> TypePath {
        let has_values = matches!(self, Self::Class | Self::Interface | Self::Type);
        if has_values {
            of_values(path)
        } else {
            of_name(path)
        }
    }

    /// What the name of such a declaration stands for, unless its content says otherwise.
    pub(crate) fn meaning(self, rules: &Rules) -> Meaning {
        match self {
            _ if rules.type_names.is_none() => Meaning::VALUE,
            Self::Interface | Self::Type => Meaning::TYPE,
            Self::Class => Meaning::VALUE | Meaning::TYPE,
            Self::Enum => Meaning::ANY,
            Self::Namespace => Meaning::VALUE | Meaning::NAMESPACE,
            Self::Function | Self::Variable | Self::Label => Meaning::VALUE,
        }
    }
}

/// What a name can stand for, combined with `|`.
///
/// In ECMAScript one spelling can name a type and a value that have nothing to do with each other, so the meaning is
/// part of every question about a name and of the identity of a declaration. A language with one space for all names
/// has values only.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Meaning(u8);

impl Meaning {
    pub(crate) const VALUE: Self = Self(1);
    pub(crate) const TYPE: Self = Self(1 << 1);
    /// What can stand before the dot in a written type.
    pub(crate) const NAMESPACE: Self = Self(1 << 2);
    pub(crate) const ANY: Self = Self(0b111);
    /// How many single meanings there are.
    pub(crate) const COUNT: usize = 3;

    /// The number of a single meaning.
    pub(crate) fn index(self) -> usize {
        self.0.trailing_zeros() as usize
    }

    pub(crate) fn overlaps(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    /// Its single meanings, the value first.
    pub(crate) fn each(self) -> impl Iterator<Item = Self> {
        [Self::VALUE, Self::TYPE, Self::NAMESPACE].into_iter().filter(move |one| self.overlaps(*one))
    }
}

impl std::ops::BitOr for Meaning {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

/// Properties of a declaration, combined with `|`. Six bytes occupy the padding in the facts and table rows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Flags([u16; 3]);

macro_rules! declaration_flags {
    ($($(#[$doc:meta])* $name:ident = $bit:literal,)*; $($reserved:ident = $slot:literal,)*) => {
        impl Flags {
            $($(#[$doc])* pub(crate) const $name: Self = Self::from_bits(1_u64 << $bit);)*

            #[cfg(test)]
            pub(crate) const DECLARED_BITS: &[(&str, u32)] = &[
                $((stringify!($name), $bit),)*
                $((stringify!($reserved), $slot),)*
            ];
        }
    };
}

declaration_flags! {
    /// Another file can name it.
    EXPORTED = 0,
    /// Declared in the body of a type and reached through a receiver.
    MEMBER = 1,
    METHOD = 2,
    /// Inside a function or a block, or a type parameter, so no other file can name it.
    LOCAL = 3,
    TYPE_PARAMETER = 4,
    /// A method whose first parameter is the type around it, not a value.
    CLASS_METHOD = 5,
    /// A Go field that also makes the members of its type available.
    EMBEDDED = 6,
    /// Another name for the same type.
    ALIAS = 7,
    PARAMETER = 8,
    /// A callable without a body: an overload, an abstract or an interface method.
    SIGNATURE = 9,
    /// A property written in an object type or an interface.
    STRUCTURAL = 10,
    /// Declared in a Go file that not every build has. Only the tables know, because the path decides as well.
    CONDITIONAL = 11,
    /// Holds a function although it is declared as a variable.
    CALLABLE = 12,
    /// Its uses find it, but no index lists it: a field of a type without a name, a type parameter that a receiver
    /// repeats.
    UNLISTED = 13,
    /// A method that says that another one stands behind it: `abstract`, `override`.
    OVERRIDABLE = 14,
    /// A binding that names can still reach but that an implicit public surface leaves out.
    IMPLICIT_PRIVATE = 15,
    /// An assignment exports it on a way that nobody follows, so other files can have it unseen.
    HANDED_OUT = 16,
    /// A class whose name gets another value later, or a variable that every script can give one ([`FileFacts::given`]).
    LOOSE = 17,
    /// Written with `private` or `protected`, so that no value of another type can stand in for one that has it.
    GUARDED = 18,
    /// A class with such a member or one with a `#`.
    NOMINAL = 19,
    /// Written with `?`, bound only on some paths, or inferred from the name of a tuple element.
    OPTIONAL = 20,
    /// A written name that can be found but is not part of a module outline.
    OUTLINE_HIDDEN = 21,
    /// Nobody outside finds it by its name: a later binding certainly takes its place before the scope ends, or the
    /// language itself starts it, like `init` in Go.
    REPLACED = 22,
    /// All declarations with the same path that say so are one thing if their files belong together: an interface that is
    /// written twice, an overload, a partial class.
    PART = 23,
    /// Another declaration with the same path can stand in its place: both arms of an `if` or of a `#if`.
    VARIANT = 24,
    /// The head scope of this method owns the uses of its computed key, but not its calls.
    COMPUTED_KEY = 25,
    /// The type of a field can prove it callable after name resolution.
    CHECK_CALLABLE = 26,
    /// Its scope is local to an expression; it does not bind a name in the enclosing body.
    EXPRESSION_LOCAL = 27,
    /// A member of the type, not an instance; a static method has no implicit receiver.
    STATIC = 28,
    /// A function available on a type that does not declare it.
    EXTENSION = 29,
    /// Column projection only: the declaration is inside a function.
    IN_FUNCTION = 30,
    /// The text marks a name with a prefix that is not part of its spelling.
    MARKED = 32,
    /// A value type that needs a different type to represent absence.
    VALUE_TYPE = 33,
    /// Only code in the declaring type can name this member.
    PRIVATE = 34,
    /// This declaration takes the place of a member of a base type.
    OVERRIDES = 35,
    /// This declaration is not visible from other projects.
    INTERNAL = 36,
    /// Not every form that can name this declaration is modeled.
    OPEN_USES = 37,
    /// A code generator can derive names from this declaration.
    GENERATED = 38,
    /// Something outside of the project finds this member by its name.
    MAPPED = 39,
    /// A derive or other attribute consumes the spelling.
    OBSERVABLE = 40,
    /// The kind printed in a list can differ from how the name is resolved.
    LIST_CLASS = 43,
    LIST_VARIABLE = 44,
    /// The binding in a pattern starts before the token that names its field too.
    PREFIXED = 42,
    /// A declaration published at the root of its unit, even from a nested scope in another file.
    ROOT_EXPORT = 46,
    /// A call can introduce a new binding under the name of an argument.
    REBINDS = 47,
    ;
}

impl Flags {
    pub(crate) const WIDTH: u32 = 48;

    pub(crate) const fn from_bits(bits: u64) -> Self {
        Self([bits as u16, (bits >> 16) as u16, (bits >> 32) as u16])
    }

    pub(crate) const fn bits(self) -> u64 {
        let [low, mid, high] = self.0;
        low as u64 | (mid as u64) << 16 | (high as u64) << 32
    }

    pub(crate) fn has(self, flag: Self) -> bool {
        self.bits() & flag.bits() != 0
    }

    pub(crate) fn remove(&mut self, flag: Self) {
        *self = Self::from_bits(self.bits() & !flag.bits());
    }
}

impl std::ops::BitOr for Flags {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self::from_bits(self.bits() | other.bits())
    }
}

impl std::ops::BitOrAssign for Flags {
    fn bitor_assign(&mut self, other: Self) {
        *self = *self | other;
    }
}

/// How a declaration gets its type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Typing {
    Unknown,
    /// The term is a written type.
    Written(TermId),
    /// The term is the expression whose value it holds.
    Value(TermId),
}

#[derive(Debug)]
pub(crate) struct Decl {
    pub name: NameId,
    /// The name token.
    pub span: Span,
    /// Shared by the names of one statement.
    pub doc: Option<Arc<str>>,
    pub kind: DeclKind,
    pub meaning: Meaning,
    pub flags: Flags,
    pub scope: ScopeId,
    /// The path of the named declaration around it: for a member, its type.
    pub container: TypePath,
    /// The path of this declaration, the container of what is declared inside it.
    pub path: TypePath,
    /// The path made unique within the file ([`FileFacts::namesakes`]). It survives every edit that does not rename,
    /// move or duplicate the name.
    pub stable: u64,
    /// A bare name sees the declaration only from this offset on.
    pub visible_from: u32,
    pub typing: Typing,
    pub signature: Option<SignatureId>,
    /// The declaration a reader means by this one, when a branch only narrows its type (a Go type-switch clause).
    pub narrows: Option<DeclId>,
    /// The declaration with a body that this overload belongs to.
    pub implementation: Option<DeclId>,
}

/// Where an identifier stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Place {
    /// It is the name token of a declaration.
    Declaration(DeclId),
    /// It is looked up in the scopes around it.
    Bare,
    /// `term.name`
    Member(TermId),
    /// The key of a literal of the type the term names.
    Key(TermId),
    /// Such a key where only the type, which can stand in another file, says whether it is one or an ordinary name.
    KeyOrName(TermId),
    /// The name an import takes from the other file.
    Import(ImportId),
    /// The name an import binds here.
    ImportAlias(ImportId),
    /// The name under which something is exported, when it differs from the exported name.
    ExportAlias(ExportId),
    /// The name an `export ... from` takes from the other file.
    ReExport(ExportId),
    Label,
    /// The label of an argument in the call that is the term.
    Argument(TermId),
    /// The token declares something, and names the member of the term as well if there is one. The two are one thing then.
    Also(TermId),
    /// The address of a module, which names all of it: `from "./other"`, `require("./other")`. Nothing stands for an export
    /// clause, which is no import.
    Address(Option<ImportId>),
    /// It names no declaration, and a rule knows why.
    Excluded(Exclusion),
    /// No rule took the name, so it can be a use or a declaration of anything.
    Unplaced,
    /// An unread token with a possible path. Only a reader asking for a likely answer follows it.
    Hint(Option<TermId>),
}

/// Why a name is no reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Exclusion {
    /// `_` takes a value and names nothing.
    Blank,
    /// The name in a package clause belongs to the package, not to a declaration.
    PackageClause,
    /// It only describes: the key of an index signature, an element of a tuple type.
    Description,
    /// It is addressed to the loader, not to code: `with { type: "json" }`.
    LoaderOption,
}

/// What an identifier is used for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Usage {
    Read,
    Write,
    /// Called with this many arguments; nothing when a spread hides the number.
    Call(Option<u16>),
    Construct(Option<u16>),
    /// A record literal constructs a value but names a type.
    Literal,
    Type,
    /// Before the dot in a written type.
    Qualifier,
    /// Named in an import or export clause, which takes everything that has the name.
    Either,
    /// The name of an element that refers to a value, not a built-in tag.
    ElementName,
    /// Named in a list of strings that says what the module gives away, or in one that has to repeat the name of its variable.
    /// It takes a new name, and no reader is told about it.
    Listed,
    /// Put around the next declaration of the scope: `@name`.
    Decorator,
    /// What may be a use of the name: a string that can hold another one, as in `object[flag ? "one" : "two"]`, or a name
    /// in the text around a script or in a part that only another build reads.
    Perhaps,
}

impl Usage {
    /// The meanings under which a name in such a place is looked up.
    pub(crate) fn meaning(self, rules: &Rules) -> Meaning {
        match self {
            _ if rules.type_names.is_none() => Meaning::VALUE,
            Self::Construct(_) => rules.type_names.unwrap_or(Meaning::VALUE),
            Self::Type | Self::Literal => Meaning::TYPE,
            Self::Qualifier => Meaning::NAMESPACE,
            Self::Either => Meaning::ANY,
            _ => Meaning::VALUE,
        }
    }
}

/// What the scopes of the file itself say about a bare name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Lexical {
    Free,
    Local(DeclId),
    /// The name in scope is an import's.
    Import(ImportId),
    /// One of several, and each can be in force there.
    Among(AmongId),
    /// A name that no rule took stands in a scope nearer than any declaration, and could be one.
    Unsure,
}

/// What gives a name a meaning in a scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Binder {
    Decl(DeclId),
    Import(ImportId),
    /// The `from kit import *` among these imports, which run behind the others. If a module has the name, whatever stood
    /// for it before is gone, unless the import runs before `sure` or not on every way.
    Stars {
        from: u32,
        sure: u32,
        to: u32,
    },
}

/// The bindings of one name that can be in force where it is used.
#[derive(Debug)]
pub(crate) struct Among {
    /// Each of them on some way. A reader is shown the first.
    pub each: Vec<Binder>,
    /// It can be something else as well.
    pub is_open: bool,
}

/// One role of one identifier token. A token with two roles is two uses with the same span, the one a reader means
/// first.
#[derive(Debug)]
pub(crate) struct Use {
    pub name: NameId,
    pub span: Span,
    pub scope: ScopeId,
    pub place: Place,
    pub usage: Usage,
    pub lexical: Lexical,
    /// The innermost open scope between this use and its lexical answer, which can bind the name first.
    pub opened: Option<ScopeId>,
    /// Whether a space, a tab or a quote stands directly before the token. Its first role says so.
    pub is_spaced: bool,
    /// The syntax is plausible but may be interpreted by an unread construct.
    pub tentative: bool,
}

impl Use {
    /// No role is known well enough to rule out any declaration.
    pub(crate) fn is_unplaced(&self) -> bool {
        matches!(self.place, Place::Unplaced | Place::Hint(_))
    }

    /// An unplaced use that cannot declare anything, such as a macro token or a name in an inactive arm.
    pub(crate) fn is_unplaced_use(&self) -> bool {
        self.place == Place::Unplaced && self.usage == Usage::Perhaps
    }

    /// Whether nobody knows what the name is, so that it can also declare something here.
    pub(crate) fn can_declare(&self) -> bool {
        self.place == Place::Unplaced && self.usage != Usage::Perhaps
    }
}

/// A run of terms in [`FileFacts::lists`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct List {
    start: u32,
    len: u32,
}

impl List {
    pub(crate) fn range(self) -> std::ops::Range<usize> {
        self.start as usize..(self.start + self.len) as usize
    }
}

/// What an item of a list says besides its term: an argument to the call, or a parameter to its callers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Tag<N = NameId, D = DeclId> {
    /// The name that a call can write in front of the value.
    pub label: Option<N>,
    /// The parameter that such a call means. Two functions of one name have a parameter each, and inside a function it can
    /// have another name than outside.
    pub parameter: Option<D>,
    pub marks: Marks,
}

impl<N, D> Default for Tag<N, D> {
    fn default() -> Self {
        Self { label: None, parameter: None, marks: Marks::default() }
    }
}

impl Tag {
    /// The tag as other files know it.
    pub(crate) fn shared(&self, facts: &FileFacts) -> Tag<Name, u64> {
        let parameter = self.parameter.map(|id| facts.decls[id].stable);
        Tag { label: self.label.map(|label| facts.name(label)), parameter, marks: self.marks }
    }
}

/// How a value gets from a call to a parameter, combined with `|`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Marks(u16);

#[allow(dead_code, reason = "`BEHIND` waits for a language with functions behind the brackets")]
impl Marks {
    /// The parameter has a value of its own.
    pub(crate) const OPTIONAL: Self = Self(1);
    /// The parameter takes any number of values, or the argument stands for any number.
    pub(crate) const MANY: Self = Self(1 << 1);
    /// Only a label leads to the parameter.
    pub(crate) const ONLY_NAMED: Self = Self(1 << 2);
    /// The parameter takes whatever label no other one has.
    pub(crate) const ANY_NAME: Self = Self(1 << 3);
    /// The argument stands behind the brackets and goes to the last parameter.
    pub(crate) const BEHIND: Self = Self(1 << 4);
    /// What stands before the dot of the callee takes the parameter, if it is a value.
    pub(crate) const RECEIVER: Self = Self(1 << 5);
    /// Code passes a variable and not its value: `out`, `ref`.
    pub(crate) const PLACE: Self = Self(1 << 6);
    /// The parameter takes a value of any type, although its own type is unknown: `dynamic`.
    pub(crate) const ANY_TYPE: Self = Self(1 << 7);
    /// The parameters must repeat the components of their enclosing type.
    pub(crate) const REPEATS: Self = Self(1 << 8);

    pub(crate) fn has(self, mark: Self) -> bool {
        self.0 & mark.0 != 0
    }
}

impl std::ops::BitOr for Marks {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

/// The tags of the items of one list, out of those of all lists by the place of the item.
pub(crate) fn tags_in<T>(tags: &[(u32, T)], list: List) -> &[(u32, T)] {
    let first = tags.partition_point(|(item, _)| *item < list.start);
    let count = tags[first..].partition_point(|(item, _)| *item < list.start + list.len);
    &tags[first..first + count]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Literal {
    String,
    Number,
    Bool,
    Nothing,
    Other,
}

/// Which part of a collection an element term means.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Part {
    Key,
    Value,
    /// What a loop over it gives, which are the keys of a map.
    Each,
    /// What the name at this place takes: `first, second = pair`.
    Nth(u32),
    /// What remains after the preceding elements of a pattern.
    Rest,
}

/// A written type or a value expression, reduced to what decides its members. One form serves both, because in many
/// grammars only resolving can tell a conversion `T(x)` from a call or `[]T` from an index.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Term {
    Unknown,
    Name(UseId),
    /// The receiver of the class body with this path. `instance` is false in static members.
    This {
        class: TypePath,
        instance: bool,
    },
    Literal(Literal),
    Call {
        callee: TermId,
        args: List,
    },
    /// `new T()`. A class from outside can hand on what it is given: `new Map([["app", app]])`.
    Construct(TermId, List),
    /// An instance `super` reaches prototype methods, not per-instance fields.
    InstanceSuper(TermId),
    /// A value of the written type: a cast, an assertion, a composite literal.
    Cast(TermId),
    Element {
        of: TermId,
        part: Part,
    },
    /// One of several values: a tuple member, one of a call's results.
    Item {
        of: TermId,
        index: u32,
        count: u32,
    },
    Address(TermId),
    Dereference(TermId),
    /// The type of the first operand that has one: arithmetic, a conditional.
    Either(TermId, TermId),
    Await(TermId),
    Function(SignatureId),
    /// A type or object whose members are written in place; their container is the path.
    Inline(TypePath),
    Pointer(TermId),
    Sequence(TermId),
    /// Like a sequence, except that walking it gives elements and no positions.
    Channel(TermId),
    Map(TermId, TermId),
    Union(List),
    /// One of several values, where [`Self::Union`] is a written type. A value can be a class itself.
    OneOf(List),
    Applied {
        base: TermId,
        args: List,
    },
    /// The constraint of a type's parameter, for a declaration that repeats that parameter under its own name.
    ConstraintOf {
        base: TermId,
        index: u32,
    },
    /// `typeof value`
    TypeOf(TermId),
    /// The module that an import loads as a value: `require("./other")`, `import("./other")`.
    Loaded(ImportId),
    /// The object that holds the exports of the module itself.
    Exports,
    /// A method parameter whose usual value is only known if the method keeps its receiver.
    Receiver {
        method: DeclId,
        value: TermId,
    },
    /// A local keeps its type unless the call can bind the name anew.
    After { call: UseId, value: TermId },
    /// A qualified selector: the named contract and the expression supplying the receiver.
    Dispatch(TermId, TermId),
    /// The namespace with this path, in whichever files its parts stand.
    Space(TypePath),
    /// A type that is a word of the language: `int`.
    BuiltIn(NameId),
    /// A value whose member is selected in the context of a written function type.
    WithTarget {
        value: TermId,
        target: TermId,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Signature {
    /// The type of the receiver, where a function is written outside it: a Go method, a function type `T.() -> R`.
    pub receiver: Option<TermId>,
    pub params: List,
    pub results: List,
    pub min_args: u16,
    pub construct_only: bool,
    /// Nothing for a variadic function.
    pub max_args: Option<u16>,
}

impl Signature {
    /// Whether a call can pass this many arguments.
    pub(crate) fn takes(&self, count: u16) -> bool {
        self.min_args <= count && self.max_args.is_none_or(|most| count <= most)
    }
}

/// A single constraint may be written for several consecutive type parameters.
#[derive(Debug)]
pub(crate) struct Constraint {
    pub decl: DeclId,
    pub first: u32,
    pub end: u32,
    pub term: TermId,
}

/// How a type gets members that its own body does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum BaseKind {
    /// Members one level further away: an embedded field or interface.
    Embeds,
    Extends,
    /// One part of `A & B`, which has the members of all parts.
    Joins,
    /// A contract. It gives the type no members.
    Implements,
    /// One of these two, and the declaration says which: the first one of `class Box : IShape`. The name looks like that of an
    /// interface, which is no more than a custom.
    Either,
    /// Another name for the same type.
    Same,
    /// A new type with the fields, but not the methods, of the written one.
    Defines,
    /// The other way around: what stands in this block belongs to the written type, as in `impl Type {}`.
    Adds,
    /// No type at all: some code can give values of the written one any attribute, as in `vars(box).update(more)`.
    Opens,
    /// A member taken as a value or called with an explicit receiver.
    ReceiverUse(NameId),
    /// An imported member published by a namespace under its own path.
    Forwards,
}

#[derive(Clone, Debug)]
pub(crate) struct Base {
    pub of: TypePath,
    pub kind: BaseKind,
    pub term: TermId,
    /// The written base, for the edge that cites it.
    pub at: Option<Span>,
    pub scope: ScopeId,
    /// Like [`Import::place`].
    pub place: u32,
}

/// What an import takes from the module, with a name by its number in the file or as every file knows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum ImportKind<N = NameId> {
    Namespace,
    Named(N),
    Default,
    /// `import name = require("./other")`: the value that the module exports as a whole, or else all of its names.
    Whole,
    /// Every exported name becomes a bare name here.
    Star,
    /// Nothing is bound.
    Effect,
    /// The same for a package around the module of another import. It is named on the way, and nobody asks for more of it.
    Around,
    /// The module is a value, from `require("x")` or `import("x")`, and nothing follows where the value goes.
    Dynamic,
}

impl ImportKind {
    pub(crate) fn shared(self, facts: &FileFacts) -> ImportKind<Name> {
        match self {
            Self::Namespace => ImportKind::Namespace,
            Self::Named(name) => ImportKind::Named(facts.name(name)),
            Self::Default => ImportKind::Default,
            Self::Whole => ImportKind::Whole,
            Self::Star => ImportKind::Star,
            Self::Effect => ImportKind::Effect,
            Self::Around => ImportKind::Around,
            Self::Dynamic => ImportKind::Dynamic,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Import {
    pub from: Box<str>,
    pub kind: ImportKind,
    /// The bound name as written; a Go import without one binds the package's own name.
    pub local: Option<NameId>,
    pub local_span: Option<Span>,
    pub imported_span: Option<Span>,
    pub type_only: bool,
    pub way: Way,
    /// Where the local name is known: the module, or the function around a `require`.
    pub scope: ScopeId,
    /// Whether code gives the local name another value, so that nobody knows what it stands for.
    pub is_rebound: bool,
    pub standing: Standing,
    /// Where it stands in the text, like the span of a use or a declaration, so that a name can be looked up as of there.
    /// What came before it decides what `import *`, `using` and `#include` bring along.
    pub place: u32,
}

impl Import {
    /// An import that binds nothing yet. [`Builder::import`] says where it stands.
    pub(crate) fn new(from: Box<str>, kind: ImportKind, scope: ScopeId) -> Self {
        let (local, local_span, imported_span) = (None, None, None);
        let (type_only, is_rebound, way, standing, place) = (false, false, Way::Plain, Standing::Sole, 0);
        Self { from, kind, local, local_span, imported_span, type_only, way, scope, is_rebound, standing, place }
    }

    pub(crate) fn by_require(&self) -> bool {
        self.way == Way::Require
    }
}

/// How a file comes to load what an import names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Way {
    Plain,
    /// Written with `require`, which can lead to another file of a package.
    Require,
    /// Only the tests of the file need it, so the file does not depend on what it leads to.
    ForTests,
    /// It stands inside of another statement, which may never run.
    Within,
}

/// What is left of an import when its scope has run, which is when other files ask for its name. [`Flags::VARIANT`] and
/// [`Flags::REPLACED`] say the same of a declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Standing {
    /// Nothing else gives the name another meaning.
    Sole,
    /// Something else does on another way through the code.
    Shared,
    /// Something later certainly does.
    Replaced,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExportTarget {
    /// A name of this module, declared or imported.
    Local(NameId),
    /// A declaration that only the export itself makes: `exports.name = value`, `export default value`.
    Own(DeclId),
    /// Something that nobody here knows.
    Open,
    From {
        from: Box<str>,
        imported: NameId,
    },
    Namespace {
        from: Box<str>,
    },
    Star {
        from: Box<str>,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct Export {
    /// The name other files use; absent for `export *`.
    pub name: Option<NameId>,
    pub target: ExportTarget,
    pub type_only: bool,
    /// Whether the name stays when what it stands for gets another one: `export { name as name }`, and in CommonJS
    /// `exports.name = name` and `module.exports = { name }`, where it is a property.
    pub is_kept: bool,
}

/// Something that must hold for a Go file to be in a build. Two files with equal conditions are always built together.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum BuildTag {
    Is(Box<str>),
    Not(Box<str>),
    /// A constraint that is no single tag, as it is written.
    Other(Box<str>),
    /// The package is built for its tests, which only a file name asks for.
    Test,
}

/// What must hold for code to be in a build, as the code itself says it.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Condition {
    /// A word, or a setting with its value: `unix`, `feature = "tls"`.
    Is(Box<str>),
    /// None of these, one of them, or all.
    Not(Vec<Condition>),
    Any(Vec<Condition>),
    All(Vec<Condition>),
}

impl Condition {
    /// Whether every build meets one of both, and none meets both.
    pub(crate) fn is_opposite(&self, other: &Self) -> bool {
        let is_not = |one: &Self, other: &Self| matches!(one, Self::Not(each) if matches!(&each[..], [only] if only == other));
        is_not(self, other) || is_not(other, self)
    }
}

/// A written public-name list, independently of the facts used for name lookup and rename.
#[derive(Clone, Debug, Default)]
pub(crate) enum PublicApi {
    #[default]
    Implicit,
    Unchecked,
    Listed(Vec<NameId>),
}

/// What one text says. Here is what places the file among others and what an index shows of its imports.
#[derive(Clone, Debug)]
pub(crate) struct FileFacts {
    pub language: Language,
    pub lines: LineStarts,
    /// The same ones for an open file and a closed one.
    pub names: Arc<Names>,
    pub bases: Vec<Base>,
    pub imports: Arena<Import>,
    pub exports: Arena<Export>,
    pub public_api: PublicApi,
    /// The outermost ranges the parser could not read.
    pub errors: Vec<Span>,
    /// The name in the package clause.
    pub package: Option<NameId>,
    pub build_tag: Option<BuildTag>,
    /// Whether the file is a module rather than a script whose declarations are global.
    pub is_module: bool,
    /// Whether nothing but the words of the text is known ([`lower`] says why).
    pub is_opaque: bool,
    /// Whether others can take something from the file that comes from elsewhere.
    pub passes_on: bool,
    /// Whether others can get something from the file without an import.
    pub shares: bool,
    /// Whether nothing in the file says what a name may hold, so that it holds whatever code gives it.
    pub is_untyped: bool,
    /// What TypeScript found in the text around a script. The engine only keeps it with the rest that the text says.
    pub note: Option<Box<str>>,
    /// Most facts leave these at rest. See [`Later`].
    pub(super) details: Later,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ProjectedSpelling {
    Source,
    /// A generated spelling that would change with the source name.
    Derived,
    /// An independent, explicitly assigned name.
    Pinned,
}

/// Another surface of a declaration, visible only through a projected lookup.
/// Without a container it belongs to the file's qualified module.
#[derive(Debug)]
pub(crate) struct Projection {
    pub decl: DeclId,
    pub owner: Option<TypePath>,
    pub name: NameId,
    pub usage: Usage,
    pub flags: Flags,
    pub spelling: ProjectedSpelling,
}

/// The rest of the facts, and most of them: what only questions about the code of the file need.
#[derive(Debug, Default)]
pub(crate) struct Details {
    pub scopes: Arena<Scope>,
    pub decls: Arena<Decl>,
    /// Every name in the file, in source order.
    pub uses: Arena<Use>,
    pub terms: Arena<Term>,
    /// Alternative readings for go-to-definition alone, sorted by term. They never enter the proof of a use.
    pub hints: Vec<(TermId, Term)>,
    pub lists: Vec<TermId>,
    /// What an item of the lists says besides its term, by its place. Most say nothing.
    pub tags: Vec<(u32, Tag)>,
    pub among: Arena<Among>,
    pub signatures: Arena<Signature>,
    pub constraints: Vec<Constraint>,
    /// Names in comments that the compiler reads as code, and whether each can only be the name of a parameter.
    pub documented: Vec<(NameId, bool)>,
    /// The names that strings spell, by which code can look for a member.
    pub quotes: Vec<(NameId, Span)>,
    /// Other words that code can write for a declaration. Of a word that nobody understood, no more is known.
    pub also: Vec<(DeclId, NameId)>,
    pub projections: Vec<Projection>,
    /// A use can have an extra spelling when another source language names it.
    pub use_names: Vec<(NameId, NameId)>,
    /// The names that code gives a value for an object that nobody here knows, or that no scope declares:
    /// `window.app = new App()`.
    pub given: Vec<NameId>,
    /// What only another build declares and a call can run there, by the scope around the `#if`. Sorted by both.
    pub elsewhere: Vec<(ScopeId, NameId)>,
    /// Types whose member names feed computed names or lookups.
    pub derived: Vec<TermId>,
    /// From where on in the text which condition is in force, if there is one. The next entry ends it.
    pub conditions: Vec<(u32, Option<Condition>)>,
    /// Declarations that the tables can lead to, by their stable identity.
    pub(super) by_stable: Vec<(u64, DeclId)>,
}

/// They are read like any other field of the facts.
impl Deref for FileFacts {
    type Target = Details;

    fn deref(&self) -> &Details {
        &self.details
    }
}

impl DerefMut for FileFacts {
    fn deref_mut(&mut self) -> &mut Details {
        &mut self.details
    }
}

/// By what [`Details::elsewhere`] is sorted.
pub(super) fn elsewhere_key((scope, name): &(ScopeId, NameId)) -> (usize, usize) {
    (scope.index(), name.index())
}

/// Whether it only says how to call something of the same name that has a body.
pub(crate) fn is_overload(decl: &Decl) -> bool {
    decl.flags.has(Flags::SIGNATURE) && decl.flags.has(Flags::PART)
}

/// Whether only a bare name inside its own scope can mean the declaration. A member of a type that a function writes in
/// its signature is used wherever the function is, and code in a function can export a name of it.
pub(crate) fn is_inner(decl: &Decl) -> bool {
    decl.flags.has(Flags::LOCAL) && !decl.flags.has(Flags::MEMBER | Flags::EXPORTED)
}

/// The name that a called or written type comes down to: `(*kit.Box[int])` is `Box`.
pub(crate) fn name_in(facts: &FileFacts, term: TermId) -> Option<UseId> {
    match facts.terms[term] {
        Term::Name(name) => Some(name),
        Term::Pointer(inner) | Term::Dereference(inner) | Term::Applied { base: inner, .. } => name_in(facts, inner),
        _ => None,
    }
}

/// Whether anything can lead other files to the declaration. An object can come from a class inside a function.
pub(crate) fn is_reachable(decl: &Decl) -> bool {
    !is_inner(decl) || decl.kind == DeclKind::Class
}

/// What a text between quotes says.
pub(crate) fn unquoted(text: &str) -> Box<str> {
    spelling::canonical(&text[1..text.len() - 1]).into()
}

/// The number of arguments or parameters, or nothing for more than anybody counts.
fn count(items: usize) -> Option<u16> {
    u16::try_from(items).ok()
}

impl FileFacts {
    pub(crate) fn rules(&self) -> &'static Rules {
        self.language.rules()
    }

    pub(crate) fn name(&self, id: NameId) -> Name {
        self.names.name(id)
    }

    pub(crate) fn text(&self, id: NameId) -> &str {
        self.names.text(id)
    }

    pub(crate) fn list(&self, list: List) -> &[TermId] {
        &self.lists[list.range()]
    }

    pub(crate) fn decl_with_stable(&self, stable: u64) -> Option<DeclId> {
        let at = self.by_stable.binary_search_by_key(&stable, |(key, _)| *key).ok()?;
        Some(self.by_stable[at].1)
    }

    /// The declarations of a name directly in a container that other files can name too, in source order: first the types,
    /// then everything else.
    pub(crate) fn declared_in(&self, container: TypePath, name: Name) -> impl Iterator<Item = DeclId> + '_ {
        let path = path_of(container, name);
        let on_side = move |path| (1..).map_while(move |nth| self.decl_with_stable(numbered_path(path, nth)));
        on_side(path).chain(on_side(of_name(path)))
    }

    /// The first declaration with a path, if other files can lead to it.
    pub(crate) fn first_with_path(&self, path: TypePath) -> Option<DeclId> {
        self.decl_with_stable(numbered_path(path, 1))
    }

    /// The bases that are only known when the code runs: `make(Base)`, a parameter, a variable with one of two classes.
    /// What a literal copies, `{ ...make() }`, is written as no base.
    pub(crate) fn made_bases(&self) -> impl Iterator<Item = &Base> {
        let written = self.bases.iter().filter(|base| base.kind == BaseKind::Extends && base.at.is_some());
        written.filter(|base| self.is_made(base.term, 0))
    }

    fn is_made(&self, term: TermId, depth: u32) -> bool {
        let is_made_decl = |decl: DeclId| match self.decls[decl].typing {
            _ if matches!(self.decls[decl].kind, DeclKind::Class | DeclKind::Interface | DeclKind::Type) => false,
            // Names can stand for each other in a circle.
            Typing::Value(value) if depth < 8 => self.is_made(value, depth + 1),
            _ => true,
        };
        let is_bare = |id: &UseId| self.uses[*id].place == Place::Bare;
        match self.terms[term] {
            Term::Name(id) => match self.uses[id].lexical {
                Lexical::Local(decl) if is_bare(&id) => is_made_decl(decl),
                Lexical::Among(among) => {
                    self.among[among].each.iter().any(|each| matches!(each, Binder::Decl(decl) if is_made_decl(*decl)))
                }
                _ => false,
            },
            Term::Applied { base, .. } | Term::Cast(base) | Term::TypeOf(base) => self.is_made(base, depth),
            Term::Inline(_) | Term::This { .. } | Term::Literal(_) | Term::Sequence(_) => false,
            _ => true,
        }
    }

    /// The stable identity of the first declaration with a path, in whichever file.
    pub(crate) fn first_stable(path: TypePath) -> u64 {
        numbered_path(path, 1)
    }

    /// Whether whoever imports the file by itself gets it as a whole, as with a component.
    pub(crate) fn stands_for_itself(&self) -> bool {
        self.exports.iter().any(|(_, each)| matches!(&each.target, ExportTarget::Namespace { from } if from.is_empty()))
    }

    /// The declaration at the token of a [`Place::Also`], which is the role before it. Nothing for any other place.
    pub(crate) fn declared_with(&self, id: UseId) -> Option<DeclId> {
        let Place::Also(_) = self.uses[id].place else { return None };
        let before = &self.uses.as_slice()[id.index().checked_sub(1)?];
        match before.place {
            Place::Declaration(decl) if before.span == self.uses[id].span => Some(decl),
            _ => None,
        }
    }

    /// The use that is the name token of a declaration.
    pub(crate) fn declaring_use(&self, id: DeclId) -> Option<UseId> {
        let uses = self.uses.as_slice();
        let start = self.decls[id].span.start;
        let first = uses.partition_point(|each| each.span.start < start);
        let mut here = (first..uses.len()).take_while(|&index| uses[index].span.start == start);
        here.find(|&index| uses[index].place == Place::Declaration(id)).map(Id::new)
    }

    /// Whether the scopes of the file prove that a use means something inside a function, so that it has nothing to do with
    /// what other files see.
    pub(crate) fn is_confined(&self, each: &Use) -> bool {
        let is_inside = match (each.place, each.lexical) {
            (Place::Declaration(decl), _) => is_inner(&self.decls[decl]),
            // An export clause passes on everything that has the name.
            (Place::Bare, Lexical::Local(decl)) => {
                // Overload selection can prefer a member to a local of the same name, as in `int f = f()`.
                let picked = matches!(each.usage, Usage::Call(_)) && self.rules().overloads.is_some() && self.rules().picks.is_some();
                is_inner(&self.decls[decl]) && each.opened.is_none() && each.usage != Usage::Either && !picked
            }
            (Place::Label | Place::Excluded(_) | Place::Address(_), _) => true,
            _ => false,
        };
        is_inside && !self.is_broken(each.span)
    }

    /// Whether the parser could not read the text at a place, or only guessed what stands there.
    pub(crate) fn is_broken(&self, at: Span) -> bool {
        let first = self.errors.partition_point(|error| error.end <= at.start);
        self.errors.get(first).is_some_and(|error| error.overlaps(at))
    }

    /// The declarations of the same name in the same place, itself included and whatever they mean. An ECMAScript compiler
    /// has one symbol for them.
    pub(crate) fn same_name(&self, id: DeclId) -> Vec<DeclId> {
        let decl = &self.decls[id];
        let is_head = |other: &Decl| self.scopes[other.scope].kind == ScopeKind::Head;
        if decl.flags.has(Flags::LOCAL) && !decl.flags.has(Flags::MEMBER) {
            let is_here = |other: &Decl| {
                // The parts of a merged interface repeat its type parameters.
                let is_repeated = is_head(decl) && is_head(other) && other.container == decl.container;
                other.name == decl.name && other.narrows.is_none() && (other.scope == decl.scope || is_repeated)
            };
            self.decls.iter().filter(|(_, other)| is_here(other)).map(|(id, _)| id).collect()
        } else {
            self.declared_in(decl.container, self.name(decl.name)).collect()
        }
    }

    /// The declarations of the file that are one thing with this one, itself included: overloads, a merged interface, a
    /// class and the namespace that adds to it. A type and a value that only share the spelling are two things.
    pub(crate) fn namesakes(&self, id: DeclId) -> Vec<DeclId> {
        let mut found = self.same_name(id);
        // Whatever shares a meaning with one of them belongs to all: a class joins an interface and a namespace.
        let mut meaning = self.decls[id].meaning;
        loop {
            let others = found.iter().map(|other| self.decls[*other].meaning).filter(|other| other.overlaps(meaning));
            let wider = others.fold(meaning, |all, other| all | other);
            if wider == meaning {
                break;
            }
            meaning = wider;
        }
        found.retain(|other| self.decls[*other].meaning.overlaps(meaning));
        found
    }

    /// The uses of the name at a place, the role a reader means first.
    ///
    /// Whoever counts columns from 0, or points behind a word, misses the name by one. So a place that touches a name
    /// without being on it means the name too: directly behind its last letter, or else on the blank or the quote before
    /// its first.
    /// Of two names inside each other it means the inner one: `key` in a member that is called `[key]`.
    pub(crate) fn uses_at(&self, offset: u32) -> impl Iterator<Item = UseId> + use<'_> {
        let uses = self.uses.as_slice();
        let from = uses.partition_point(|each| each.span.end < offset);
        let near = || uses[from..].iter().enumerate().take_while(|(_, each)| each.span.start <= offset + 1);
        let is_text = |span: Span| span.start < span.end;
        let on = near().filter(|(_, each)| is_text(each.span) && each.span.start <= offset && offset <= each.span.end);
        let before = || near().find(|(_, each)| each.is_spaced && offset + 1 == each.span.start);
        // Prefer the start of an opaque token to the end of its neighbour. In an inactive arm
        // the tokens are whole words for another build, not the operators between them.
        let found = on.min_by_key(|(_, each)| {
            let opaque = each.is_unplaced_use() && self.rules().symbols.is_none();
            (opaque && offset == each.span.end, !(opaque && offset == each.span.start), each.span.end - each.span.start)
        }).or_else(before);
        let (first, span) = found.map_or((uses.len(), None), |(at, each)| (from + at, Some(each.span)));
        (first..uses.len()).take_while(move |&index| Some(uses[index].span) == span).map(Id::new)
    }

    /// The named function around a scope. A computed key is evaluated before the method runs.
    pub(crate) fn enclosing_function(&self, scope: ScopeId, include_key: bool) -> Option<DeclId> {
        self.scopes_from(scope).find_map(|(_, each)| match each.kind {
            ScopeKind::Function => each.decl,
            ScopeKind::Head => each.decl.filter(|&id| {
                let decl = &self.decls[id];
                decl.kind == DeclKind::Function && (include_key || !decl.flags.has(Flags::COMPUTED_KEY))
            }),
            _ => None,
        })
    }

    /// Whether another build declares something in a scope that a call of the name can run there.
    pub(crate) fn is_elsewhere(&self, scope: ScopeId, name: NameId) -> bool {
        let known = self.elsewhere.binary_search_by_key(&(scope.index(), name.index()), elsewhere_key);
        known.is_ok()
    }

    /// The innermost function around a scope, which has no name if [`Self::enclosing_function`] finds nothing.
    pub(crate) fn unnamed_function(&self, scope: ScopeId) -> Option<&Scope> {
        self.scopes_from(scope).map(|(_, each)| each).find(|each| each.kind == ScopeKind::Function)
    }

    /// The open scopes between a name and what the file binds it to, from the inside out.
    pub(crate) fn openings(&self, id: UseId) -> impl Iterator<Item = (ScopeKind, Opening)> + '_ {
        let bound = match self.uses[id].lexical {
            Lexical::Local(decl) => Some(self.decls[decl].scope),
            Lexical::Import(import) => Some(self.imports[import].scope),
            Lexical::Among(among) => self.among[among].each.first().map(|nearest| self.place_of(*nearest).0),
            Lexical::Free | Lexical::Unsure => None,
        };
        let around = self.uses[id].opened.into_iter().flat_map(|scope| self.scopes_from(scope));
        let between = around.take_while(move |(scope, _)| Some(*scope) != bound);
        between.filter_map(|(_, scope)| Some((scope.kind, scope.opening?)))
    }

    /// The nearest condition around a place in the text.
    fn condition_at(&self, at: u32) -> Option<&Condition> {
        let before = self.conditions.partition_point(|(from, _)| *from <= at).checked_sub(1)?;
        self.conditions[before].1.as_ref()
    }

    /// What must hold for a build to have something at a place in a scope: each condition around it, the nearest first.
    pub(crate) fn conditions_at(&self, (scope, at): (ScopeId, u32)) -> Vec<&Condition> {
        if self.conditions.is_empty() {
            return Vec::new();
        }
        let around = self.scopes_from(scope).map(|(_, each)| each.span.start);
        let mut each: Vec<_> = std::iter::once(at).chain(around).filter_map(|at| self.condition_at(at)).collect();
        each.dedup();
        each
    }

    /// The scope and the place of something that binds a name.
    pub(crate) fn place_of(&self, binder: Binder) -> (ScopeId, u32) {
        match binder {
            Binder::Decl(id) => (self.decls[id].scope, self.decls[id].span.start),
            Binder::Import(id) => (self.imports[id].scope, self.imports[id].place),
            Binder::Stars { .. } => (Builder::module_scope(), 0),
        }
    }

    /// The name of what a declaration only gives another name, as in `using Near = Kit.Box;`. A type of that form that a listing
    /// shows is one of its own, and so is one that only the code around it can name, such as `Self`.
    pub(crate) fn stands_for(&self, decl: &Decl) -> Option<UseId> {
        let is_shown = !decl.flags.has(Flags::UNLISTED) || decl.flags.has(Flags::LOCAL);
        let is_name = decl.flags.has(Flags::ALIAS) && !is_shown;
        match decl.typing {
            Typing::Written(term) if is_name => name_in(self, term),
            _ => None,
        }
    }

    /// A scope and those around it, from the inside out.
    pub(crate) fn scopes_from(&self, scope: ScopeId) -> impl Iterator<Item = (ScopeId, &Scope)> {
        std::iter::successors(Some((scope, &self.scopes[scope])), |(_, each)| {
            each.parent.map(|parent| (parent, &self.scopes[parent]))
        })
    }
}
