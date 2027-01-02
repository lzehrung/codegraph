//! What ties a member of an ECMAScript type to other types, whatever its uses are.
//!
//! The compiler compares types by their members, so a new name for one can break code that never spells it:
//!
//! | Tie | What says so | A new name |
//! |---|---|---|
//! | a type extends or implements another one | the declaration | reaches all of them together |
//! | a class extends two classes with the member | the declaration | reaches both, because the code of one runs that of the other |
//! | a value of one type stands for the other | nothing, as long as some file sees both types | is refused |
//! | a type from outside is extended, also further up, or added to | the declaration | is refused |
//! | a class has the member and a base that is made when the code runs: `extends make(Base)` | nothing | is refused |
//! | code finds the member by a string, or makes another name from its name | the string or the type | is refused |
//!
//! Values of two classes can stand for each other as well, but only if one class has all public members of the other one.
//! Most classes that share the name of a method have nothing else in common.
//!
//! Not seen:
//! - A value that is returned, assigned or passed where a type from outside is written, such as a `ClientResponse` of the
//!   project for a `Response`. Only the clauses of a type are looked at.
//! - A key written by hand in the form that a type gives to other names, such as `$purge` for the method `purge` behind
//!   `` `$${Method}` ``. The facts do not keep the text around the hole of a template type.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::new_names::uses_of;
use super::references::{places, references, Doubt, DoubtKind, Purpose, Site};
use super::things::{is_of_outside, same};
use super::{is_type, name_in, Declared};
use crate::engine::facts::{
    of_name, of_values, Base, BaseKind, Decl, DeclId, DeclKind, Family, FileFacts, Flags, Meaning, Place, ScopeKind,
    Term, TermId, TypePath, Typing, Usage, UseId, DATA, EXPORTS_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::Resolution;
use crate::engine::rules::DeclRole;
use crate::engine::tables::FileId;
use crate::engine::work::{count, Work};

/// A type by its file and its path there. Not every type has a declaration.
pub(super) type Holder = (FileId, TypePath);

/// How many types behind each other are followed.
const MAX_DEPTH: u32 = 32;

/// A member and every other one that has to have the same name.
#[derive(Default)]
pub(crate) struct Related {
    pub members: Vec<Declared>,
    /// Why there can be more of them.
    pub doubts: Vec<Doubt>,
    pub obstacles: Vec<Doubt>,
}

/// What stands behind the name of a type or its written form.
#[derive(Default)]
struct Behind {
    types: Vec<Holder>,
    /// A type from outside is a part of it.
    is_outside: bool,
    /// Nobody knows a part of it.
    is_open: bool,
}

/// The members that types share with the ones that these belong to, and what stands against a new name for them.
pub(crate) fn related(
    generation: &Generation,
    targets: &[Declared],
    new_name: Option<Name>,
    threads: usize,
) -> Related {
    related_if(generation, targets, new_name, threads, |_, _| true)
}

/// [`related`] for a language in which some members have nothing to do with those of the same name above and below.
pub(super) fn related_if(
    generation: &Generation,
    targets: &[Declared],
    new_name: Option<Name>,
    threads: usize,
    is_shared: fn(&FileFacts, &Decl) -> bool,
) -> Related {
    let mut found = Related::default();
    let own = targets.iter().find_map(|target| {
        let decl = target.get(generation).filter(|decl| decl.flags.has(Flags::MEMBER))?;
        Some((*target, generation.facts(target.file)?, decl))
    });
    let Some((target, facts, decl)) = own else { return found };
    let name = facts.name(decl.name);
    if of_name(decl.container) == EXPORTS_PATH {
        let taken = new_name.and_then(|name| facts.declared_in(decl.container, name).next());
        let (kind, file) = (DoubtKind::Taken, target.file);
        found.obstacles.extend(taken.map(|taken| Doubt { kind, file, at: facts.declaring_use(taken) }));
        return found;
    }
    let is_static = of_name(decl.container) == decl.container;
    let is_private = facts.text(decl.name).starts_with('#');
    let is_guarded = decl.flags.has(Flags::GUARDED) || is_private;
    let own = (target.file, of_values(decl.container));
    let mut kin = Kin { is_static, threads, ..Kin::new(generation, facts.language.family()) };
    kin.enter(own, true);
    while let Some((holder @ (file, path), is_first)) = kin.open.pop() {
        let Some(facts) = generation.facts(file) else { continue };
        let side = if is_static { of_name(path) } else { path };
        let doubt = |kind, at| Doubt { kind, file, at };
        let counts = |decl: &DeclId| holder == own || is_shared(facts, &facts.decls[*decl]);
        let declared: Vec<_> = facts.declared_in(side, name).filter(counts).collect();
        if is_static && holder != own && !declared.is_empty() {
            // `this.name()` in a static method can mean this one, and the compiler does not connect the two.
            found.obstacles.push(doubt(DoubtKind::Linked, facts.declaring_use(declared[0])));
            continue;
        }
        // Members of the same name as the old one are looked at with everything else that gets the new one.
        if let Some(name) = new_name.filter(|_| is_first) {
            let own = facts.declared_in(side, name).next().filter(|_| declared.is_empty());
            let taken = own.map(|own| facts.declaring_use(own)).or_else(|| given_in(facts, side, name).map(Some));
            found.obstacles.extend(taken.map(|at| doubt(DoubtKind::Taken, at)));
        }
        let is_whole = kin.seen[&holder] || !declared.is_empty();
        kin.seen.insert(holder, is_whole);
        let tokens = declared.into_iter().flat_map(|decl| of_token(facts, decl));
        found.members.extend(tokens.map(|decl| Declared { file, decl }));
        if is_private {
            // No type but the class itself has it.
            break;
        }
        let given = bases(facts, path).filter(|base| kin.gives(base));
        let given: Vec<_> = given.map(|base| (base, kin.behind(file, base.term, 0))).collect();
        // In a class with two of them, what one says itself can run in place of what the other one says.
        let has_code = |base: &Base| matches!(base.kind, BaseKind::Extends | BaseKind::Embeds);
        let is_met = given.iter().filter(|(base, behind)| has_code(base) && kin.is_code(behind)).count() > 1;
        for (base, behind) in given {
            let at = name_in(facts, base.term);
            // A type that only gets the member hands it to whatever it implements, and leaves its other bases alone.
            let is_tied = is_whole || is_met || base.kind == BaseKind::Implements;
            let (mut is_outside, mut is_open) = (behind.is_outside, behind.is_open);
            for ty in behind.types {
                let known = kin.seen.get(&ty).copied();
                if is_tied && (known.is_some() || kin.has_such(ty, name, is_shared)) {
                    let is_other = is_static && known.is_none();
                    found.obstacles.extend(is_other.then(|| doubt(DoubtKind::Linked, at)));
                    if !is_static {
                        kin.enter(ty, true);
                    }
                } else if known.is_none() {
                    let is_taken = new_name.is_some_and(|name| kin.has(ty, name));
                    found.obstacles.extend(is_taken.then(|| doubt(DoubtKind::Taken, at)));
                    // What stands further up can have either name, although this type does not.
                    let above = kin.above(ty);
                    is_outside |= above.is_outside;
                    is_open |= above.is_open;
                }
            }
            if is_tied && !is_guarded {
                found.obstacles.extend(is_outside.then(|| doubt(DoubtKind::Outside, at)));
                found.doubts.extend(is_open.then(|| doubt(DoubtKind::Linked, at)));
            }
        }
        if !is_first {
            continue;
        }
        for part in kin.declarations(holder) {
            let is_added = !is_guarded && is_of_outside(generation, part);
            let at = facts.declaring_use(part.decl);
            found.obstacles.extend(is_added.then(|| doubt(DoubtKind::Outside, at)));
            for other in same(generation, part).members {
                let path = other.get(generation).map_or(0, |decl| of_values(decl.path));
                kin.enter((other.file, path), is_whole);
            }
        }
        kin.enter_extending(holder, &mut found.doubts);
    }
    found.members.sort_unstable_by_key(|each| (each.file, each.decl.index()));
    found.members.dedup();
    if !is_private {
        found.obstacles.extend(kin.derived());
        found.obstacles.extend(kin.made(&[Some(name), new_name]));
    }
    found
}

/// What the token of a declaration declares: `constructor(private store: Store)` makes a field and a parameter.
pub(super) fn of_token(facts: &FileFacts, id: DeclId) -> impl Iterator<Item = DeclId> + '_ {
    let near = [id.index().checked_sub(1), Some(id.index()), Some(id.index() + 1)].into_iter().flatten();
    let is_same = move |at: &usize| {
        let both = facts.decls.as_slice().get(*at).map(|decl| [decl, &facts.decls[id]]);
        // What only narrows a type is no declaration of its own.
        both.is_some_and(|both| both[0].span == both[1].span && both.iter().all(|decl| decl.narrows.is_none()))
    };
    near.filter(is_same).map(DeclId::new)
}

