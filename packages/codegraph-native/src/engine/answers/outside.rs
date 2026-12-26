//! Where a value of a type goes to a place that wants a type from outside the project. Nobody here knows the members of
//! that type, and under a new name one of them could be missing.
//!
//! | Place | What says that it wants another type |
//! |---|---|
//! | an argument | the written type of the parameter, or a function from outside |
//! | the result of a function | its written type, with a value in the body that nothing else takes in |
//! | a property of a literal | the written type of the property that the key names |
//! | a variable, a field, an element | the written type in front of the value |
//!
//! The facts do not say which value a function returns or a variable gets. So the second row takes every such value, and the
//! last one whatever stands in front of the value on its line, or directly in front of it.

use std::collections::HashSet;

use super::references::{roles, Doubt, DoubtKind};
use super::{is_type, Declared};
use crate::engine::facts::{
    of_values, Decl, DeclKind, FileFacts, Flags, Place, ScopeKind, Term, TermId, Typing, Usage, Use, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::resolve::{FileResults, Resolution};
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// How many terms behind each other are followed.
const MAX_DEPTH: u32 = 16;

pub(super) struct Handing<'g> {
    pub generation: &'g Generation,
    /// The declarations of the type, and those that only give it another name.
    pub types: &'g HashSet<Declared>,
    /// The member that a type from outside can ask for.
    pub member: &'g str,
}

#[derive(Clone, Copy)]
struct Source<'g> {
    file: FileId,
    facts: &'g FileFacts,
    results: &'g FileResults,
}

/// What a written type is looked through for.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Sought {
    /// The type itself.
    Own,
    /// One from outside that can ask for the member.
    Outside,
}

impl<'g> Handing<'g> {
    /// The first place of a file where a value of the type meets one from outside.
    pub(super) fn find(&self, file: FileId) -> Option<Doubt> {
        let of = self.source(file)?;
        count(Work::PartsCompared, of.facts.terms.len() + of.facts.decls.len());
        count(Work::UsesSeen, of.facts.uses.len());
        let at = self.in_calls(of).or_else(|| self.in_literals(of)).or_else(|| self.in_statements(of))?;
        Some(Doubt { kind: DoubtKind::Outside, file, at: Some(at) })
    }

