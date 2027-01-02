//! How languages differ: named questions, and what each family answers.
//!
//! Shared code never tests which language it reads. It asks one of the questions in [`Rules`]. Every family answers all
//! of them in a file of its own, so a new family cannot leave one out, and a new question cannot leave out a family. An
//! answer is plain data wherever it can be, and a function only where families do different work.
//!
//! A family whose rules are not written yet takes the missing answers from [`Rules::OPEN`].
//!
//! What only one family would ever answer differently is no question for the others. Its lowering states a fact instead. So
//! `scripts/engine-family-checks.mjs` wants two families that answer each question with more than nothing.

mod cpp;
mod csharp;
mod ecma;
mod go;
pub(crate) mod jvm;
mod php;
mod python;
mod ruby;
mod scss;
mod rust;
mod sql;
mod swift;
mod terraform;
mod zig;

use std::borrow::Cow;
use std::collections::HashSet;
use std::ops::Range;
use std::sync::LazyLock;

use tree_sitter::Node;

use super::answers::{Declared, Doubt, DoubtKind, Related, Site, EdgeLabel};
use super::facts::{
    is_inner, Binder, BuildTag, Builder, Decl, DeclId, DeclKind, ExportId, Family, FileFacts, Flags, ImportId, Kind, List, Meaning, Mended,
    Part, Properties, Roles, TermId, Usage, UseId,
};
use super::generation::Generation;
use super::name::{HashedSet, Name};
use super::resolve::{self, Ask, FileResults, ImportTarget, Lead, Reason, Resolution, Resolver, Said, Target, Ty};
use super::tables::{FileId, Item, Passes, Reader, ThingKey, Written};

impl Family {
    pub(crate) fn rules(self) -> &'static Rules {
        #[cfg(test)]
        if let Some(table) = super::facts::testing::table() {
            return table;
        }
        match self {
            Self::Go => &go::RULES,
            Self::Ecma => &ecma::RULES,
            Self::Python => &python::RULES,
            Self::CSharp => &csharp::RULES,
            Self::Rust => &rust::RULES,
            Self::Jvm => &jvm::RULES,
            Self::Cpp => &cpp::RULES,
            Self::Ruby => &ruby::RULES,
            Self::Terraform => &terraform::RULES,
            Self::Sql => &sql::RULES,
            Self::Swift => &swift::RULES,
            Self::Zig => &zig::RULES,
            Self::Scss => &scss::RULES,
            Self::Php => &php::RULES,
        }
    }
}

/// Which files share the names that stand at the top of a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Sharing {
    /// The files of a directory with the same package clause.
    Package,
    /// All files of the family. What stands in a namespace has its path in front, so that no two files need to know of each
    /// other to add to one.
    Program,
    /// None, except that every file sees the names of a script, which is a file that is no module.
    Scripts,
    /// None. Whoever wants a name of another file asks that file.
    File,
}

/// Where the index groups overloads and looks up the members that can be imported.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OverloadOwner {
    Scope,
    /// A static import needs the containing type's declaration, not its body.
    StaticImports,
}

/// Extra graph edges for member expressions beyond module-qualified uses and calls to declared functions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MemberEdges {
    None,
    Calls,
    Accesses,
    /// Member accesses and type references across namespace units of a file.
    InlineUnits,
    /// Whatever a function names that is not its own, also in its own file. `Row(1)` is a call of the type `Row`.
    Every,
}

/// The address of a file that code can import by name.
pub(crate) enum ModuleName<'p> {
    /// In a directory. Of two files with one name the lower rank counts.
    Directory { directory: &'p str, name: &'p str, rank: u8 },
    /// The fully qualified name of a file in its package.
    Qualified(Name, crate::engine::facts::TypePath),
    /// A file found by following an explicit path, not by publishing names in ancestor directories.
    Relative(&'p str),
}

/// How two files stand to each other that declare one name in one place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Relation {
    /// One build has both.
    Together,
    /// Every build that has what both files need has exactly one of them.
    Paired,
    /// Some builds have each of them, but none has both, and some have neither.
    Separate,
    /// Nobody knows whether they belong to one program.
    Unknown,
}

/// Where a name without a target stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum At {
    /// On its own, where nothing in the file binds it.
    Bare,
    /// In a clause that takes it from another file, or on its own where such a clause binds it.
    Clause,
    /// Behind a dot.
    Dot,
    /// The key of a literal.
    Key,
    /// Before an argument that it names.
    Label,
}