/// Where the code of a script class gives its value a member that nothing declares: `this.name = value`.
fn given_in(facts: &FileFacts, side: TypePath, name: Name) -> Option<UseId> {
    if !facts.is_untyped {
        return None;
    }
    let is_own = |of: TermId| match facts.terms[of] {
        Term::This { class, instance } => side == if instance { of_values(class) } else { of_name(class) },
        _ => false,
    };
    uses_of(facts, name).find(|at| matches!(facts.uses[*at].place, Place::Member(of) if is_own(of)))
}

/// The clauses that give a type members or ask for them.
fn bases(facts: &FileFacts, path: TypePath) -> impl Iterator<Item = &Base> {
    count(Work::PartsCompared, facts.bases.len());
    facts.bases.iter().filter(move |base| of_values(base.of) == path)
}

/// Whether the types on both sides of a clause have the same members. `implements` says nothing about static ones.
fn gives(base: &Base, is_static: bool) -> bool {
    match base.kind {
        BaseKind::Extends | BaseKind::Joins | BaseKind::Either => true,
        BaseKind::Implements => !is_static,
        _ => false,
    }
}

/// The types around one that have the member too, step by step.
pub(super) struct Kin<'g> {
    generation: &'g Generation,
    family: Family,
    is_static: bool,
    /// Whether a type has the members of what it embeds as its own.
    embeds: bool,
    threads: usize,
    /// Each type, and whether all that gives it the member is tied. Without that only one of its bases is.
    seen: HashMap<Holder, bool>,
    /// The types to look at, and whether it is for the first time.
    open: Vec<(Holder, bool)>,
    above: RefCell<HashMap<Holder, Rc<Behind>>>,
}

