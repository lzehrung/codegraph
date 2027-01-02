//! What a declaration says to other files: names and structure, never positions.
//!
//! Other files read it where it stands, in the facts of its file. An update only has to know whether they would read
//! the same as before, and for that a [`Print`] is enough: a number made of all that they can reach from there, and of
//! nothing else. So a text that only moved leaves every print equal.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::mem::discriminant;

use super::*;

/// How a name is bound in its own file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Bound {
    /// To something that only its own file can explain: a name inside a function, an open name.
    Inside,
    /// To a type parameter that arguments take the place of, by its position.
    Parameter(usize),
    /// To a declaration of its own file with this stable identity.
    Here(u64),
    /// To an import that nobody finds who asks the file for the name.
    Import(ImportId),
    /// Nothing in the file declares it, so it is an import, a name of another file or one of the language.
    Outer,
}

/// A name as other files read it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NameShape {
    pub name: Name,
    /// The term before the dot.
    pub of: Option<TermId>,
    pub usage: Usage,
    pub bound: Bound,
}

/// An import as it is written.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ImportShape {
    pub from: Box<str>,
    pub kind: ImportKind<Name>,
    pub local: Option<Name>,
    pub by_require: bool,
    pub file_scope: bool,
    /// Whether nothing else can have the name in the end.
    pub is_sole: bool,
    /// What must hold for a build to have it.
    pub conditions: Vec<Condition>,
}

/// More terms than any written type has. The type of a larger table of data counts as unknown.
const MAX_TERMS: usize = 1 << 14;

/// What separates the type parameters of a declaration from those of one inside of it.
pub(crate) const GENERIC: usize = 1 << 16;

impl FileFacts {
    /// The declaration that this one stands for: the name behind a narrowed one, the implementation behind an overload.
    pub(crate) fn meant(&self, id: DeclId) -> DeclId {
        let decl = &self.decls[id];
        match decl.narrows {
            Some(meant) => self.meant(meant),
            None => decl.implementation.unwrap_or(id),
        }
    }

    pub(crate) fn item_print(&self, id: DeclId) -> Print {
        let Decl { name, kind, flags, path, typing, signature, .. } = self.decls[id];
        let conditions = self.conditions_at(self.place_of(Binder::Decl(id)));
        let mut printer = Printer::new(self, (self.name(name), kind, flags, path, self.type_parameters(id), conditions));
        printer.add((discriminant(&typing), signature.is_some(), self.decls[id].meaning));
        if let Typing::Written(term) | Typing::Value(term) = typing {
            printer.term(term);
        }
        signature.into_iter().for_each(|signature| printer.signature(signature));
        printer.finish()
    }

    pub(crate) fn base_print(&self, base: &Base) -> Print {
        let mut printer = Printer::new(self, base.kind);
        printer.term(base.term);
        if matches!(base.kind, BaseKind::ReceiverUse(_)) {
            if let Term::Call { args, .. } = self.terms[base.term] {
                if let Some(&first) = self.list(args).first() {
                    let receiver = self.receiver_argument(first);
                    if receiver != first {
                        printer.term(receiver);
                    }
                }
            }
        }
        printer.finish()
    }

    /// `role` is what else there is to say about the term.
    pub(crate) fn term_print(&self, role: impl Hash, term: TermId) -> Print {
        let mut printer = Printer::new(self, role);
        printer.term(term);
        printer.finish()
    }

    pub(crate) fn import_shape(&self, id: ImportId) -> ImportShape {
        let Import { from, local, way, is_rebound, kind, standing, scope, .. } = &self.imports[id];
        // Nobody knows the value of a name that is set again.
        let kind = if *is_rebound { ImportKind::Dynamic } else { kind.shared(self) };
        let (local, is_sole) = (local.map(|name| self.name(name)), *standing == Standing::Sole);
        let file_scope = self.scopes[*scope].kind == ScopeKind::Module;
        let conditions = self.conditions_at(self.place_of(Binder::Import(id))).into_iter().cloned().collect();
        ImportShape { from: from.clone(), kind, local, by_require: *way == Way::Require, is_sole, file_scope, conditions }
    }

    /// Whether other files find exactly this import when they ask for its name.
    pub(crate) fn is_found_by_name(&self, id: ImportId) -> bool {
        let Import { scope, standing, .. } = self.imports[id];
        scope == Builder::module_scope() && standing == Standing::Sole
    }

    /// Whether an argument can take the place of the declaration in the types of another one.
    fn is_placeholder(&self, id: DeclId) -> bool {
        self.rules().applies_types && self.decls[id].flags.has(Flags::TYPE_PARAMETER)
    }

