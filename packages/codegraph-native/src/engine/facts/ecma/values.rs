//! What a name holds where nothing is written about it.
//!
//! The value that a name starts with tells its type only if the compiler checks every later one against it. Nobody does
//! that for JavaScript: a name holds whatever code gives it, so it has a type only if all of its values have the same.
//! In TypeScript this goes for a variable that starts without a type and without a value.

use std::collections::BTreeMap;

use super::*;

/// Code that gives one name more values than this is not followed.
const MAX_VALUES: usize = 8;

/// These give their first argument names that nothing has to spell.
const ADD_NAMES: [&str; 3] = ["Object.assign", "Object.defineProperties", "Object.defineProperty"];

/// The values of each declaration beside the first one, by its number, so that equal text gives equal facts.
type Values = BTreeMap<usize, Vec<TermId>>;

/// The members that the file declares, by their type and name. The first of several stands for all.
type Members = HashMap<(TypePath, NameId), DeclId>;

impl Ecma<'_, '_> {
    /// Takes note that the name or the element under `target` gets a value.
    pub(super) fn give(&mut self, target: TermId, value: TermId) {
        match self.b.facts.terms[target] {
            Term::Name(id) => self.given.push((id, value)),
            Term::Element { of, .. } if self.b.facts.is_untyped => self.stirred.push((of, Vec::new())),
            _ => {}
        }
    }

    /// Takes note of a call that can give names to its first argument.
    pub(super) fn note_added(&mut self, callee: Option<Node>, args: &[TermId]) {
        let is_one = |callee: Node| ADD_NAMES.contains(&self.b.text(callee));
        if let (true, Some((target, sources))) = (self.b.facts.is_untyped, args.split_first()) {
            if callee.is_some_and(is_one) {
                self.stirred.push((*target, sources.to_vec()));
            }
        }
    }

    /// What a name holds that gets the value. Nothing written says what code puts into an array later.
    pub(super) fn held(&mut self, value: TermId) -> TermId {
        match self.b.facts.terms[value] {
            Term::Sequence(_) if self.b.facts.is_untyped => self.b.term(Term::Sequence(Builder::unknown())),
            _ => value,
        }
    }

    /// Settles what the names of the file hold, once all values are known that the file gives them.
    pub(super) fn settle_values(&mut self) {
        let is_bare = |(id, _): &(UseId, TermId)| self.b.facts.uses[*id].place == Place::Bare;
        let (bare, reached): (Vec<_>, Vec<_>) = std::mem::take(&mut self.given).into_iter().partition(is_bare);
        let mut values = Values::new();
        for (id, value) in bare {
            let Use { name, scope, .. } = self.b.facts.uses[id];
            match self.b.meant(scope, name).0 {
                Some(decl) => values.entry(decl.index()).or_default().push(value),
                None => self.give_everywhere(name, value),
            }
        }
        if self.b.facts.is_untyped {
            let members = self.loosen(&mut values);
            self.give_members(reached, &members, &mut values);
        }
        for (decl, others) in values {
            self.hold(Id::new(decl), others);
        }
    }

    /// Lets go of the types of everything that other code can reach, and joins what is declared twice. Returns the
    /// members.
    fn loosen(&mut self, values: &mut Values) -> Members {
        let mut members = Members::new();
        for index in 0..self.b.facts.decls.len() {
            let id = Id::new(index);
            let Decl { name, kind, flags, scope, container, typing, .. } = self.b.facts.decls[id];
            let is_member = flags.has(Flags::MEMBER);
            let is_variable = kind == DeclKind::Variable;
            let first = match (is_member, is_variable) {
                (true, _) => *members.entry((container, name)).or_insert(id),
                (false, true) => self.b.meant(scope, name).0.unwrap_or(id),
                _ => id,
            };
            if first != id {
                let own = if let Typing::Value(own) = typing { own } else { Builder::unknown() };
                values.entry(first.index()).or_default().push(own);
            }
            let is_script_name = !self.b.facts.is_module && scope == Builder::module_scope();
            if is_variable && (is_member || is_script_name) {
                self.b.facts.decls[id].flags |= Flags::LOOSE;
            }
        }
        let owned: HashMap<_, _> = members.iter().filter(|((of, _), _)| *of == EXPORTS_PATH).collect();
        for (_, export) in
            self.b.facts.exports.iter().filter(|(_, export)| !matches!(export.target, ExportTarget::Own(_)))
        {
            // `exports.name = other` beside `exports.name = value`
            if let Some(decl) = export.name.and_then(|name| owned.get(&(EXPORTS_PATH, name))) {
                values.entry(decl.index()).or_default().push(Builder::unknown());
            }
        }
        members
    }