/// What a declaration is to the names that could mean it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Reach {
    /// Other files can take it from its file.
    Shown,
    /// They cannot.
    Hidden,
    /// Every file sees it anyway.
    Global,
    Member,
    Parameter,
}

/// What the lookups of each family keep while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    pub cpp: resolve::cpp::Memory,
    pub go: resolve::go::Memory,
    pub ecma: resolve::ecma_modules::Memory,
    pub python: resolve::python_modules::Memory,
    pub csharp: resolve::csharp::Memory,
    pub rust: resolve::rust::Memory,
    pub jvm: resolve::jvm_members::Memory,
    pub ruby: resolve::ruby::Memory,
    pub scss: resolve::scss::Memory,
    pub swift: resolve::swift::Memory,
    pub php: resolve::php::Memory,
    pub sql: resolve::sql::Memory,
}

/// What a name is that nobody has.
#[derive(Clone, Copy)]
pub(crate) struct Undeclared {
    pub alone: Resolution,
    pub behind_dot: Resolution,
}

impl Undeclared {
    /// Nobody knows it.
    pub(super) const UNKNOWN: Self = Self {
        alone: Resolution::Unresolved(Reason::UnknownName),
        behind_dot: Resolution::Unresolved(Reason::NoSuchMember),
    };
}

/// The names that other files can use, and another family whose imports can take them.
pub(crate) struct Spellings {
    pub names: HashedSet<Name>,
    pub imported_by: Option<Family>,
}

type NewNameObstacle = fn(&Generation, Declared, &HashSet<Declared>, &[Site], &str) -> Option<Doubt>;
type GlobImports = for<'g> fn(&'g Generation, FileId, &'g FileFacts, &mut dyn FnMut(&'g str, Declared));

/// What consumers need to know without interpreting the family's private declaration marks.
#[derive(Clone, Copy)]
pub(crate) enum DeclRole {
    TiedName,
    NominalOwner,
    ComputedHead,
    RootExport,
    Rebinds,
    /// Calling an immutable alias runs its initializer's target. Reading and renaming it still use its own name.
    CallAlias,
    /// Additional spellings in `also` are generated from this declaration, not independent names.
    DerivedNames,
}

/// A declaration's listing can differ from how its name is resolved.
pub(crate) struct DeclPresentation {
    pub kind: DeclKind,
    /// What belongs to the name and stands apart from its token, or nowhere: `=` of `def size=(value)`.
    pub ending: &'static str,
    pub expression_local: bool,
    pub own: u16,
}