    /// The number of a type parameter: its position among those of its declaration, behind all that stand around it.
    pub(crate) fn position(&self, id: DeclId) -> usize {
        let Decl { scope, .. } = self.decls[id];
        let earlier = self.decls.as_slice()[..id.index()].iter().rev();
        let inside = earlier.take_while(|other| self.scopes[scope].span.contains(other.span));
        let own = inside.filter(|other| other.scope == scope && other.flags.has(Flags::TYPE_PARAMETER)).count();
        self.scopes[scope].parent.map_or(own, |around| self.first_position(around) + own)
    }

    /// The number that the first type parameter of a declaration in a scope has.
    pub(crate) fn first_position(&self, scope: ScopeId) -> usize {
        let is_generic = |(id, each): &(ScopeId, &Scope)| {
            let first = each.decl.and_then(|decl| self.decls.as_slice().get(decl.index() + 1));
            first.is_some_and(|first| first.scope == *id && first.flags.has(Flags::TYPE_PARAMETER))
        };
        self.scopes_from(scope).filter(is_generic).count() * GENERIC
    }

    /// Count adjacent type parameters, not a following method's leading parameters.
    pub(crate) fn type_parameters(&self, id: DeclId) -> usize {
        // A method may write its type parameters before the result and its name.
        let before = self.decls.as_slice()[..id.index()].iter().rev();
        let own = before.take_while(|other| {
            other.flags.has(Flags::TYPE_PARAMETER) && self.scopes[other.scope].decl == Some(id)
        });
        let count = own.count();
        if count != 0 {
            return count;
        }
        let behind = self.decls.as_slice()[id.index() + 1..].iter();
        behind.take_while(|other| {
            other.flags.has(Flags::TYPE_PARAMETER) && self.scopes[other.scope].decl.is_none_or(|owner| owner == id)
        }).count()
    }

    /// The name that a declaration has with another spelling.
    pub(crate) fn known_as(&self, id: DeclId, text: &str) -> Name {
        let known = self.rules().known_as.and_then(|known_as| known_as(self, id, text));
        Name::new(known.as_deref().unwrap_or(text))
    }

    pub(crate) fn name_shape(&self, id: UseId) -> NameShape {
        let each = &self.uses[id];
        let of = if let Place::Member(of) | Place::Also(of) = each.place { Some(of) } else { None };
        let is_told = || self.openings(id).all(|(_, opening)| matches!(opening, Opening::MembersOf(_)));
        let bound = match (each.place, each.lexical) {
            (Place::Member(_) | Place::Also(_), _) => Bound::Outer,
            // The clause itself, for a declaration that gives another name to what it takes.
            (Place::Import(import), _) => Bound::Import(import),
            (Place::Bare, Lexical::Local(decl)) if self.is_placeholder(decl) => Bound::Parameter(self.position(decl)),
            (Place::Bare, Lexical::Local(decl)) if is_reachable(&self.decls[decl]) => {
                Bound::Here(self.decls[self.meant(decl)].stable)
            }
            (Place::Bare, Lexical::Import(import)) if is_told() && !self.is_found_by_name(import) => {
                Bound::Import(import)
            }
            (Place::Bare, Lexical::Free | Lexical::Import(_)) if is_told() => Bound::Outer,
            // The tables know what the top of a file has in each build.
            (Place::Bare, Lexical::Among(among)) if is_told() && self.is_at_top(among) => Bound::Outer,
            _ => Bound::Inside,
        };
        NameShape { name: self.name(each.name), of, usage: each.usage, bound }
    }

    /// Whether builds choose between bindings that all stand at the top of the file.
    fn is_at_top(&self, among: AmongId) -> bool {
        let Among { each, is_open } = &self.among[among];
        let is_top = |one: &Binder| self.place_of(*one).0 == Builder::module_scope();
        self.rules().ordered.is_some() && !is_open && each.iter().all(is_top)
    }

    /// An explicit receiver that is itself the receiver parameter of a method.
    pub(crate) fn receiver_argument(&self, term: TermId) -> TermId {
        let Term::Name(id) = self.terms[term] else { return term };
        let Use { place: Place::Bare, lexical: Lexical::Local(decl), .. } = self.uses[id] else { return term };
        match self.decls[decl].typing {
            Typing::Written(value) if matches!(self.terms[value], Term::Receiver { .. }) => value,
            _ => term,
        }
    }
}

/// Two are equal if other files read the same, but for the chance of one in 2^63.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Print(u64);