    /// Finds the members behind `object.name = value`, or tells every file about it.
    fn give_members(&mut self, reached: Vec<(UseId, TermId)>, members: &Members, values: &mut Values) {
        let derived: HashSet<_> = self.b.facts.bases.iter().map(|base| of_values(base.of)).collect();
        for (id, value) in reached {
            let Use { name, place, .. } = self.b.facts.uses[id];
            let Place::Member(of) = place else { continue };
            let holder = self.holder(of, values, 0);
            match holder.and_then(|path| members.get(&(path, name))) {
                Some(decl) => values.entry(decl.index()).or_default().push(value),
                // The object is known, and nobody declares the name for it.
                None if holder.is_some_and(|path| !derived.contains(&of_values(path))) => {}
                None => self.give_everywhere(name, value),
            }
        }
        let stirred = std::mem::take(&mut self.stirred);
        if stirred.is_empty() {
            return;
        }
        let mut by_type = HashMap::<_, Vec<_>>::new();
        for ((path, _), decl) in members {
            by_type.entry(*path).or_default().push(*decl);
        }
        for (target, sources) in stirred {
            if let Some(path) = self.holder(target, values, 0) {
                for decl in by_type.get(&path).into_iter().flatten() {
                    values.entry(decl.index()).or_default().push(Builder::unknown());
                }
                continue;
            }
            for source in sources {
                let Term::Inline(path) = self.b.facts.terms[source] else { continue };
                let mut names: Vec<_> = by_type.get(&path).into_iter().flatten().copied().collect();
                names.sort_unstable_by_key(|decl| decl.index());
                for decl in names {
                    self.give_everywhere(self.b.facts.decls[decl].name, Builder::unknown());
                }
            }
        }
    }

    /// The type in this file whose members a value certainly has, as the container of these members.
    fn holder(&self, value: TermId, values: &Values, depth: u32) -> Option<TypePath> {
        let decl = |id: UseId| {
            let Use { name, scope, place, .. } = self.b.facts.uses[id];
            let decl = self.b.meant(scope, name).0.filter(|_| place == Place::Bare)?;
            (!values.contains_key(&decl.index())).then(|| &self.b.facts.decls[decl])
        };
        match self.b.facts.terms[value] {
            Term::This { class, instance } => Some(if instance { class } else { of_name(class) }),
            Term::Inline(path) => Some(path),
            Term::Exports => Some(EXPORTS_PATH),
            Term::Construct(class) => match self.b.facts.terms[class] {
                Term::Name(id) => decl(id).filter(|decl| decl.kind == DeclKind::Class).map(|decl| decl.path),
                _ => None,
            },
            Term::Name(id) => match decl(id)? {
                Decl { kind: DeclKind::Class, path, .. } => Some(of_name(*path)),
                Decl { typing: Typing::Value(value), .. } if depth < 8 => self.holder(*value, values, depth + 1),
                _ => None,
            },
            _ => None,
        }
    }

    /// Lets every file know a value of a name that no declaration here stands behind.
    fn give_everywhere(&mut self, name: NameId, value: TermId) {
        // A number or `null` has no members that could be missed.
        let says_nothing = matches!(self.b.facts.terms[value], Term::Literal(_));
        if self.b.facts.is_untyped && !says_nothing {
            self.b.facts.given.push((name, value));
        }
    }

    /// Says what a declaration holds besides the value that it starts with.
    fn hold(&mut self, id: DeclId, others: Vec<TermId>) {
        let is_untyped = self.b.facts.is_untyped;
        let Decl { kind, typing, .. } = self.b.facts.decls[id];
        let own = match typing {
            Typing::Unknown => None,
            Typing::Value(own) if is_untyped => Some(own),
            _ => return,
        };
        if kind == DeclKind::Class && is_untyped {
            self.b.facts.decls[id].flags |= Flags::LOOSE;
        }
        if kind != DeclKind::Variable {
            return;
        }
        let is_literal = |value: &TermId| matches!(self.b.facts.terms[*value], Term::Literal(_));
        let (literals, mut all): (Vec<_>, Vec<_>) = own.into_iter().chain(others).partition(is_literal);
        if all.is_empty() {
            all.extend(literals.first());
        }
        if all.iter().any(|value| matches!(self.b.facts.terms[*value], Term::Function(_))) {
            self.b.facts.decls[id].flags |= Flags::CALLABLE;
        }
        let is_unknown = |value: &TermId| self.b.facts.terms[*value] == Term::Unknown;
        self.b.facts.decls[id].typing = if all.len() > MAX_VALUES || all.iter().any(is_unknown) {
            Typing::Unknown
        } else {
            let all = self.b.list(&all);
            Typing::Value(self.b.term(Term::OneOf(all)))
        };
    }
}