impl<'g> Kin<'g> {
    pub(super) fn new(generation: &'g Generation, family: Family) -> Self {
        let (seen, open, above) = (HashMap::new(), Vec::new(), RefCell::default());
        let embeds = family.rules().embeds != super::EdgeLabel::Implements;
        Self { generation, family, is_static: false, embeds, threads: 1, seen, open, above }
    }

    pub(super) fn with(self, threads: usize) -> Self {
        Self { threads, ..self }
    }

    fn gives(&self, base: &Base) -> bool {
        gives(base, self.is_static) || self.embeds && base.kind == BaseKind::Embeds
    }

    /// The next of the types that somebody has entered, or of those below them.
    pub(super) fn next_below(&mut self, doubts: &mut Vec<Doubt>) -> Option<Holder> {
        let (holder, _) = self.open.pop()?;
        self.enter_extending(holder, doubts);
        Some(holder)
    }

    pub(super) fn enter(&mut self, holder: Holder, is_whole: bool) {
        let was = self.seen.get(&holder).copied();
        if was.is_none_or(|was| is_whole && !was) {
            self.seen.insert(holder, is_whole);
            self.open.push((holder, was.is_none()));
        }
    }

    /// Whether a type declares a member or gets it from another one.
    pub(super) fn has(&self, holder: Holder, name: Name) -> bool {
        self.has_such(holder, name, |_, _| true)
    }

    fn has_such(&self, holder: Holder, name: Name, is_it: fn(&FileFacts, &Decl) -> bool) -> bool {
        self.above(holder).types.iter().any(|(file, path)| {
            let side = if self.is_static { of_name(*path) } else { *path };
            let facts = self.generation.facts(*file);
            facts.is_some_and(|facts| facts.declared_in(side, name).any(|decl| is_it(facts, &facts.decls[decl])))
        })
    }

