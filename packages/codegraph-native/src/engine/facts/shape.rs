//! What a declaration says to other files: names and structure, never positions.
//!
//! A shape is at once what another file reads and what an update compares. So whatever a reader can see is part of the
//! comparison, without a second list of what counts, and a text that only moved leaves every shape equal. Nothing else
//! about a declaration leaves its file.

use super::*;
use crate::engine::arena::Frozen;

/// How a name is bound in its own file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bound {
    /// To something that only its own file can explain: a name inside a function, an open name.
    Inside,
    /// To a type parameter that arguments take the place of, by its position.
    Parameter(usize),
    /// To a declaration of its own file with this stable identity.
    Here(u64),
    /// To an import that nobody finds who asks the file for the name. A term keeps it as it is written, because where it
    /// leads changes without the file.
    Import(ImportId),
    /// Nothing in the file declares it, so it is an import, a name of another file or one of the language.
    Outer,
}

/// A name inside a carried term.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NameShape {
    pub name: Name,
    /// The term before the dot.
    pub of: Option<TermId>,
    pub usage: Usage,
    pub bound: Bound,
}

/// An import as it is written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImportShape {
    pub from: Box<str>,
    pub kind: ImportKind<Name>,
    pub local: Option<Name>,
    pub by_require: bool,
}

/// Terms that have left their file. They refer to each other like the terms of a [`FileFacts`], by their own numbers.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Words {
    pub terms: Frozen<Term>,
    pub lists: Box<[TermId]>,
    pub tags: Box<[(u32, Tag<Name, u64>)]>,
    pub signatures: Frozen<Signature>,
    pub names: Frozen<NameShape>,
    pub imports: Frozen<ImportShape>,
}

/// A term that has left its file.
#[derive(Debug, PartialEq)]
pub(crate) struct TermShape {
    pub term: TermId,
    pub words: Words,
}

#[derive(Debug, PartialEq)]
pub(crate) struct ItemShape {
    pub name: Name,
    pub kind: DeclKind,
    pub flags: Flags,
    pub path: TypePath,
    pub typing: Typing,
    pub signature: Option<SignatureId>,
    pub words: Words,
}

#[derive(Debug, PartialEq)]
pub(crate) struct BaseShape {
    pub kind: BaseKind,
    pub ty: TermShape,
}

/// More terms than any written type has. The type of a larger table of data counts as unknown.
const MAX_TERMS: usize = 1 << 14;

impl FileFacts {
    /// The declaration that this one stands for: the name behind a narrowed one, the implementation behind an overload.
    pub(crate) fn meant(&self, id: DeclId) -> DeclId {
        let decl = &self.decls[id];
        match decl.narrows {
            Some(meant) => self.meant(meant),
            None => decl.implementation.unwrap_or(id),
        }
    }

    pub(crate) fn item_shape(&self, id: DeclId) -> ItemShape {
        let decl = &self.decls[id];
        let mut carrier = Carrier::new(self);
        let typing = match decl.typing {
            Typing::Unknown => Typing::Unknown,
            Typing::Written(term) => Typing::Written(carrier.term(term)),
            Typing::Value(term) => Typing::Value(carrier.term(term)),
        };
        let signature = decl.signature.map(|signature| carrier.signature(signature));
        let Decl { name, kind, flags, path, .. } = *decl;
        let name = self.name(name);
        let (typing, signature, words) = match carrier.finish() {
            Some(words) => (typing, signature, words),
            None => (Typing::Unknown, None, Words::default()),
        };
        ItemShape { name, kind, flags, path, typing, signature, words }
    }

    pub(crate) fn term_shape(&self, term: TermId) -> TermShape {
        let mut carrier = Carrier::new(self);
        let term = carrier.term(term);
        match carrier.finish() {
            Some(words) => TermShape { term, words },
            None => self.term_shape(Id::new(0)),
        }
    }

    pub(crate) fn base_shape(&self, base: &Base) -> BaseShape {
        BaseShape { kind: base.kind, ty: self.term_shape(base.term) }
    }

    pub(crate) fn import_shape(&self, id: ImportId) -> ImportShape {
        let Import { from, local, by_require, is_rebound, kind, .. } = &self.imports[id];
        // Nobody knows the value of a name that is set again.
        let kind = if *is_rebound { ImportKind::Dynamic } else { kind.shared(self) };
        ImportShape { from: from.clone(), kind, local: local.map(|name| self.name(name)), by_require: *by_require }
    }

    /// Whether other files find exactly this import when they ask for its name.
    pub(crate) fn is_found_by_name(&self, id: ImportId) -> bool {
        let Import { scope, standing, .. } = self.imports[id];
        self.scopes[scope].kind == ScopeKind::Module && standing == Standing::Sole
    }

    /// Whether an argument can take the place of the declaration in the types of another one.
    fn is_placeholder(&self, id: DeclId) -> bool {
        self.rules().applies_types && self.decls[id].flags.has(Flags::TYPE_PARAMETER)
    }

    /// The position of a type parameter among those of its declaration.
    pub(crate) fn position(&self, id: DeclId) -> usize {
        let Decl { scope, .. } = self.decls[id];
        let earlier = self.decls.as_slice()[..id.index()].iter().rev();
        let inside = earlier.take_while(|other| self.scopes[scope].span.contains(other.span));
        inside.filter(|other| other.scope == scope && other.flags.has(Flags::TYPE_PARAMETER)).count()
    }