    fn source(&self, file: FileId) -> Option<Source<'g>> {
        Some(Source { file, facts: self.generation.facts(file)?, results: self.generation.results(file)? })
    }

    fn in_calls(&self, of: Source<'g>) -> Option<UseId> {
        of.facts.terms.iter().find_map(|(_, term)| {
            let Term::Call { callee, args } = *term else { return None };
            let mut args = of.facts.list(args).iter().enumerate();
            let (_, value) =
                args.find(|(index, value)| self.holds(of, **value, 0) && self.is_wanted(of, callee, *index))?;
            first_name(of.facts, *value)
        })
    }

    /// Whether the parameter of a function wants a type from outside.
    fn is_wanted(&self, of: Source<'g>, callee: TermId, index: usize) -> bool {
        let id = match of.facts.terms[callee] {
            Term::Name(id) => id,
            Term::Applied { base, .. } => return self.is_wanted(of, base, index),
            _ => return false,
        };
        if is_outside(of, id) {
            return self.asks(of, id);
        }
        self.declared(of, id).any(|(each, them)| {
            let Some(signature) = them.decls[each.decl].signature.map(|id| &them.signatures[id]) else { return false };
            let params = them.list(signature.params);
            params.get(index).or(params.last()).is_some_and(|param| self.wants(each.file, *param))
        })
    }

    fn in_literals(&self, of: Source<'g>) -> Option<UseId> {
        of.facts.uses.iter().find_map(|(id, each)| {
            let (Place::Key(_) | Place::KeyOrName(_)) = each.place else { return None };
            let own = |role: &Use| match role.place {
                Place::Declaration(decl) => Some(of.facts.decls[decl].typing),
                _ => None,
            };
            let Typing::Value(value) = roles(of.facts, id).iter().find_map(own)? else { return None };
            let is_met = self.holds(of, value, 0) && self.is_wanting(of, id);
            first_name(of.facts, value).filter(|_| is_met)
        })
    }

    fn in_statements(&self, of: Source<'g>) -> Option<UseId> {
        let facts = of.facts;
        let taken = taken_in(facts);
        let free = facts.terms.ids().filter(|id| !taken.contains(&id.index()));
        let held = free.filter(|id| self.holds(of, *id, 0));
        // A variable holds a copy of its value.
        let of_decls = facts.decls.iter().filter_map(|(_, decl)| match decl.typing {
            Typing::Value(value) => first_name(facts, value).map(|id| id.index()),
            _ => None,
        });
        let of_decls: HashSet<_> = of_decls.collect();
        // `Row[Key]` in a type is no value.
        let is_value = |id: &UseId| !is_in_type(&facts.uses[*id]) && !of_decls.contains(&id.index());
        let mut values: Vec<_> = held.filter_map(|id| first_name(facts, id)).filter(is_value).collect();
        values.sort_unstable_by_key(|id| id.index());
        let returned = values.iter().find(|value| {
            let mut around = facts.scopes_from(facts.uses[**value].scope);
            let function = around.find(|(_, scope)| scope.kind == ScopeKind::Function);
            let decl = function.and_then(|(_, scope)| scope.decl).map(|decl| &facts.decls[decl]);
            let signature = decl.and_then(|decl| decl.signature).map(|id| &facts.signatures[id]);
            signature.is_some_and(|own| facts.list(own.results).iter().any(|result| self.wants(of.file, *result)))
        });
        let mut seen = 0;
        let mut given = values.iter().filter(|value| {
            let is_given = self.is_given(of, seen, **value);
            seen = value.index();
            is_given
        });
        returned.or_else(|| given.next()).copied()
    }

    /// Whether a type from outside stands in front of a value, or something that has such a type. Nothing before `seen`
    /// does.
    fn is_given(&self, of: Source<'g>, seen: usize, value: UseId) -> bool {
        let line = |id: UseId| of.facts.lines.line_and_column(of.facts.uses[id].span.start).0;
        let mut open = Vec::new();
        for id in (seen..value.index()).rev().map(UseId::new) {
            open.push(id);
            let each = &of.facts.uses[id];
            if is_in_type(each) {
                continue;
            }
            // Nothing here gives a parameter its value, nor a member of an interface.
            let is_without = |decl: &Decl| decl.flags.has(Flags::PARAMETER) || decl.flags.has(Flags::STRUCTURAL);
            let is_place = !matches!(each.place, Place::Declaration(decl) if is_without(&of.facts.decls[decl]));
            if is_place && open.iter().any(|id| self.is_wanting(of, *id)) {
                return true;
            }
            open.clear();
            if line(id) != line(value) {
                return false;
            }
        }
        open.iter().any(|id| self.is_wanting(of, *id))
    }

    /// Whether a name stands for a type from outside, or for something that has one.
    fn is_wanting(&self, of: Source<'g>, id: UseId) -> bool {
        let each = &of.facts.uses[id];
        if is_in_type(each) {
            return self.is_name_of(of, id, Sought::Outside, 0);
        }
        let is_key = matches!(each.place, Place::Key(_) | Place::KeyOrName(_));
        match each.place {
            Place::Declaration(decl) => self.has_wanting(of, of.facts.decls[decl].typing),
            _ if !is_key && each.usage != Usage::Write => false,
            _ if is_outside(of, id) => self.asks(of, id),
            _ => self.declared(of, id).any(|(each, them)| {
                self.source(each.file).is_some_and(|other| self.has_wanting(other, them.decls[each.decl].typing))
            }),
        }
    }

    fn has_wanting(&self, of: Source<'g>, typing: Typing) -> bool {
        match typing {
            Typing::Written(ty) => self.wants(of.file, ty),
            // `const name: Type = value`
            Typing::Value(value) => matches!(of.facts.terms[value], Term::Cast(ty) if self.wants(of.file, ty)),
            Typing::Unknown => false,
        }
    }

    /// Whether a value has the type.
    fn holds(&self, of: Source<'g>, term: TermId, depth: u32) -> bool {
        if depth >= MAX_DEPTH {
            return false;
        }
        let inside = |term: TermId| self.holds(of, term, depth + 1);
        let names = |file: FileId, ty: TermId| self.names(file, ty, Sought::Own, depth + 1);
        match of.facts.terms[term] {
            Term::Name(id) => self.declared(of, id).any(|(each, them)| match them.decls[each.decl].typing {
                _ if is_type(them.decls[each.decl].kind) => false,
                Typing::Written(ty) => names(each.file, ty),
                Typing::Value(value) => self.source(each.file).is_some_and(|of| self.holds(of, value, depth + 1)),
                Typing::Unknown => false,
            }),
            Term::This { class, instance } => {
                let is_own = |each: &Declared| {
                    let path = each.get(self.generation).map(|decl| decl.path);
                    each.file == of.file && path == Some(of_values(class))
                };
                instance && self.types.iter().any(is_own)
            }
            Term::Construct(ty) | Term::Cast(ty) => names(of.file, ty),
            Term::Address(inner)
            | Term::Dereference(inner)
            | Term::Await(inner)
            | Term::Sequence(inner)
            | Term::TypeOf(inner) => inside(inner),
            Term::Either(one, other) => inside(one) || inside(other),
            Term::OneOf(list) => of.facts.list(list).iter().any(|each| inside(*each)),
            Term::Call { callee, args } => {
                let Term::Name(id) = of.facts.terms[callee] else { return names(of.file, callee) };
                if is_outside(of, id) {
                    // `new(T)`
                    let first = of.facts.list(args).first().filter(|_| of.facts.uses[id].place == Place::Bare);
                    return first.is_some_and(|first| names(of.file, *first));
                }
                self.declared(of, id).any(|(each, them)| {
                    let signature = them.decls[each.decl].signature.map(|id| &them.signatures[id]);
                    let results = signature.map_or(&[][..], |own| them.list(own.results));
                    // `T(value)`
                    self.types.contains(&each) || results.iter().any(|ty| names(each.file, *ty))
                })
            }
            _ => false,
        }
    }

    fn wants(&self, file: FileId, ty: TermId) -> bool {
        self.names(file, ty, Sought::Outside, 0)
    }

    /// Whether a written type names one, also as a part of another type or as the constraint of a parameter.
    fn names(&self, file: FileId, ty: TermId, sought: Sought, depth: u32) -> bool {
        let Some(of) = self.source(file).filter(|_| depth < MAX_DEPTH) else { return false };
        let inside = |ty: TermId| self.names(file, ty, sought, depth + 1);
        let any = |list| of.facts.list(list).iter().any(|each| inside(*each));
        match of.facts.terms[ty] {
            Term::Name(id) => self.is_name_of(of, id, sought, depth),
            Term::Applied { base, args } => inside(base) || any(args),
            Term::Union(list) => any(list),
            Term::Map(key, value) => inside(key) || inside(value),
            Term::Pointer(inner) | Term::Dereference(inner) | Term::Sequence(inner) | Term::Channel(inner) => {
                inside(inner)
            }
            _ => false,
        }
    }

    fn is_name_of(&self, of: Source<'g>, id: UseId, sought: Sought, depth: u32) -> bool {
        if is_outside(of, id) {
            return sought == Sought::Outside && self.asks(of, id);
        }
        self.declared(of, id).any(|(each, them)| {
            let decl = &them.decls[each.decl];
            let is_other_name = decl.flags.has(Flags::ALIAS) || decl.flags.has(Flags::TYPE_PARAMETER);
            let stands_for = |ty: TermId| self.names(each.file, ty, sought, depth + 1);
            sought == Sought::Own && self.types.contains(&each)
                || is_other_name
                    && decl.kind == DeclKind::Type
                    && matches!(decl.typing, Typing::Written(ty) if stands_for(ty))
        })
    }

    fn asks(&self, of: Source<'g>, id: UseId) -> bool {
        (of.facts.rules().asks_for)(self.generation, of.file, id, self.member)
    }

    fn declared(&self, of: Source<'g>, id: UseId) -> impl Iterator<Item = (Declared, &'g FileFacts)> + use<'g> {
        let generation = self.generation;
        let all = Declared::all(generation, of.file, of.results, id);
        all.filter_map(|each| Some((each, generation.facts(each.file)?)))
    }
}