    /// The names of the types that a type gets members from, or that ask for some, and that nobody here has read.
    pub(super) fn unread(&self, holder: Holder) -> Vec<(FileId, UseId)> {
        let of = |&(file, path): &Holder| {
            let facts = self.generation.facts(file)?;
            let bases = bases(facts, path).filter(|base| self.gives(base));
            let unread = bases.filter(|base| {
                let behind = self.behind(file, base.term, 0);
                behind.is_open || behind.types.is_empty()
            });
            Some(unread.filter_map(|base| Some((file, name_in(facts, base.term)?))).collect::<Vec<_>>())
        };
        self.above(holder).types.iter().filter_map(of).flatten().collect()
    }

    /// A type and all that it gets members from, step by step.
    fn above(&self, holder: Holder) -> Rc<Behind> {
        if let Some(known) = self.above.borrow().get(&holder) {
            return known.clone();
        }
        let (mut all, mut seen) = (Behind { types: vec![holder], ..Behind::default() }, HashSet::from([holder]));
        let mut at = 0;
        while let Some(&(file, path)) = all.types.get(at) {
            at += 1;
            let Some(facts) = self.generation.facts(file) else { continue };
            for base in bases(facts, path).filter(|base| self.gives(base)) {
                let behind = self.behind(file, base.term, 0);
                all.types.extend(behind.types.into_iter().filter(|ty| seen.insert(*ty)));
                all.is_outside |= behind.is_outside;
                all.is_open |= behind.is_open;
            }
        }
        let all = Rc::new(all);
        self.above.borrow_mut().insert(holder, all.clone());
        all
    }

    /// Whether a type gets members from another one.
    pub(super) fn is_above(&self, other: Holder, holder: Holder) -> bool {
        self.above(holder).types.contains(&other)
    }

    /// The types that a value can have, if all of them are known.
    pub(super) fn types_behind(&self, file: FileId, term: TermId) -> Option<Vec<Holder>> {
        let Behind { types, is_outside, is_open } = self.behind(file, term, 0);
        (!is_outside && !is_open && !types.is_empty()).then_some(types)
    }

    /// A class with one of these names and a base that is made when the code runs. That can be any class, so the member of
    /// this one can stand in place of the one with the name.
    fn made(&self, names: &[Option<Name>]) -> Option<Doubt> {
        let mut kin =
            Kin { is_static: self.is_static, threads: self.threads, ..Kin::new(self.generation, self.family) };
        for file in self.generation.mentions().of([About::Makes(self.family)]) {
            let Some(facts) = self.generation.facts(file) else { continue };
            for base in facts.made_bases().filter(|base| self.is_any(file, facts, base.term)) {
                kin.enter((file, of_values(base.of)), true);
            }
        }
        while let Some((holder, _)) = kin.open.pop() {
            if names.iter().flatten().any(|name| kin.has(holder, *name)) {
                let (file, own) = (holder.0, kin.declarations(holder));
                let at = own.first().and_then(|own| self.generation.facts(file)?.declaring_use(own.decl));
                return Some(Doubt { kind: DoubtKind::Linked, file, at });
            }
            kin.enter_extending(holder, &mut Vec::new());
        }
        None
    }

    /// Whether a base can be any class of the project. What code from outside makes of nothing from here is not one.
    fn is_any(&self, file: FileId, facts: &FileFacts, base: TermId) -> bool {
        let is_foreign = |term| {
            let behind = self.behind(file, term, 0);
            behind.types.is_empty() && !behind.is_open
        };
        match facts.terms[base] {
            Term::Call { callee, args } => !is_foreign(callee) || !facts.list(args).iter().all(|arg| is_foreign(*arg)),
            _ => self.behind(file, base, 0).is_open,
        }
    }

    /// Whether a base can bring code along: a class, or what nobody here has read.
    fn is_code(&self, behind: &Behind) -> bool {
        let is_class = |(file, path): &Holder| {
            let facts = self.generation.facts(*file);
            facts.is_some_and(|facts| {
                facts.first_with_path(*path).is_some_and(|decl| facts.decls[decl].kind == DeclKind::Class)
            })
        };
        behind.is_open || behind.is_outside || behind.types.iter().any(is_class)
    }

