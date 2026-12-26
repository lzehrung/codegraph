//! Go struct types that are one only because they write the same fields.
//!
//! Go converts between two such types, and assigns a value of one without a name to the other. A new name for a field in
//! one of them parts the two, and code breaks that never spells the field. So the new name needs a proof that values of
//! the two never meet:
//!
//! | The two types | Why they never meet |
//! |---|---|
//! | both have names | no conversion calls one of them, and no constraint has one |
//! | stand in the code of two functions or of two blocks | whatever hands a value on writes a type outside of the block |
//! | any other two, one without a name | nothing says so |

use std::collections::{HashMap, HashSet};

use super::{is_type, Declared, Doubt, DoubtKind};
use crate::engine::facts::{
    BaseKind, Decl, DeclId, DeclKind, FileFacts, Flags, Place, Scope, ScopeId, ScopeKind, Term, TermId, UseId,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::tables::FileId;
use crate::engine::text::Span;
use crate::engine::work::{count, Work};

/// The fields in `files` whose types a new name for the targets parts from the types of the targets.
pub(crate) fn parted(
    generation: &Generation,
    targets: &HashSet<Declared>,
    files: &[FileId],
    threads: usize,
) -> Vec<Doubt> {
    let own: Vec<_> = targets.iter().filter_map(|field| Struct::around(generation, *field)).collect();
    let Some(name) = own.first().map(|each| each.facts.name(each.facts.decls[each.field].name)) else {
        return Vec::new();
    };
    let mut others = Vec::new();
    for &file in files {
        let Some(facts) = generation.facts(file) else { continue };
        for (at, each) in facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name) {
            let Place::Declaration(decl) = each.place else { continue };
            let here = Declared { file, decl };
            let other = Struct::around(generation, here).filter(|_| !targets.contains(&here));
            others.extend(other.map(|other| (at, other)));
        }
    }
    let mut parted = Vec::new();
    for own in &own {
        let alike: Vec<_> = others.iter().filter(|(_, other)| own.is_like(other)).collect();
        let named = alike.iter().filter_map(|(_, other)| own.name.and(other.name));
        let converted = converted(generation, named.chain(own.name).collect(), threads);
        let meets = |other: &Struct| match (own.name, other.name) {
            (Some(left), Some(right)) => converted.contains(&left) || converted.contains(&right),
            _ => own.home.zip(other.home).is_none_or(|(left, right)| own.file == other.file && left.overlaps(right)),
        };
        let met = alike.into_iter().filter(|(_, other)| meets(other));
        parted.extend(met.map(|(at, other)| Doubt { kind: DoubtKind::Alike, file: other.file, at: Some(*at) }));
    }
    parted
}

/// Those of some types with names that a conversion can give a value of another type, also under the name of an alias or
/// of a type that is made from them.
fn converted(generation: &Generation, types: HashSet<Declared>, threads: usize) -> HashSet<Declared> {
    let mut found = HashSet::new();
    if types.len() < 2 {
        return found;
    }
    let mut known: HashMap<_, _> = types.iter().map(|each| (*each, *each)).collect();
    let mut open: Vec<_> = types.into_iter().collect();
    let spelled = |each: Declared| Some(generation.facts(each.file)?.name(each.get(generation)?.name));
    while !open.is_empty() {
        let names: HashSet<_> = open.iter().copied().filter_map(spelled).collect();
        // Only its own file knows a type that a function declares.
        let mut files = generation.mentions().of(names.iter().map(|name| About::Name(*name)));
        files.extend(open.drain(..).map(|each| each.file));
        generation.mentions().sort(&mut files);
        let mut uses = Vec::new();
        for file in files {
            let Some(facts) = generation.facts(file).filter(|facts| facts.package.is_some()) else { continue };
            count(Work::PartsCompared, facts.terms.len() + facts.bases.len());
            // `(*Type)(nil)` converts no value of another type, and `(*Type)(unsafe.Pointer(p))` takes any.
            let is_value = |arg: &TermId| match facts.terms[*arg] {
                Term::Literal(_) => false,
                Term::Call { callee, .. } => !is_pointer(facts, callee),
                _ => true,
            };
            let called = facts.terms.iter().filter_map(|(_, term)| match *term {
                Term::Call { callee, args } => facts.list(args).iter().any(is_value).then_some((callee, None)),
                _ => None,
            });
            let made = facts.bases.iter().filter(|base| matches!(base.kind, BaseKind::Same | BaseKind::Defines));
            let each = called.chain(made.map(|base| (base.term, Some(base.of))));
            let named = each.filter_map(|(term, made)| Some((file, name_in(facts, term)?, made)));
            uses.extend(named.filter(|(_, id, _)| names.contains(&facts.name(facts.uses[*id].name))));
        }
        let mut files: Vec<_> = uses.iter().map(|(file, ..)| *file).collect();
        files.dedup();
        generation.resolve(&files, threads);
        for (file, id, made) in uses {
            let Some((facts, results)) = generation.facts(file).zip(generation.results(file)) else { continue };
            if made.is_none() && results.open(id).is_some() {
                // Nobody knows what is called here, so it can be any that has the name.
                let name = Some(facts.name(facts.uses[id].name));
                found.extend(known.iter().filter(|(each, _)| spelled(**each) == name).map(|(_, ty)| *ty));
            }
            for each in Declared::all(generation, file, results, id) {
                let Some(&ty) = known.get(&each) else { continue };
                let Some(path) = made else {
                    found.insert(ty);
                    continue;
                };
                let is_made = |decl: &Decl| is_type(decl.kind) && decl.path == path;
                let others = facts.decls.iter().filter(|(_, decl)| is_made(decl));
                for other in others.map(|(decl, _)| Declared { file, decl }) {
                    known.entry(other).or_insert_with(|| {
                        open.push(other);
                        ty
                    });
                }
            }
        }
    }
    found
}

