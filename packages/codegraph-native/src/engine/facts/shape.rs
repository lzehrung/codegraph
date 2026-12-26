//! What a declaration says to other files: names and structure, never positions.
//!
//! A shape is at once what another file reads and what an update compares. So whatever a reader can see is part of the
//! comparison, without a second list of what counts, and a text that only moved leaves every shape equal. Nothing else
//! about a declaration leaves its file.

use super::*;

/// How a name is bound in its own file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bound {
    /// To something that only its own file can explain: a name inside a function, an open name.
    Inside,
    /// To a type parameter that arguments take the place of, by its position.
    Parameter(usize),
    /// To a declaration of its own file with this stable identity.
    Here(u64),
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

/// Terms that have left their file. They refer to each other like the terms of a [`FileFacts`], by their own numbers.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Words {
    pub terms: Arena<Term>,
    pub lists: Vec<TermId>,
    pub signatures: Arena<Signature>,
    pub names: Arena<NameShape>,
    pub loads: Arena<LoadShape>,
}

/// A module inside a carried term: what [`Term::Loaded`] means in its own file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LoadShape {
    pub from: Box<str>,
    pub by_require: bool,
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
            None => TermShape { term: Id::new(0), words: Carrier::new(self).words },
        }
    }

    pub(crate) fn base_shape(&self, base: &Base) -> BaseShape {
        BaseShape { kind: base.kind, ty: self.term_shape(base.term) }
    }

    /// Whether an argument can take the place of the declaration in the types of another one.
    fn is_replaced(&self, id: DeclId) -> bool {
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
        let of = if let Place::Member(of) = each.place { Some(of) } else { None };
        let bound = match (each.place, each.lexical) {
            (Place::Member(_), _) => Bound::Outer,
            (Place::Bare, Lexical::Local(decl)) if self.is_replaced(decl) => Bound::Parameter(self.position(decl)),
            (Place::Bare, Lexical::Local(decl)) if !self.decls[decl].flags.has(Flags::LOCAL) => {
                Bound::Here(self.decls[self.meant(decl)].stable)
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
    words: Words,
}

impl<'f> Carrier<'f> {
    fn new(facts: &'f FileFacts) -> Self {
        let mut words = Words::default();
        // As in the facts of a file, the first term is the unknown one.
        words.terms.push(Term::Unknown);
        Self { facts, words }
    }

    fn finish(mut self) -> Option<Words> {
        self.words.terms.shrink();
        (self.words.terms.len() < MAX_TERMS).then_some(self.words)
    }

    fn list(&mut self, list: List) -> List {
        let items: Vec<_> = self.facts.list(list).iter().map(|&term| self.term(term)).collect();
        let start = self.words.lists.len() as u32;
        self.words.lists.extend_from_slice(&items);
        List { start, len: list.len }
    }

    fn signature(&mut self, id: SignatureId) -> SignatureId {
        let Signature { receiver, params, results, min_args, max_args } = self.facts.signatures[id];
        let receiver = receiver.map(|receiver| self.term(receiver));
        let (params, results) = (self.list(params), self.list(results));
        self.words.signatures.push(Signature { receiver, params, results, min_args, max_args })
    }

    fn name(&mut self, id: UseId) -> UseId {
        let NameShape { of, .. } = self.facts.name_shape(id);
        let of = of.map(|of| self.term(of));
        let shape = NameShape { of, ..self.facts.name_shape(id) };
        Id::new(self.words.names.push(shape).index())
    }

    fn term(&mut self, id: TermId) -> TermId {
        if self.words.terms.len() >= MAX_TERMS {
            return Id::new(0);
        }
        let term = match self.facts.terms[id] {
            Term::Unknown => return Id::new(0),
            Term::Name(name) => Term::Name(self.name(name)),
            Term::Loaded(import) => {
                let Import { from, by_require, .. } = &self.facts.imports[import];
                let load = LoadShape { from: from.clone(), by_require: *by_require };
                Term::Loaded(Id::new(self.words.loads.push(load).index()))
            }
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
        self.words.terms.push(term)
    }
}