    /// What stands behind a term that is written as a type or as the base of a class.
    fn behind(&self, file: FileId, term: TermId, depth: u32) -> Behind {
        let open = Behind { is_open: true, ..Behind::default() };
        let known = |path| Behind { types: vec![(file, of_values(path))], ..Behind::default() };
        let Some(facts) = self.generation.facts(file).filter(|_| depth < MAX_DEPTH) else { return open };
        let id = match facts.terms[term] {
            Term::Name(id) => id,
            Term::Inline(path) | Term::This { class: path, .. } => return known(path),
            Term::Applied { base, .. } | Term::Cast(base) | Term::TypeOf(base) => {
                return self.behind(file, base, depth + 1);
            }
            Term::Literal(_) => return Behind::default(),
            Term::Sequence(_) => return Behind { is_outside: true, ..Behind::default() },
            _ => return open,
        };
        let Some(results) = self.generation.results(file) else { return open };
        let mut found = Behind::default();
        found.is_outside = results.of(id) == Resolution::External;
        found.is_open = results.open(id).is_some();
        for each in Declared::all(self.generation, file, results, id) {
            let Some(decl) = each.get(self.generation) else { continue };
            if matches!(decl.kind, DeclKind::Class | DeclKind::Interface) {
                found.types.push((each.file, decl.path));
                continue;
            }
            let (Typing::Written(term) | Typing::Value(term)) = decl.typing else {
                found.is_open = true;
                continue;
            };
            let next = self.behind(each.file, term, depth + 1);
            found.types.extend(next.types);
            found.is_outside |= next.is_outside;
            found.is_open |= next.is_open;
        }
        found
    }

    /// The declarations that name a type in its own file.
    fn declarations(&self, (file, path): Holder) -> Vec<Declared> {
        let Some(facts) = self.generation.facts(file) else { return Vec::new() };
        count(Work::PartsCompared, facts.decls.len());
        let is_one = |decl: &Decl| {
            let is_name = is_type(decl.kind) && decl.path == path;
            // `type Both = One & Other`
            let stands_for = |term: TermId| matches!(facts.terms[term], Term::Inline(own) if own == path);
            is_name || matches!(decl.typing, Typing::Written(term) if decl.flags.has(Flags::ALIAS) && stands_for(term))
        };
        facts.decls.iter().filter(|(_, decl)| is_one(decl)).map(|(decl, _)| Declared { file, decl }).collect()
    }

    /// Goes on to the types that extend, implement or join one, also under another name for it.
    fn enter_extending(&mut self, holder: Holder, doubts: &mut Vec<Doubt>) {
        let mut names = self.declarations(holder);
        let mut known = HashSet::new();
        while let Some(name) = names.pop() {
            if !known.insert(name) {
                continue;
            }
            let uses = references(self.generation, name, Purpose::Read, self.threads);
            // One of these can extend the type. What can be a part of it has a token of its own for each member, so only what
            // it extends itself says more.
            let says_more = |doubt: &Doubt| {
                let there = self.generation.facts(doubt.file).zip(doubt.at);
                let part = there.and_then(|(facts, at)| Some((facts, &facts.decls[facts.declared_with(at)?])));
                part.is_none_or(|(facts, decl)| {
                    facts.bases.iter().any(|base| base.of == of_values(decl.path) && base.kind != BaseKind::Adds)
                })
            };
            doubts.extend(uses.doubts.into_iter().filter(says_more));
            for part in uses.sites.chunk_by(|one, other| one.file == other.file) {
                let file = part[0].file;
                let Some(facts) = self.generation.facts(file) else { continue };
                let here: HashSet<_> = part.iter().map(|site| site.at.index()).collect();
                let is_meant = |term: TermId| name_in(facts, term).is_some_and(|id| here.contains(&id.index()));
                count(Work::PartsCompared, facts.bases.len() + facts.decls.len());
                let extending: Vec<_> = facts.bases.iter().filter(|base| self.gives(base) && is_meant(base.term)).collect();
                for base in extending {
                    self.enter((file, of_values(base.of)), base.kind == BaseKind::Implements);
                }
                let is_alias = |decl: &Decl| match decl.typing {
                    Typing::Written(term) => decl.flags.has(Flags::ALIAS) && is_meant(term),
                    // `const Alias = Class`
                    Typing::Value(term) => !decl.flags.has(Flags::MEMBER) && is_meant(term),
                    Typing::Unknown => false,
                };
                let aliases = facts.decls.iter().filter(|(_, decl)| is_alias(decl));
                names.extend(aliases.map(|(decl, _)| Declared { file, decl }));
            }
        }
    }