/// Whether a call makes an `unsafe.Pointer`.
fn is_pointer(facts: &FileFacts, callee: TermId) -> bool {
    let Term::Name(name) = facts.terms[callee] else { return false };
    let Place::Member(package) = facts.uses[name].place else { return false };
    facts.text(facts.uses[name].name) == "Pointer"
        && matches!(facts.terms[package], Term::Name(package) if facts.text(facts.uses[package].name) == "unsafe")
}

/// The name that a called or written type comes down to: `(*kit.Box[int])` is `Box`.
fn name_in(facts: &FileFacts, term: TermId) -> Option<UseId> {
    match facts.terms[term] {
        Term::Name(name) => Some(name),
        Term::Pointer(inner) | Term::Dereference(inner) | Term::Applied { base: inner, .. } => name_in(facts, inner),
        _ => None,
    }
}

/// The struct type around a field.
#[derive(Clone, Copy)]
struct Struct<'g> {
    generation: &'g Generation,
    file: FileId,
    facts: &'g FileFacts,
    field: DeclId,
    scope: ScopeId,
    /// The declaration that names it.
    name: Option<Declared>,
    /// The innermost block or function in whose code it stands.
    home: Option<Span>,
}

impl<'g> Struct<'g> {
    fn around(generation: &'g Generation, field: Declared) -> Option<Self> {
        let Declared { file, decl: field } = field;
        let facts = generation.facts(file)?;
        let Decl { kind, flags, scope, .. } = facts.decls[field];
        if kind != DeclKind::Variable || !flags.has(Flags::MEMBER) {
            return None;
        }
        // An alias is a word for a type without a name.
        let name = facts.scopes[scope].decl.filter(|decl| !facts.decls[*decl].flags.has(Flags::ALIAS));
        let name = name.map(|decl| Declared { file, decl });
        let start = facts.scopes[scope].span.start;
        let has_code = |each: &Scope| matches!(each.kind, ScopeKind::Block | ScopeKind::Function) && each.body <= start;
        let home = facts.scopes_from(scope).find(|(_, each)| has_code(each)).map(|(_, home)| home.span);
        Some(Self { generation, file, facts, field, scope, name, home })
    }

    /// Its fields in their order.
    fn fields(&self) -> Vec<&'g Decl> {
        let whole = self.facts.scopes[self.scope].span;
        let is_inside = |decl: &&Decl| whole.contains(decl.span);
        let (before, after) = self.facts.decls.as_slice().split_at(self.field.index());
        let earlier = before.iter().rev().take_while(is_inside).count();
        let inside = before[before.len() - earlier..].iter().chain(after.iter().take_while(is_inside));
        // The fields of a struct inside this one stand between its own.
        inside.inspect(|_| count(Work::PartsCompared, 1)).filter(|decl| decl.scope == self.scope).collect()
    }

    /// Whether both can be one type. The types of the fields are left out, because an alias can make two of them one.
    fn is_like(&self, other: &Self) -> bool {
        // A lower-case name of another package is another name.
        let same_unit = self.generation.unit(self.file) == self.generation.unit(other.file);
        let is_one = |(left, right): (&Decl, &Decl)| {
            self.facts.name(left.name) == other.facts.name(right.name)
                && left.flags.has(Flags::EMBEDDED) == right.flags.has(Flags::EMBEDDED)
                && (same_unit || left.flags.has(Flags::EXPORTED))
        };
        let (left, right) = (self.fields(), other.fields());
        left.len() == right.len() && left.into_iter().zip(right).all(is_one)
    }
}