    pub(crate) fn name_shape(&self, id: UseId) -> NameShape {
        let each = &self.uses[id];
        let of = if let Place::Member(of) | Place::Also(of) = each.place { Some(of) } else { None };
        let bound = match (each.place, each.lexical) {
            (Place::Member(_) | Place::Also(_), _) => Bound::Outer,
            (Place::Bare, Lexical::Local(decl)) if self.is_placeholder(decl) => Bound::Parameter(self.position(decl)),
            (Place::Bare, Lexical::Local(decl)) if !self.decls[decl].flags.has(Flags::LOCAL) => {
                Bound::Here(self.decls[self.meant(decl)].stable)
            }
            (Place::Bare, Lexical::Import(import)) if each.opened.is_none() && !self.is_found_by_name(import) => {
                Bound::Import(import)
            }
            (Place::Bare, Lexical::Free | Lexical::Import(_)) if each.opened.is_none() => Bound::Outer,
            _ => Bound::Inside,
        };
        NameShape { name: self.name(each.name), of, usage: each.usage, bound }
    }
}

/// Copies terms with everything below them out of the facts of a file.
struct Carrier<'f> {
    facts: &'f FileFacts,
    terms: Arena<Term>,
    lists: Vec<TermId>,
    tags: Vec<(u32, Tag<Name, u64>)>,
    signatures: Arena<Signature>,
    names: Arena<NameShape>,
    imports: Arena<ImportShape>,
}

impl<'f> Carrier<'f> {
    fn new(facts: &'f FileFacts) -> Self {
        let mut terms = Arena::default();
        // As in the facts of a file, the first term is the unknown one.
        terms.push(Term::Unknown);
        let (lists, tags) = (Vec::new(), Vec::new());
        let (signatures, names, imports) = (Arena::default(), Arena::default(), Arena::default());
        Self { facts, terms, lists, tags, signatures, names, imports }
    }

    fn finish(self) -> Option<Words> {
        let Self { terms, lists, tags, signatures, names, imports, .. } = self;
        (terms.len() < MAX_TERMS).then(|| Words {
            terms: terms.into(),
            lists: lists.into(),
            tags: tags.into(),
            signatures: signatures.into(),
            names: names.into(),
            imports: imports.into(),
        })
    }

    fn list(&mut self, list: List) -> List {
        let items: Vec<_> = self.facts.list(list).iter().map(|&term| self.term(term)).collect();
        let start = self.lists.len() as u32;
        self.lists.extend_from_slice(&items);
        for (item, Tag { label, parameter, marks }) in tags_in(&self.facts.tags, list) {
            let label = label.map(|label| self.facts.name(label));
            let parameter = parameter.map(|id| self.facts.decls[id].stable);
            self.tags.push((item - list.start + start, Tag { label, parameter, marks: *marks }));
        }
        List { start, len: list.len }
    }

    fn signature(&mut self, id: SignatureId) -> SignatureId {
        let Signature { receiver, params, results, min_args, max_args } = self.facts.signatures[id];
        let receiver = receiver.map(|receiver| self.term(receiver));
        let (params, results) = (self.list(params), self.list(results));
        self.signatures.push(Signature { receiver, params, results, min_args, max_args })
    }

    fn name(&mut self, id: UseId) -> UseId {
        let shape = self.facts.name_shape(id);
        let of = shape.of.map(|of| self.term(of));
        let bound = if let Bound::Import(id) = shape.bound { Bound::Import(self.import(id)) } else { shape.bound };
        Id::new(self.names.push(NameShape { of, bound, ..shape }).index())
    }

    fn import(&mut self, id: ImportId) -> ImportId {
        Id::new(self.imports.push(self.facts.import_shape(id)).index())
    }

    fn term(&mut self, id: TermId) -> TermId {
        if self.terms.len() >= MAX_TERMS {
            return Id::new(0);
        }
        let term = match self.facts.terms[id] {
            Term::Unknown => return Id::new(0),
            Term::Name(name) => Term::Name(self.name(name)),
            Term::Loaded(import) => Term::Loaded(self.import(import)),
            term @ (Term::This { .. } | Term::Literal(_) | Term::Inline(_) | Term::Exports) => term,
            Term::Call { callee, args } => Term::Call { callee: self.term(callee), args: self.list(args) },
            Term::Construct(inner) => Term::Construct(self.term(inner)),
            Term::Cast(inner) => Term::Cast(self.term(inner)),
            Term::Element { of, part } => Term::Element { of: self.term(of), part },
            Term::Item { of, index, count } => Term::Item { of: self.term(of), index, count },
            Term::Address(inner) => Term::Address(self.term(inner)),
            Term::Dereference(inner) => Term::Dereference(self.term(inner)),
            Term::Either(left, right) => Term::Either(self.term(left), self.term(right)),
            Term::Await(inner) => Term::Await(self.term(inner)),
            Term::Function(signature) => Term::Function(self.signature(signature)),
            Term::Pointer(inner) => Term::Pointer(self.term(inner)),
            Term::Sequence(inner) => Term::Sequence(self.term(inner)),
            Term::Channel(inner) => Term::Channel(self.term(inner)),
            Term::Map(key, value) => Term::Map(self.term(key), self.term(value)),
            Term::Union(list) => Term::Union(self.list(list)),
            Term::OneOf(list) => Term::OneOf(self.list(list)),
            Term::Applied { base, args } => Term::Applied { base: self.term(base), args: self.list(args) },
            Term::ConstraintOf { base, index } => Term::ConstraintOf { base: self.term(base), index },
            Term::TypeOf(inner) => Term::TypeOf(self.term(inner)),
        };
        self.terms.push(term)
    }
}