    /// A type that makes names out of those of one of the types, or of one that nobody knows.
    fn derived(&self) -> Option<Doubt> {
        let files = self.generation.mentions().of([About::Derives(self.family)]);
        files.into_iter().find_map(|file| {
            let facts = self.generation.facts(file)?;
            let term = facts.derived.iter().find(|term| {
                let behind = self.behind(file, **term, 0);
                behind.is_open || behind.types.iter().any(|ty| self.seen.contains_key(ty))
            })?;
            Some(Doubt { kind: DoubtKind::Derived, file, at: name_in(facts, *term) })
        })
    }

    /// Whether some code can have a value of a class. Nobody makes one of a class that nothing names.
    fn is_used(&self, holder: Holder) -> bool {
        let names = self.declarations(holder);
        let is_named = |name: &Declared| {
            let uses = references(self.generation, *name, Purpose::Read, self.threads);
            !uses.sites.is_empty() || !uses.doubts.is_empty()
        };
        names.is_empty() || names.iter().any(is_named)
    }

    /// The members of the values of a class, and whether a value can lack each. Nothing if it has some that nobody knows.
    fn members(&self, holder: Holder) -> Option<HashMap<Name, bool>> {
        let (mut names, mut seen, mut open) = (HashMap::new(), HashSet::from([holder]), vec![holder]);
        while let Some((file, path)) = open.pop() {
            let facts = self.generation.facts(file)?;
            count(Work::PartsCompared, facts.decls.len());
            let own = facts.decls.iter().filter(|(_, decl)| decl.container == path && decl.flags.has(Flags::MEMBER));
            names.extend(own.map(|(_, decl)| (facts.name(decl.name), decl.flags.has(Flags::OPTIONAL))));
            for base in bases(facts, path).filter(|base| base.kind == BaseKind::Extends) {
                let behind = self.behind(file, base.term, 0);
                if behind.is_outside || behind.is_open {
                    return None;
                }
                open.extend(behind.types.into_iter().filter(|ty| seen.insert(*ty)));
            }
        }
        Some(names)
    }
}

/// Whether a key in another literal can mean one of these properties, because something wants a value of the type that
/// their literal has: a parameter has it by default, a variable gets a second value, code names the type by what holds the
/// literal (`typeof options`, `ReturnType<typeof make>`), or calls what a function made of it (`setState`).
pub(super) fn are_wanted(generation: &Generation, properties: &HashSet<Declared>) -> bool {
    properties.iter().any(|property| {
        let Some(facts) = generation.facts(property.file) else { return false };
        let around = || facts.scopes_from(facts.decls[property.decl].scope).map(|(_, scope)| scope);
        let functions: Vec<_> = around().filter_map(|scope| scope.decl).collect();
        let literals: Vec<_> = around().map(|scope| of_values(scope.container)).collect();
        let value_of =
            |decl: DeclId| if let Typing::Value(value) = facts.decls[decl].typing { Some(value) } else { None };
        let is_wanted = |decl: DeclId| {
            let is_made =
                |value| matches!(facts.terms[value], Term::Call { .. } | Term::Element { .. } | Term::Item { .. });
            let is_made = value_of(decl).is_some_and(is_made);
            let is_given = |usage| usage == Usage::Write || is_made && matches!(usage, Usage::Call(_));
            let is_in_one_file = |one: &Site, other: &Site| one.file == other.file;
            places(generation, Declared { decl, ..*property }).chunk_by(is_in_one_file).any(|sites| {
                let Some(facts) = generation.facts(sites[0].file) else { return false };
                count(Work::PartsCompared, facts.terms.len());
                let is_site = |of: TermId| sites.iter().any(|site| facts.terms[of] == Term::Name(site.at));
                sites.iter().any(|site| is_given(facts.uses[site.at].usage))
                    || facts.terms.iter().any(|(_, term)| matches!(term, Term::TypeOf(of) if is_site(*of)))
            })
        };
        let is_holder = |decl: &DeclId| {
            functions.contains(decl) || value_of(*decl).is_some_and(|value| holds(facts, value, &literals))
        };
        count(Work::PartsCompared, facts.decls.len());
        let mut holders = facts.decls.ids().filter(is_holder);
        holders.any(|decl| facts.decls[decl].flags.has(Flags::PARAMETER) || is_wanted(decl))
    })
}