impl Print {
    /// Whether it is about all terms. Nobody reads the terms of one that is not.
    pub(crate) fn is_whole(self) -> bool {
        self.0 & 1 != 0
    }
}

/// Walks everything that other files can reach from a declaration. Each part says first how much of it follows.
struct Printer<'f> {
    facts: &'f FileFacts,
    /// What there is to say without the terms.
    role: DefaultHasher,
    all: DefaultHasher,
    terms: usize,
}

impl<'f> Printer<'f> {
    fn new(facts: &'f FileFacts, role: impl Hash) -> Self {
        let mut hasher = DefaultHasher::new();
        role.hash(&mut hasher);
        Self { facts, role: hasher.clone(), all: hasher, terms: 1 }
    }

    fn finish(self) -> Print {
        let is_whole = self.terms < MAX_TERMS;
        let told = if is_whole { self.all } else { self.role };
        Print(told.finish() & !1 | u64::from(is_whole))
    }

    fn add(&mut self, value: impl Hash) {
        value.hash(&mut self.all);
    }

    fn list(&mut self, list: List) {
        let facts = self.facts;
        let tags = tags_in(&facts.tags, list);
        self.add((list.len, tags.len()));
        facts.list(list).iter().for_each(|term| self.term(*term));
        for (item, tag) in tags {
            self.add((item - list.start, tag.shared(facts)));
        }
    }

    fn signature(&mut self, id: SignatureId) {
        let Signature { receiver, params, results, min_args, max_args, construct_only } = self.facts.signatures[id];
        self.add((receiver.is_some(), min_args, max_args, construct_only));
        receiver.into_iter().for_each(|receiver| self.term(receiver));
        self.list(params);
        self.list(results);
    }

    fn name(&mut self, id: UseId) {
        let NameShape { name, of, usage, bound } = self.facts.name_shape(id);
        self.add((name, of.is_some(), usage));
        match bound {
            // Where it leads changes without the file.
            Bound::Import(import) => self.add(self.facts.import_shape(import)),
            _ => self.add(bound),
        }
        let openings = self.facts.openings(id).map(|(_, opening)| opening);
        let opened = openings.filter_map(|opening| if let Opening::MembersOf(of) = opening { Some(of) } else { None });
        let opened: Vec<_> = opened.collect();
        self.add(opened.len());
        of.into_iter().chain(opened).for_each(|of| self.term(of));
    }

    fn term(&mut self, id: TermId) {
        if self.terms >= MAX_TERMS {
            return;
        }
        let term = self.facts.terms[id];
        self.terms += usize::from(term != Term::Unknown);
        self.add(discriminant(&term));
        match term {
            Term::Unknown | Term::Exports => {}
            Term::Name(name) => self.name(name),
            Term::Loaded(import) => self.add(self.facts.import_shape(import)),
            Term::This { class, instance } => self.add((class, instance)),
            Term::After { call, value } => {
                self.name(call);
                self.term(value);
            }
            Term::Passed { call, argument, value } => {
                self.add(argument);
                self.term(call);
                self.term(value);
            }
            Term::Receiver { method, value } => {
                let method = &self.facts.decls[method];
                self.add((method.container, self.facts.name(method.name), method.stable));
                self.term(value);
            }
            Term::Literal(literal) => self.add(literal),
            Term::BuiltIn(name) => self.add(self.facts.name(name)),
            Term::Inline(path) | Term::Space(path) => self.add(path),
            Term::Function(signature) => self.signature(signature),
            Term::Element { of, part } => {
                self.add(part);
                self.term(of);
            }
            Term::Item { of, index, count } => {
                self.add((index, count));
                self.term(of);
            }
            Term::ConstraintOf { base, index } => {
                self.add(index);
                self.term(base);
            }
            Term::Union(list) | Term::OneOf(list) => self.list(list),
            Term::Call { callee: of, args } | Term::Applied { base: of, args } | Term::Construct(of, args) => {
                self.term(of);
                self.list(args);
            }
            Term::Either(one, other) | Term::Map(one, other) | Term::Dispatch(one, other)
            | Term::WithTarget { value: one, target: other } => {
                self.term(one);
                self.term(other);
            }
            Term::Cast(inner)
            | Term::Optional(inner)
            | Term::Address(inner)
            | Term::Dereference(inner)
            | Term::Await(inner)
            | Term::Pointer(inner)
            | Term::Sequence(inner)
            | Term::Channel(inner)
            | Term::InstanceSuper(inner)
            | Term::TypeOf(inner) => self.term(inner),
        }
    }
}