fn is_outside(of: Source, id: UseId) -> bool {
    of.results.uses[id.index()] == Resolution::External
}

fn is_in_type(each: &Use) -> bool {
    matches!(each.usage, Usage::Type | Usage::Qualifier)
}

/// The terms that another one, a use or a declaration takes in. All others are what a statement does something with.
fn taken_in(facts: &FileFacts) -> HashSet<usize> {
    let mut taken = HashSet::new();
    let mut take = |term: TermId| {
        taken.insert(term.index());
    };
    for (_, term) in facts.terms.iter() {
        match *term {
            Term::Call { callee: base, args: list } | Term::Applied { base, args: list } => {
                take(base);
                facts.list(list).iter().for_each(|each| take(*each));
            }
            Term::Union(list) | Term::OneOf(list) => facts.list(list).iter().for_each(|each| take(*each)),
            Term::Either(one, other) | Term::Map(one, other) => {
                take(one);
                take(other);
            }
            Term::Construct(of)
            | Term::Cast(of)
            | Term::Element { of, .. }
            | Term::Item { of, .. }
            | Term::Address(of)
            | Term::Dereference(of)
            | Term::Await(of)
            | Term::Pointer(of)
            | Term::Sequence(of)
            | Term::Channel(of)
            | Term::ConstraintOf { base: of, .. }
            | Term::TypeOf(of) => take(of),
            Term::Unknown
            | Term::Name(_)
            | Term::This { .. }
            | Term::Literal(_)
            | Term::Function(_)
            | Term::Inline(_)
            | Term::Loaded(_)
            | Term::Exports => {}
        }
    }
    for (_, each) in facts.uses.iter() {
        if let Place::Member(of) | Place::Key(of) | Place::KeyOrName(of) = each.place {
            take(of);
        }
    }
    for (_, decl) in facts.decls.iter() {
        if let Typing::Written(of) | Typing::Value(of) = decl.typing {
            take(of);
        }
    }
    for (_, signature) in facts.signatures.iter() {
        let lists = [signature.params, signature.results].into_iter().flat_map(|list| facts.list(list));
        lists.copied().chain(signature.receiver).for_each(&mut take);
    }
    facts.bases.iter().for_each(|base| take(base.term));
    facts.constraints.iter().for_each(|constraint| take(constraint.term));
    taken
}

/// The first name in a term, which says where it stands.
pub(super) fn first_name(facts: &FileFacts, term: TermId) -> Option<UseId> {
    match facts.terms[term] {
        Term::Name(id) => Some(id),
        Term::Call { callee: of, .. }
        | Term::Applied { base: of, .. }
        | Term::Item { of, .. }
        | Term::Construct(of)
        | Term::Cast(of)
        | Term::Address(of)
        | Term::Dereference(of)
        | Term::Await(of)
        | Term::Pointer(of)
        | Term::Sequence(of)
        | Term::TypeOf(of)
        | Term::Either(of, _) => first_name(facts, of),
        Term::OneOf(list) => facts.list(list).iter().find_map(|each| first_name(facts, *each)),
        _ => None,
    }
}