/// Whether a value can have the type of one of these literals, or hold one.
fn holds(facts: &FileFacts, value: TermId, literals: &[TypePath]) -> bool {
    let is_one = |value: &TermId| holds(facts, *value, literals);
    match facts.terms[value] {
        Term::Inline(own) => literals.contains(&of_values(own)),
        Term::Await(of) | Term::Cast(of) | Term::Element { of, .. } | Term::Item { of, .. } => is_one(&of),
        Term::Sequence(of) | Term::TypeOf(of) => is_one(&of),
        Term::Call { args: list, .. } | Term::Construct(_, list) | Term::OneOf(list) => {
            facts.list(list).iter().any(is_one)
        }
        _ => false,
    }
}

/// How a member can stand for one of another type that has the same name.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Form {
    /// In an interface or an object type, whose place a value of any type can take that has the member.
    Shape,
    /// In a class. A value of another type can take its place, unless the class has members that only its own code sees.
    Class { is_open: bool },
    /// In an object that is written without a type around it.
    Object,
    /// Behind the name of a class, an enum or a namespace.
    Named,
}

pub(super) fn form(facts: &FileFacts, decl: &Decl) -> Option<Form> {
    let scope = &facts.scopes[decl.scope];
    let owner = scope.decl.map(|owner| &facts.decls[owner]);
    if scope.kind == ScopeKind::Namespace {
        return decl.meaning.overlaps(Meaning::VALUE).then_some(Form::Named);
    }
    if !decl.flags.has(Flags::MEMBER) {
        return None;
    }
    let is_static = of_name(decl.container) == decl.container;
    Some(match owner.map(|owner| owner.kind) {
        Some(DeclKind::Interface | DeclKind::Type) => Form::Shape,
        None if decl.flags.has(Flags::STRUCTURAL) || decl.flags.has(Flags::SIGNATURE) => Form::Shape,
        None => Form::Object,
        Some(DeclKind::Class) if !is_static => {
            Form::Class { is_open: owner.is_some_and(|owner| !facts.has_decl_role(owner, DeclRole::NominalOwner)) }
        }
        _ => Form::Named,
    })
}

/// One of the members that get a new name.
struct Member<'g> {
    file: FileId,
    facts: &'g FileFacts,
    decl: &'g Decl,
    form: Form,
}

impl Member<'_> {
    /// Whether a value of one type can take the place of the other one, as far as the two members say.
    fn is_tied(&self, facts: &FileFacts, other: &Decl, form: Form, kin: &Kin, file: FileId) -> bool {
        if self.facts.is_untyped && facts.is_untyped {
            // Nothing compares the types of two scripts.
            return false;
        }
        match (self.form, form) {
            (Form::Shape, _) | (_, Form::Shape) | (Form::Class { is_open: true }, Form::Object) => true,
            (Form::Class { is_open: true }, Form::Class { is_open: true }) => {
                let classes = [(self.file, self.decl.container), (file, other.container)];
                let [own, other] = classes.map(|class| kin.members(class));
                let fits = |given: &HashMap<_, _>, wanted: &HashMap<_, bool>| {
                    wanted.iter().all(|(name, is_optional)| *is_optional || given.contains_key(name))
                };
                let is_like = own.zip(other).is_none_or(|(own, other)| fits(&own, &other) || fits(&other, &own));
                is_like && classes.iter().all(|class| kin.is_used(*class))
            }
            _ => false,
        }
    }
}