#[cfg_attr(test, derive(Clone, Copy))]
pub(crate) struct Rules {
    /// Reads a syntax tree.
    pub lower: fn(Node, &mut Builder),
    /// A declaration role, interpreted by the family that wrote the declaration.
    pub declaration: fn(Properties, DeclRole) -> bool,
    /// How the declaration is presented across the Node binding, if not as written.
    pub presentation: Option<fn(&Decl) -> DeclPresentation>,
    /// What does the parser read where the grammar takes a text wrongly? A text of the same length, so every place stays.
    pub mended: Option<fn(&str, Node) -> Option<Mended>>,
    /// Takes from a text that nobody can parse what still says where its names belong.
    pub skim: fn(&str, &mut Builder),
    /// Which kinds of nodes matter before any rule reads the tree? Every named token that is not listed is a name.
    pub kinds: &'static [(Kind, &'static [&'static str])],
    /// Which symbols of `#if` hold in the build that is read? Nothing in a language where a text is all one build.
    pub symbols: Option<fn(&str) -> bool>,
    /// What stands between the quotes of a string without holes? Nothing for any other node.
    pub quoted: fn(Node, &str) -> Option<Range<usize>>,
    /// The names in a comment that the compiler looks up like those in code, in their order.
    pub documented: Option<fn(&str) -> Vec<Range<usize>>>,
    /// Under which name do the tables know a declaration with this text, if they know it by more than its text?
    pub known_as: Option<fn(&FileFacts, DeclId, &str) -> Option<String>>,
    /// What is the one spelling of a name that can be written with other characters?
    pub normal: Option<fn(Cow<'_, str>) -> Cow<'_, str>>,
    /// Do types have names of their own, so that a value of the same spelling is something else? Then this is which of the
    /// two code names behind `new`.
    pub type_names: Option<Meaning>,
    /// Do type arguments take the place of the type parameters in a declaration?
    pub applies_types: bool,
    /// Whether an import puts the text of a file in its place.
    pub takes_text: bool,
    /// Whether the rules take what another reader has found in a text with mistakes. Then files depend on what most likely is
    /// a use as well.
    pub takes_found: bool,
    /// Do lists show what most likely is a use as well? No such list is complete.
    pub lists_likely: bool,
    /// Can a call run what a variable of its name holds? Otherwise functions have names of their own.
    pub runs_variables: bool,
    /// Which files share the names at the top of a file?
    pub sharing: Sharing,
    /// The manifest that marks a build boundary when looking up a name.
    pub build_marker: Option<&'static str>,
    /// What must hold for a file at a path to be in a build? Every build has a file without any condition.
    pub conditions: fn(&str, Option<&BuildTag>) -> Vec<BuildTag>,
    /// How do two files of the family stand to each other?
    pub relation: fn(&Reader, FileId, FileId) -> Relation,
    /// Which same-named declarations from alternative builds share their uses?
    pub variant: fn(&FileFacts, &Decl, &FileFacts, &Decl) -> bool,
    /// Do these declarations say all that an attribute of a type can hold? Nothing if that is not certain.
    pub settles: for<'g> fn(&Resolver<'g>, ThingKey, Name, &[Item<'g>]) -> Option<bool>,
    /// Does code of the second type run on values of the first: is one below the other, or some type below both?
    pub reaches: fn(&Resolver, ThingKey, ThingKey) -> Option<bool>,
    /// Which member runs when code calls a type? Nobody asks where a call cannot name a parameter.
    pub constructor: Option<&'static str>,
    /// How many declarations of one name in a file say all that a lookup needs? One if they make one thing, two if a
    /// second one is a mistake, so that nobody knows which is meant. More would only slow down every lookup.
    pub telling_decls: usize,
    /// Where does an import lead, in every build? Without one, an export clause names the module.
    pub import_target: fn(&Resolver, Option<ImportId>, &str) -> Lead<ImportTarget>,
    /// What is the module that an expression loads as a whole? The term is one from the file with the import.
    pub loaded: for<'g> fn(&Resolver<'g>, Written<'g>, ImportId) -> Ty<'g>,
    /// What does a name mean that an import binds, or that an import clause takes? The term is one from the same file.
    pub imported: for<'g> fn(&Resolver<'g>, Written<'g>, ImportId, Usage) -> Resolution,
    /// Of several bindings in a file, which one does the usual build have at a use? It gives their results in the order for a
    /// reader. Nothing if the order in the code decides.
    pub ordered: Option<for<'g> fn(&Resolver<'g>, UseId, &[Binder], Vec<Resolution>) -> Vec<Resolution>>,
    /// Which of several things that a use may mean can stand in one build with it, by the conditions of all of them? Without
    /// the question, every build has all code.
    pub in_build: Option<fn(&Resolver, UseId, &[Target]) -> Vec<Target>>,
    /// Does a use certainly mean what a reader is shown for it, as the first of several things or as the only one? Nobody
    /// knows which flags a build has. Without the question, it always does.
    pub is_decided: Option<fn(&Resolver, UseId, Target, bool) -> bool>,
    /// What does a name mean that an import of all names brings along? Nothing if it certainly brings none of that name.
    pub brought: fn(&Resolver, ImportId, Name, Usage) -> Option<Resolution>,
    /// Which name can an import use for the file itself?
    pub module_name: for<'p> fn(&'p str, Option<&FileFacts>) -> Option<ModuleName<'p>>,
    /// Which modules does an import bind that takes a name? Nothing where only a path can name one.
    pub holds: Option<fn(&Resolver, ImportId) -> Vec<FileId>>,
    /// The declarations that a wildcard opens from a scope rather than a whole file.
    pub globs: Option<GlobImports>,
    /// What does a file give to others, and which of it comes from elsewhere?
    pub passes: fn(&Resolver) -> Passes,
    /// What does an entry of an export clause stand for? Without such clauses every declaration that is not local is an
    /// export.
    pub exported: Option<fn(&Resolver, ExportId) -> Resolution>,
    /// What does a type, a value, a module or an open scope have under a name? For a call, the function that it runs.
    pub has: for<'g> fn(&Resolver<'g>, &Ask, &Ty<'g>) -> Said,
    /// Where can a bare name come from that the file does not bind, the nearest first? A family can still answer for all of
    /// these places at once.
    pub beyond: &'static [fn(&Resolver, &Ask) -> Said],
    /// What is a name that nobody has, although nothing is missing?
    pub undeclared: Undeclared,
    /// Which of several declarations of a name does a use mean, by what the code around it does: the arguments of a call,
    /// the member behind the dot? Nothing where a lookup finds one or none of them can be told.
    pub picks: Option<fn(&Resolver, UseId, Resolution) -> Resolution>,
    /// What stands at a place in a value of a type: in a collection, or among what a function asks for? The term is where
    /// the value stands. Nothing where the shared types say it.
    pub element: Option<for<'g> fn(&Resolver<'g>, Written<'g>, &Ty<'g>, Part) -> Ty<'g>>,
    /// What does the key in a literal mean, whose type the term is?
    pub key: fn(&Resolver, UseId, Name, TermId) -> Resolution,
    /// What is known about the type of a name from outside the project? It can stand behind a receiver, or be applied to
    /// types that mention the project.
    pub outside: for<'g> fn(&Resolver<'g>, Written<'g>, UseId, Option<&Ty<'g>>, &[Ty<'g>]) -> Ty<'g>,
    /// What does a call of a function of the language itself give? Nothing if the callee is another one.
    pub built_in_call: for<'g> fn(&Resolver<'g>, Written<'g>, TermId, List) -> Option<Ty<'g>>,
    pub member_edges: MemberEdges,
    /// What does the graph call it that a type takes in the members of another one?
    pub embeds: EdgeLabel,
    /// The name of a declaration for the public surface, if it holds the names around it: `Kit::Box`.
    pub exported_as: Option<fn(&FileFacts, DeclId) -> Option<String>>,
    /// Can an import or an export give a declaration another name?
    pub renames_imports: bool,
    /// What can a name lead to because of where it stands? A place that is not listed can lead to anything. A bare name
    /// that can be a member is open in every function whose rule does not say what the function opens.
    pub reach: &'static [(At, &'static [Reach])],
    /// Which other declarations are one thing with this one, if the files of both do not say it by themselves?
    pub parts: Option<fn(&Generation, Declared) -> Related>,
    /// Which declarations only say that there is something which this file has? Each with what it is. The graph has one
    /// node for both.
    pub announcements: Option<fn(&Generation, FileId) -> Vec<(Declared, Declared)>>,
    /// Which members of other types take a new name together with these, because the declarations of the types say so? And
    /// what stands against a new name for all of them?
    pub related: Option<fn(&Generation, &[Declared], Option<Name>, usize) -> Related>,
    /// Which other spellings take a new name too, and what uses have no spelling that a list could show?
    pub unlisted: Option<fn(&Generation, Declared, &mut Spellings) -> Option<Doubt>>,
    /// Why does nothing prove that the uses are all that depends on the name of a declaration? Nothing if something does.
    pub unproven: fn(&Generation, &FileFacts, &Decl) -> Option<DoubtKind>,
    /// Is the proposed spelling one that a use cannot have, or that hides the declaration from a use?
    pub new_name_obstacle: NewNameObstacle,
    /// Which members of other types keep one of these from a new name, because values of the types can meet as long as
    /// both write the same? All of them stand in the given files, which spell the name.
    pub parted: Option<fn(&Generation, &HashSet<Declared>, &[FileId], usize) -> Vec<Doubt>>,
    /// Does a file depend on another one because a use of its means this declaration there? A part of a namespace says nothing
    /// about what is taken from it.
    pub depends: fn(&FileFacts, &FileResults, UseId, &Decl) -> bool,
    /// Whether that only makes edges between files, and nothing that the module of a file shows. To work it out takes the
    /// meaning of every name, so whoever has the edges already leaves it out.
    pub depends_silently: bool,
    /// Where do functions of one name overload each other, if at all?
    pub overloads: Option<OverloadOwner>,
    /// Which files that nobody lists could stand behind a path in an import, with a suffix of its ends, although none of
    /// the first ones that both can mean is listed?
    pub files_behind: fn(&str, &str, usize) -> Vec<String>,
    /// Where does code use one of these modules as a value, or one that takes one of the names from there, so that others can
    /// have the names behind any dot? Nobody asks where a module only gives what a clause of it says.
    pub held: Option<fn(&Generation, &[FileId], &HashedSet<Name>) -> Option<Doubt>>,
    /// Where does code take all names of what holds a declaration at once, so that nobody sees whether it uses this one?
    pub taken_whole: Option<fn(&Generation, Declared) -> Option<Doubt>>,
    /// Which names does the platform use for the object that holds all global names? Nothing if code cannot use that object
    /// or a module as a value, and take any name from there.
    pub global_objects: Option<&'static LazyLock<HashedSet<Name>>>,
    /// Which names does the platform give to the top of the file at a path, so that no declaration can have them there?
    pub given_names: fn(&str) -> &'static [&'static str],
    /// What does a name need below a node of [`Kind::ROLES`], or a string without holes anywhere? Nothing if it spells no
    /// name there. The nodes around it come from the inside out, and the last argument is the whole text.
    pub roles: for<'t> fn(Node<'t>, &mut dyn Iterator<Item = Node<'t>>, &str) -> Option<Roles>,
}

