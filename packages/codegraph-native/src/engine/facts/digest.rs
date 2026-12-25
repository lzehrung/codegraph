//! Digests of what a declaration means to other files: names and structure, never positions.
//!
//! Two declarations with equal digests can be exchanged without changing any answer in another file, which is what
//! lets an update stop at a file whose text moved but whose types did not.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::mem::discriminant;

use super::*;

pub(crate) type Digest = u64;

impl FileFacts {
    /// Everything a reader of the declaration can reach: its kind, its written type or initializer, its signature.
    pub(crate) fn item_digest(&self, id: DeclId) -> Digest {
        let decl = &self.decls[id];
        let mut hasher = DefaultHasher::new();
        (decl.kind, decl.flags).hash(&mut hasher);
        discriminant(&decl.typing).hash(&mut hasher);
        if let Typing::Written(term) | Typing::Value(term) = decl.typing {
            self.hash_term(term, &mut hasher);
        }
        if let Some(signature) = decl.signature {
            self.hash_signature(signature, &mut hasher);
        }
        hasher.finish()
    }

    pub(crate) fn term_digest(&self, term: TermId) -> Digest {
        let mut hasher = DefaultHasher::new();
        self.hash_term(term, &mut hasher);
        hasher.finish()
    }

    fn hash_signature(&self, id: SignatureId, hasher: &mut DefaultHasher) {
        let signature = &self.signatures[id];
        (signature.min_args, signature.max_args).hash(hasher);
        if let Some(receiver) = signature.receiver {
            self.hash_term(receiver, hasher);
        }
        self.hash_list(signature.params, hasher);
        self.hash_list(signature.results, hasher);
    }

    fn hash_list(&self, list: List, hasher: &mut DefaultHasher) {
        list.len.hash(hasher);
        for &term in self.list(list) {
            self.hash_term(term, hasher);
        }
    }

    fn hash_name(&self, id: UseId, hasher: &mut DefaultHasher) {
        let each = &self.uses[id];
        self.name(each.name).hash(hasher);
        match each.place {
            Place::Member(of) => self.hash_term(of, hasher),
            // A local name means the same wherever its declaration moves; which one it is can change.
            Place::Bare => match each.lexical {
                Lexical::Local(decl) if self.decls[decl].flags.has(Flags::LOCAL) => {
                    self.decls[decl].flags.hash(hasher);
                }
                _ => 0u8.hash(hasher),
            },
            _ => 1u8.hash(hasher),
        }
    }

    fn hash_term(&self, id: TermId, hasher: &mut DefaultHasher) {
        let term = &self.terms[id];
        discriminant(term).hash(hasher);
        match *term {
            Term::Unknown => {}
            Term::Name(name) => self.hash_name(name, hasher),
            Term::This { class, instance } => (class, instance).hash(hasher),
            Term::Literal(literal) => literal.hash(hasher),
            Term::Call { callee, args, spread, trailing_lambda } => {
                (spread, trailing_lambda).hash(hasher);
                self.hash_term(callee, hasher);
                self.hash_list(args, hasher);
            }
            Term::Element { of, part } => {
                part.hash(hasher);
                self.hash_term(of, hasher);
            }
            Term::Item { of, index } => {
                index.hash(hasher);
                self.hash_term(of, hasher);
            }
            Term::Either(left, right) | Term::Map(left, right) => {
                self.hash_term(left, hasher);
                self.hash_term(right, hasher);
            }
            Term::Function(signature) => self.hash_signature(signature, hasher),
            Term::Inline(path) => path.hash(hasher),
            Term::Union(list) => self.hash_list(list, hasher),
            Term::Applied { base, args } => {
                self.hash_term(base, hasher);
                self.hash_list(args, hasher);
            }
            Term::Construct(inner)
            | Term::Cast(inner)
            | Term::Address(inner)
            | Term::Dereference(inner)
            | Term::Await(inner)
            | Term::Pointer(inner)
            | Term::Sequence(inner)
            | Term::Channel(inner)
            | Term::Nullable(inner)
            | Term::TypeOf(inner) => self.hash_term(inner, hasher),
        }
    }
}