/// A member in `files` of a type whose values can take the place of those of the targets, or the other way around.
pub(crate) fn alike(generation: &Generation, targets: &HashSet<Declared>, files: &[FileId], _: usize) -> Vec<Doubt> {
    let own = targets.iter().filter_map(|target| {
        let (facts, decl) = (generation.facts(target.file)?, target.get(generation)?);
        let is_apart = decl.flags.has(Flags::GUARDED) || facts.text(decl.name).starts_with('#');
        Some(Member { file: target.file, facts, decl, form: form(facts, decl).filter(|_| !is_apart)? })
    });
    let own: Vec<_> = own.collect();
    let Some(first) = own.first() else { return Vec::new() };
    let (name, family) = (first.facts.name(first.decl.name), first.facts.language.family());
    let kin = Kin::new(generation, family);
    let mut meeting = None;
    for &file in files {
        let Some(facts) = generation.facts(file) else { continue };
        let uses = facts.uses.as_slice();
        for (id, each) in facts.uses.iter().filter(|(_, each)| facts.name(each.name) == name) {
            let Place::Declaration(decl) = each.place else { continue };
            let other = &facts.decls[decl];
            if targets.contains(&Declared { file, decl }) || other.flags.has(Flags::GUARDED) {
                continue;
            }
            let Some(form) = form(facts, other) else { continue };
            // A key in a literal with a known type is a use of what that type declares.
            let mut roles = uses[..id.index()].iter().rev().take_while(|role| role.span == each.span);
            let is_key = roles.any(|role| matches!(role.place, Place::Key(_)));
            if is_key || !own.iter().any(|own| own.is_tied(facts, other, form, &kin, file)) {
                continue;
            }
            let own = own.iter().map(|own| own.file);
            if meeting.get_or_insert_with(|| Meeting::new(generation, family, own)).takes_place(file) {
                return vec![Doubt { kind: DoubtKind::Alike, file, at: Some(id) }];
            }
        }
    }
    Vec::new()
}

/// Whether some code can get at values of types from two files. Without it none of them takes the place of another.
struct Meeting<'g> {
    generation: &'g Generation,
    /// The files whose code can get at values from the first ones, or nothing if any code can.
    seeing: Option<HashSet<FileId>>,
    /// Files from which no way leads there.
    apart: HashSet<FileId>,
}

impl<'g> Meeting<'g> {
    fn new(generation: &'g Generation, family: Family, files: impl Iterator<Item = FileId>) -> Self {
        // An import that leads nowhere can lead to both.
        let is_known = generation.mentions().of([About::Misses(family)]).is_empty();
        let seeing = files_that_see(generation, files).filter(|_| is_known);
        Self { generation, seeing, apart: HashSet::new() }
    }

    fn takes_place(&mut self, file: FileId) -> bool {
        let Some(seeing) = &self.seeing else { return true };
        if self.generation.facts(file).is_none_or(|facts| !facts.is_module) {
            return true;
        }
        let mut open = vec![file];
        while let Some(file) = open.pop() {
            if seeing.contains(&file) {
                return true;
            }
            if self.apart.insert(file) {
                open.extend(importers(self.generation, file));
            }
        }
        false
    }
}

/// The files whose code can have a value of the types of some modules, or nothing if every file can.
///
/// Such a value starts at something that code names: an import in any form, also `import()`, a block that adds to a module,
/// or a name that needs neither. So whoever imports from an importer counts, whatever makes the value there: a call, a
/// callback, inference, `Type["key"]`. If one of them gives something away without an import, every file counts. A file or a
/// form that nobody can read, and an import that leads nowhere, can lead to each module; only a global in them is not seen.
pub(super) fn files_that_see(
    generation: &Generation,
    modules: impl Iterator<Item = FileId>,
) -> Option<HashSet<FileId>> {
    let mut open: Vec<_> = modules.collect();
    let facts = open.iter().map(|file| generation.facts(*file).filter(|facts| facts.is_module));
    let family = facts.collect::<Option<Vec<_>>>()?.first()?.language.family();
    let mentions = generation.mentions();
    let is_code = |file: &&FileId| !DATA.iter().any(|end| generation.file(**file).path.ends_with(end));
    open.extend(generation.unlisted().iter().filter(is_code));
    open.extend(mentions.of([About::Misses(family), About::Opaque(family)]));
    let mut seeing: HashSet<_> = open.iter().copied().collect();
    while let Some(file) = open.pop() {
        open.extend(importers(generation, file).into_iter().filter(|file| seeing.insert(*file)));
    }
    let (unclear, shared) = (mentions.of([About::Unclear(family)]), mentions.of([About::Shares(family)]));
    let is_known = !unclear.iter().chain(&shared).any(|file| seeing.contains(file));
    let blocks = mentions.of(seeing.iter().map(|file| About::Runs(*file)));
    seeing.extend(unclear.into_iter().chain(blocks));
    is_known.then_some(seeing)
}

/// The files that take something from a module or pass it on.
fn importers(generation: &Generation, module: FileId) -> Vec<FileId> {
    generation.mentions().of([About::Takes(module), About::PassesOn(module)])
}