/// Where an overload cannot move from one build to another, its position in the file's group decides.
fn same_position(_: &FileFacts, left: &Decl, _: &FileFacts, right: &Decl) -> bool {
    left.stable == right.stable
}

/// Every file can have a part of a namespace.
fn is_no_namespace(_: &FileFacts, _: &FileResults, _: UseId, decl: &Decl) -> bool {
    decl.kind != DeclKind::Namespace
}

impl Rules {
    /// What a family says as long as it has no rule: every name in its files is an open question.
    pub(super) const OPEN: Self = Self {
        lower: |_, _| {},
        runs_variables: true,
        declaration: |_, _| false,
        presentation: None,
        mended: None,
        skim: |_, _| {},
        kinds: &[],
        symbols: None,
        quoted: |_, _| None,
        documented: None,
        known_as: None,
        normal: None,
        type_names: None,
        applies_types: false,
        takes_text: false,
        takes_found: false,
        lists_likely: false,
        sharing: Sharing::File,
        build_marker: None,
        conditions: |_, _| Vec::new(),
        relation: |_, _, _| Relation::Unknown,
        variant: same_position,
        settles: |_, _, _, _| None,
        reaches: |_, _, _| None,
        constructor: None,
        telling_decls: usize::MAX,
        import_target: |_, _, _| Lead::only(ImportTarget::Missing),
        loaded: |_, _, _| Ty::Unknown,
        imported: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
        ordered: None,
        in_build: None,
        is_decided: None,
        brought: |_, _, _, _| None,
        module_name: |_, _| None,
        holds: None,
        globs: None,
        passes: |_| Passes::NOTHING,
        exported: None,
        has: |_, _, _| Said::Unread(Reason::Unsupported),
        beyond: &[|_, _| Said::Unread(Reason::Unsupported)],
        undeclared: Undeclared::UNKNOWN,
        picks: None,
        element: None,
        key: |_, _, _, _| Resolution::Unresolved(Reason::Unsupported),
        outside: |_, _, _, _, _| Ty::Unknown,
        built_in_call: |_, _, _, _| None,
        member_edges: MemberEdges::None,
        embeds: EdgeLabel::Implements,
        exported_as: None,
        renames_imports: false,
        reach: &[],
        parts: None,
        announcements: None,
        related: None,
        unlisted: None,
        unproven: |_, _, _| Some(DoubtKind::OpenUse(Reason::Unsupported)),
        new_name_obstacle: |_, _, _, _, _| None,
        parted: None,
        depends: is_no_namespace,
        depends_silently: false,
        overloads: None,
        files_behind: |_, _, _| Vec::new(),
        held: None,
        taken_whole: None,
        global_objects: None,
        given_names: |_| &[],
        roles: |_, _, _| Some(Roles::ANY),
    };

    pub(crate) fn spelled<'t>(&self, name: Cow<'t, str>) -> Cow<'t, str> {
        if let Some(normal) = self.normal {
            normal(name)
        } else {
            name
        }
    }

    /// Whether the family says itself that a name at such a place can mean this.
    pub(crate) fn lists(&self, at: At, what: Reach) -> bool {
        self.reach.iter().any(|(each, all)| *each == at && all.contains(&what))
    }

    pub(crate) fn reaches(&self, at: At, what: Reach) -> bool {
        self.reach.iter().find(|(each, _)| *each == at).is_none_or(|(_, all)| all.contains(&what))
    }

    /// Whether only the scopes around a declaration can name it. A call elsewhere can name a parameter.
    pub(crate) fn confines(&self, decl: &Decl) -> bool {
        is_inner(decl) && !(decl.flags.has(Flags::PARAMETER) && self.reaches(At::Label, Reach::Parameter))
    }
}
