//! Types of terms, for any file: the resolved file reads its own terms, and the written types of other files reach it
//! through the tables.

use std::rc::Rc;

use super::ty::{Origin, Ty};
use super::*;
use crate::engine::facts::{of_name, path_of, Bound, DeclKind, List, Part, SignatureId, Term, TypePath, Typing};
use crate::engine::tables::{FoundBase, Item, ThingKey};

/// How many classes that give an attribute a value are looked at for one of its name. With more of them, it is in doubt.
pub(crate) const MAX_GIVERS: usize = 256;

impl<'g> Resolver<'g> {
    pub(super) fn eval(&self, at: Written<'g>) -> Ty<'g> {
        let key = at.id();
        if let Some(known) = self.terms.borrow().get(&key) {
            return known.clone().unwrap_or(Ty::Unknown);
        }
        self.terms.borrow_mut().insert(key, None);
        let ty = self.bounded(Ty::Unknown, || self.compute(at));
        self.terms.borrow_mut().insert(key, Some(ty.clone()));
        ty
    }

    /// The type a value has when `at` is its written type.
    pub(super) fn eval_value(&self, at: Written<'g>) -> Ty<'g> {
        self.eval(at).value()
    }

    fn compute(&self, at: Written<'g>) -> Ty<'g> {
        let part = |term| self.eval_value(at.at(term));
        let term = if self.reader.is_trusting { at.hinted() } else { at.term() };
        match term {
            Term::Unknown => Ty::Unknown,
            Term::Literal(_) => Ty::Plain,
            Term::Name(id) => self.name_type(at, id),
            Term::This { class, instance } => self.this(at, class, instance),
            Term::Dispatch(owner, _) => match self.eval(at.at(owner)) {
                Ty::TypeName(ty) if matches!(*ty, Ty::Named { kind: DeclKind::Interface, .. }) => Ty::Dispatch(at),
                other => other,
            },
            Term::After { call, value } => {
                let rebinds = |found| self.item_behind(found).is_some_and(|item| item.flags.has(Flags::REBINDS));
                let changes = match self.meaning(at, call) {
                    Resolution::Several(set) | Resolution::OneOf(set) => {
                        self.sets.borrow()[set as usize].targets.iter().any(|&target| rebinds(target.into()))
                    }
                    found => rebinds(found),
                };
                if changes { Ty::Unknown } else { self.eval(at.at(value)) }
            }
            Term::Receiver { method, value } => {
                if self.receiver_is_borrowed(at, method) {
                    Ty::Unknown
                } else {
                    self.eval(at.at(value))
                }
            }
            Term::Call { callee, args } => self.call(at, callee, args),
            Term::Cast(ty) => part(ty),
            // With type arguments, `new List<Box>(boxes)` is exactly what is written.
            Term::Construct(of, _) if self.rules.applies_types => self.constructed(part(of)),
            Term::Construct(of, _) | Term::InstanceSuper(of) => match self.constructed(part(of)) {
                // A likely definition can rely on the written arguments of a known platform type.
                Ty::Applied(base, args) if self.reader.is_trusting && matches!(*base, Ty::Outside(Origin::Named(_))) => {
                    Ty::Applied(base, args)
                }
                // What a class from outside makes can have what it is given: `new Vue({ methods })`.
                Ty::Outside(_) | Ty::Applied(..) if matches!(at.term(), Term::Construct(_, args) if self.is_given(at, args)) => {
                    Ty::Unknown
                }
                Ty::Outside(Origin::Handed) => Ty::Outside(Origin::Unread),
                ty => ty,
            },
            Term::Element { of, part: which } => match self.rules.element {
                Some(rule) => rule(self, at.at(of), &self.eval(at.at(of)), which),
                None => self.element(self.eval(at.at(of)), which),
            },
            Term::Item { of, index, count } => {
                let comma_ok = count <= 2 && !matches!(at.at(of).term(), Term::Call { .. });
                self.item(part(of), index, count, comma_ok)
            }
            Term::Address(of) => Ty::Pointer(Rc::new(part(of))),
            Term::Dereference(of) => match self.eval(at.at(of)) {
                Ty::TypeName(ty) => Ty::Pointer(ty).type_name(),
                Ty::Channel(ty) => ty.as_ref().clone(),
                value => value.dereferenced(),
            },
            // A fallback for a tested name must not replace its own type or cross a shadowing declaration.
            Term::Either(left, right) if let (Term::Name(id), Term::Name(tested)) = (at.term(), at.at(left).term()) => {
                let own = self.name_type(at, id);
                let same = || at.declared(id).zip(at.declared(tested)).is_some_and(|(a, b)| std::ptr::eq(a, b));
                if matches!(own, Ty::Unknown) && same() { part(right) } else { own }
            }
            Term::Either(left, right) => match part(left) {
                Ty::Unknown | Ty::Plain => part(right),
                Ty::Outside(Origin::Unread) if self.reader.is_trusting => part(right),
                known => known,
            },
            Term::Await(of) => self.awaited(self.eval(at.at(of))),
            Term::Function(signature) => Ty::Function(at, signature, None),
            Term::Inline(path) => self.type_key(at.file(), path).map_or(Ty::Unknown, |key| Ty::Inline(key, None)),
            Term::Pointer(of) => Ty::Pointer(Rc::new(part(of))),
            Term::Sequence(of) => Ty::Sequence(Rc::new(part(of))),
            Term::Channel(of) => Ty::Channel(Rc::new(part(of))),
            Term::Map(key, value) => Ty::Map(Rc::new(part(key)), Rc::new(part(value))),
            Term::Union(list) => self.union(at, list).as_written(),
            Term::OneOf(list) => self.any_of(at.list(list).map(|value| self.eval(value))),
            Term::Applied { base, args } => self.applied(at, base, args),
            Term::ConstraintOf { base, index } => self.constraint_of(part(base), index),
            Term::TypeOf(value) => self.eval(at.at(value)).as_written(),
            Term::WithTarget { value, .. } => self.eval(at.at(value)),
            Term::Loaded(import) => self.loaded(at, import),
            Term::Exports => Ty::Module(Module::File(at.file())),
            Term::BuiltIn(name) => Ty::Outside(Origin::Named(at.spelling(name))).type_name(),
            Term::Space(path) => {
                self.type_key(at.file(), path).map_or(Ty::Unknown, |key| Ty::Inline(key, None).type_name())
            }
        }
    }

    pub(super) fn type_key(&self, file: FileId, path: TypePath) -> Option<ThingKey> {
        Some(ThingKey::new(self.unit_of(file)?, file, path))
    }

    pub(super) fn class_key(&self, file: FileId, path: TypePath) -> Option<ThingKey> {
        let key = self.type_key(file, path)?;
        if self.rules.sharing != Sharing::Program || self.rules.build_marker.is_none() { return Some(key); }
        let symbol = Symbol { file, stable: FileFacts::first_stable(crate::engine::facts::of_values(path)) };
        let Some(item) = self.item_of(symbol).filter(|item| is_type(item.kind)) else { return Some(key) };
        let holder = self.type_key(file, item.container)?;
        let separate = !item.flags.has(Flags::PART | Flags::VARIANT)
            && self.reader.member_rivals(holder, Meaning::TYPE, item.name);
        Some(if separate { self.reader.own_holder(key, file) } else { key })
    }

    pub(super) fn nested_key(&self, owner: Item<'g>, path: TypePath) -> Option<ThingKey> {
        let key = self.type_key(owner.symbol.file, path)?;
        let parent = self.class_key(owner.symbol.file, owner.path)?;
        Some(if self.reader.holder(parent).1.is_some() { self.reader.own_holder(key, owner.symbol.file) } else { key })
    }

    /// The type that a file declares under a path, for its members.
    pub(super) fn type_at(&self, file: FileId, path: TypePath) -> Option<Ty<'g>> {
        let symbol = Symbol { file, stable: FileFacts::first_stable(path) };
        Some(Ty::Inline(self.class_key(file, path)?, Some(symbol)))
    }

    pub(super) fn unit_of(&self, file: FileId) -> Option<UnitId> {
        if file == self.file {
            return Some(self.unit);
        }
        self.reader.unit(file)
    }

    fn name_type(&self, at: Written<'g>, id: UseId) -> Ty<'g> {
        let name = at.name(id);
        // What is known about an outside package or value also holds for its members; a resolution cannot carry it.
        let receiver = name.of.map(|of| self.eval_value(at.at(of)));
        // The project can have a function for the values of an outside type.
        let is_added = || at.is_own() && matches!(self.meaning(at, id), Resolution::Target(_) | Resolution::OneOf(_));
        let is_told = |ty: &Ty| matches!(ty, Ty::Outside(Origin::Named(_)));
        if let Some(outside @ Ty::Outside(_)) = receiver.clone().filter(|ty| !is_told(ty) && !is_added()) {
            let is_given = self.facts.is_untyped && self.reader.is_given(name.name);
            return match outside {
                _ if is_given => Ty::Unknown,
                Ty::Outside(Origin::Unread) => (self.rules.outside)(self, at, id, Some(&outside), &[]),
                outside => outside,
            };
        }
        if let (Bound::Parameter(index), false) = (name.bound, at.is_own()) {
            let symbol = Symbol { file: at.file(), stable: index as u64 };
            return Ty::Parameter { symbol, index, constraint: Rc::new(Ty::Unknown) }.type_name();
        }
        match at.is_own().then(|| self.facts.uses[id].lexical) {
            // This declaration only narrows the type of the one that the name means.
            Some(Lexical::Local(decl)) if self.facts.decls[decl].narrows.is_some() => {
                return self.type_of_item(Item::own(self.file, self.facts, decl));
            }
            Some(Lexical::Among(among)) if self.rules.ordered.is_none() => {
                let (each, is_open) = self.each_of(id, among, name.name, name.usage);
                let types = each.into_iter().map(|found| self.type_of(found));
                return self.per_build(types.chain(is_open.then_some(Ty::Unknown)).collect());
            }
            _ => {}
        }
        let resolution = self.meaning(at, id);
        if resolution == Resolution::External {
            return (self.rules.outside)(self, at, id, receiver.as_ref(), &[]);
        }
        if let Some(gained) = receiver.as_ref().and_then(|receiver| self.gained(receiver, name.name, resolution)) {
            return gained;
        }
        match (receiver, self.item_behind(resolution)) {
            (Some(receiver), Some(item)) => {
                let known = || self.member_type(&item, std::iter::once(receiver.clone()));
                match item.typing {
                    Typing::Unknown => known(),
                    Typing::Written(term) | Typing::Value(term) => {
                        self.as_receiver(item.written(term), &receiver).unwrap_or_else(known)
                    }
                }
            }
            // A type can have the member from one that it gives arguments: `class Users : Store<User>`.
            (None, Some(item)) if item.flags.has(Flags::MEMBER) => self.member_type(&item, self.types_around(at, id)),
            _ => self.type_of(resolution),
        }
    }

    /// The type of an attribute of which only its values say something: what the class of the receiver and those above and
    /// below it give it, if they agree. What nobody can rule out, such as a class that extends two others, is a doubt.
    /// `None` alone only says that somebody else gives it a value, so nothing is known if none of them does.
    fn gained(&self, receiver: &Ty<'g>, name: Name, found: Resolution) -> Option<Ty<'g>> {
        let (targets, others) = self.parted([found].into_iter());
        let mut items: Vec<_> = targets.into_iter().filter_map(|target| self.item_behind(target.into())).collect();
        items.iter().find(|item| item.flags.has(Flags::MEMBER) && item.flags.has(Flags::LOOSE))?;
        if let Some(written) = items.iter().find(|item| matches!(item.typing, Typing::Written(_))) {
            // Code can put another value in the place of a function that only gives the first one.
            let is_replaced = written.kind == DeclKind::Function && self.reader.is_given(name);
            return Some(if is_replaced { Ty::Unknown } else { self.type_of_item(*written) });
        }
        let (class, _) = receiver.clone().value().thing()?;
        let known = (self.rules.settles)(self, class, name, &items);
        if !others.is_empty() || known == Some(false) {
            return Some(Ty::Unknown);
        }
        let givers: Vec<_> = self.reader.givers(name).take(MAX_GIVERS).collect();
        let mut agreed_with = |wanted: Option<bool>| {
            let met = givers.iter().filter(|(other, _)| (self.rules.reaches)(self, class, *other) == wanted);
            items.extend(met.filter_map(|(_, symbol)| self.item_of(*symbol)));
            let says = |item: &&Item| item.kind != DeclKind::Variable || item.typing != Typing::Unknown;
            self.common(items.iter().filter(says).map(|item| self.type_of_item(*item)))
        };
        let Some(ty) = agreed_with(Some(true)) else { return Some(Ty::Unknown) };
        let is_open = known.is_none() || givers.len() == MAX_GIVERS || agreed_with(None).is_none();
        Some(if is_open { self.per_build([ty, Ty::Unknown].into()) } else { ty })
    }

    /// The types whose members stand open around a name, from the inside out.
    pub(super) fn types_around(&self, at: Written<'g>, id: UseId) -> impl Iterator<Item = Ty<'g>> + use<'_, 'g> {
        at.openings(id).filter_map(move |(_, opening)| match opening {
            Opening::MembersOf(term) => Some(self.eval_value(at.at(term))),
            _ => None,
        })
    }

    /// The type of a member for whoever has it through one of these.
    fn member_type(&self, item: &Item<'g>, mut receivers: impl Iterator<Item = Ty<'g>>) -> Ty<'g> {
        let ty = self.type_of_item(*item);
        if !self.rules.applies_types || !ty.is_generic() {
            return ty;
        }
        receivers.find_map(|receiver| self.arguments(&receiver, item)).map_or(ty.clone(), |own| ty.with_each(&[own]))
    }

    /// The type arguments for the types that a member of a receiver is written with, and the number of the parameter that
    /// takes the first one. They can also stand in what the type of the receiver extends. What it only promotes belongs to
    /// another declaration.
    pub(super) fn arguments(&self, receiver: &Ty<'g>, member: &Item<'g>) -> Option<(usize, Rc<[Ty<'g>]>)> {
        self.arguments_above(receiver, member, &mut Vec::new())
    }

    /// `seen` holds the types that somebody has asked already, because several ways can lead to one.
    fn arguments_above(
        &self,
        receiver: &Ty<'g>,
        member: &Item<'g>,
        seen: &mut Vec<ThingKey>,
    ) -> Option<(usize, Rc<[Ty<'g>]>)> {
        let receiver = receiver.clone().dereferenced();
        let (of, args) = if let Ty::Applied(of, args) = &receiver { (&**of, Some(args)) } else { (&receiver, None) };
        let (key, symbol) = of.thing()?;
        if let (Ty::Named { .. }, Some(symbol), Some(args)) = (of, symbol, args) {
            let item = self.item_of(symbol)?;
            let is_own = member.path == of_name(path_of(item.path, member.name));
            if is_own && self.unit_of(member.symbol.file) == self.unit_of(symbol.file) {
                return Some((item.first_type_parameter(), args.clone()));
            }
        }
        // Nothing above gives arguments to a member that stands in no generic type.
        if member.first_type_parameter() == 0 || seen.contains(&key) {
            return None;
        }
        seen.push(key);
        let is_above = |base: &FoundBase| matches!(base.kind, BaseKind::Extends | BaseKind::Implements);
        let mut above = self.bases(key).into_iter().filter(is_above);
        above.find_map(|base| {
            let ty = self.eval_value(base.written);
            let ty = args.map_or(ty.clone(), |args| ty.with(args));
            self.bounded(None, || self.arguments_above(&ty, member, seen))
        })
    }

    pub(super) fn item_behind(&self, resolution: Resolution) -> Option<Item<'g>> {
        match resolution {
            Resolution::Local(decl) => Some(Item::own(self.file, self.facts, decl)),
            Resolution::Target(symbol) => self.item_of(symbol),
            _ => None,
        }
    }

    /// `this` in the type of a member is the type of its receiver, which can be nearer than the class that declares the
    /// member. Nothing if the type does not mention it.
    pub(super) fn as_receiver(&self, written: Written<'g>, receiver: &Ty<'g>) -> Option<Ty<'g>> {
        let is_this = |part: Written<'g>| matches!(part.term(), Term::This { instance: true, .. });
        match written.term() {
            Term::This { instance: true, .. } => Some(receiver.clone()),
            Term::Cast(of) => self.as_receiver(written.at(of), receiver),
            Term::Union(list) if written.list(list).any(is_this) => {
                let part = |part| self.as_receiver(part, receiver).unwrap_or_else(|| self.eval_value(part));
                Some(self.one_of(written.list(list).map(part)))
            }
            Term::Sequence(of) if is_this(written.at(of)) => Some(Ty::Sequence(Rc::new(receiver.clone()))),
            // `Result<Self, Error>`, `Option<Box<Self>>`
            Term::Applied { base, args } if self.rules.applies_types => {
                let parts = written.list(args).map(|part| (part, self.as_receiver(part, receiver)));
                let parts: Vec<_> = parts.collect();
                if parts.iter().all(|(_, part)| part.is_none()) {
                    return None;
                }
                let parts = parts.into_iter().map(|(at, part)| part.unwrap_or_else(|| self.eval_value(at)));
                Some(self.with_types(written, base, parts.collect()))
            }
            // The arguments of a type of the project decide nothing here, but `Promise<this>` passes its own on.
            Term::Applied { args, .. } if written.list(args).any(is_this) => match self.eval_value(written) {
                known @ Ty::Named { .. } => Some(known),
                _ => Some(Ty::Unknown),
            },
            _ => None,
        }
    }

    /// What a name inside a term means, in whichever file it stands.
    pub(super) fn meaning(&self, at: Written<'g>, id: UseId) -> Resolution {
        if at.is_own() {
            return self.resolve(id);
        }
        let name = at.name(id);
        let mut is_hidden = false;
        if matches!(name.bound, Bound::Here(_) | Bound::Import(_) | Bound::Outer) {
            let (found, hides) = self.opened(at, id);
            if let Some(found) = found {
                return if hides { self.unless_hidden(found) } else { found };
            }
            is_hidden = hides;
        }
        let found = match (name.of, name.bound) {
            (Some(of), _) => self.member(&self.eval(at.at(of)), name.name, name.usage, at.file()),
            (None, Bound::Here(stable)) => Resolution::Target(Symbol { file: at.file(), stable }),
            (None, Bound::Outer) => (self.rules.outer)(self, at.file(), name.name, name.usage),
            (None, Bound::Import(import)) => (self.rules.imported)(self, at, import, name.usage),
            (None, Bound::Inside | Bound::Parameter(_)) => Resolution::Unresolved(Reason::Unsupported),
        };
        if is_hidden {
            self.unless_hidden(found)
        } else {
            found
        }
    }

    pub(super) fn type_of(&self, resolution: Resolution) -> Ty<'g> {
        match resolution {
            Resolution::Local(decl) => self.type_of_item(Item::own(self.file, self.facts, decl)),
            Resolution::Target(symbol) => self.item_of(symbol).map_or(Ty::Unknown, |item| self.type_of_item(item)),
            Resolution::Several(set) => {
                let Set { targets, rest, is_one } = self.sets.borrow()[set as usize].clone();
                // Whoever has one part of a type has all of it.
                let count = if is_one { 1 } else { targets.len() };
                let each = targets[..count].iter().map(|target| Resolution::from(*target)).chain(rest);
                let types = each.map(|each| match each {
                    Resolution::External => Ty::Outside(self.origin()),
                    each => self.type_of(each),
                });
                self.per_build(types.collect())
            }
            Resolution::Module(module) => Ty::Module(module),
            Resolution::External => Ty::Outside(Origin::Closed),
            _ => Ty::Unknown,
        }
    }

    fn constraint_of(&self, owner: Ty<'g>, index: u32) -> Ty<'g> {
        match owner {
            Ty::Named { symbol, .. } => match self.reader.constraint(symbol, index).map(|at| self.eval_value(at)) {
                // An outside constraint does not prove that it declares the member being sought.
                Some(Ty::Outside(_)) | None => Ty::Unknown,
                Some(known) => known,
            },
            Ty::PerBuild(types) => {
                self.per_build(types.iter().map(|ty| self.constraint_of(ty.clone(), index)).collect())
            }
            _ => Ty::Unknown,
        }
    }

    /// The one type that all of them are, or another one in each build.
    pub(super) fn per_build(&self, types: Rc<[Ty<'g>]>) -> Ty<'g> {
        self.common(types.iter().cloned()).unwrap_or(Ty::PerBuild(types))
    }

    /// What an outside function can hand back. Where nothing is written about a value, it can hold what code put there.
    pub(super) fn origin(&self) -> Origin {
        if self.facts.is_untyped {
            Origin::Carrier
        } else {
            Origin::Open
        }
    }

    /// Where a type gets further members from. What the file itself writes is read in its own facts, which also explain
    /// the names that nobody else can see.
    pub(super) fn bases(&self, ty: ThingKey) -> Vec<FoundBase<'g>> {
        let (key, _) = self.reader.holder(ty);
        let mut own = self.own_bases.get_or_init(|| self.bases_by_type()).get(&key).into_iter().flatten();
        let known = |found: FoundBase<'g>| {
            if found.written.is_own() || found.written.file() != self.file {
                return Some(found);
            }
            own.next().map(|base| FoundBase { kind: base.kind, of: base.of, written: self.own(base.term) })
        };
        let mut found: Vec<_> = self.reader.bases(ty).filter_map(known).collect();
        // A namespace in a block has what one of the project has to which it adds, and nothing that a class extends.
        if ty == ty.of_name() {
            let of_type = self.bases(ThingKey(ty.0 & !1)).into_iter().filter(|base| base.kind == BaseKind::Adds);
            found.extend(of_type.filter(|base| self.eval_value(base.written).thing().is_some()));
        }
        found
    }

    fn bases_by_type(&self) -> HashedMap<ThingKey, Vec<&'g Base>> {
        let mut found = HashedMap::<_, Vec<_>>::default();
        for base in &self.facts.bases {
            found.entry(ThingKey::new(self.unit, self.file, base.of)).or_default().push(base);
        }
        found
    }

    pub(super) fn item_of(&self, symbol: Symbol) -> Option<Item<'g>> {
        if symbol.file == self.file {
            return Some(Item::own(self.file, self.facts, self.facts.decl_with_stable(symbol.stable)?));
        }
        self.reader.item(symbol)
    }

    pub(super) fn type_of_item(&self, item: Item<'g>) -> Ty<'g> {
        let Item { symbol, kind, flags, path, .. } = item;
        let typing = || match item.typing {
            Typing::Unknown => Ty::Unknown,
            Typing::Written(term) | Typing::Value(term) => self.eval_value(item.written(term)),
        };
        match kind {
            DeclKind::Label => Ty::Unknown,
            // An accessor has the type of a field. Any other function has only its signature.
            DeclKind::Function => match (item.typing, item.signature) {
                (Typing::Unknown, Some(id)) => Ty::Function(item.place, id, Some(path)),
                _ => typing(),
            },
            DeclKind::Variable => match item.typing {
                Typing::Value(_) if flags.has(Flags::LOOSE) && self.reader.is_given(item.name) => Ty::Unknown,
                // `const Alias = Class`
                Typing::Value(value) => self.eval(item.written(value)),
                _ => typing(),
            },
            // Its name stands for another value later.
            _ if flags.has(Flags::LOOSE) => Ty::Unknown,
            _ if flags.has(Flags::TYPE_PARAMETER) => {
                let own = (symbol.file == self.file).then(|| self.facts.decl_with_stable(symbol.stable)).flatten();
                let index = own.map_or(0, |decl| self.facts.position(decl));
                Ty::Parameter { symbol, index, constraint: Rc::new(typing()) }.type_name()
            }
            _ if flags.has(Flags::ALIAS) => typing().as_written(),
            kind => match self.class_key(symbol.file, path) {
                Some(key) => Ty::Named { symbol, key, kind }.type_name(),
                None => Ty::Unknown,
            },
        }
    }

    /// A type as code in `scope` knows it, which is what decides about type parameters.
    pub(super) fn seen_from(&self, scope: ScopeId, ty: Ty<'g>) -> Ty<'g> {
        match ty {
            Ty::Parameter { symbol, constraint, .. } => {
                let own = (symbol.file == self.file).then(|| self.facts.decl_with_stable(symbol.stable)).flatten();
                let owner = own.map(|decl| self.facts.decls[decl].scope);
                let is_inside = self.facts.scopes_from(scope).any(|(around, _)| Some(around) == owner);
                if is_inside {
                    self.seen_from(scope, constraint.as_ref().clone())
                } else {
                    Ty::Unknown
                }
            }
            Ty::TypeName(ty) => self.seen_from(scope, ty.as_ref().clone()).as_written(),
            Ty::Pointer(ty) => Ty::Pointer(Rc::new(self.seen_from(scope, ty.as_ref().clone()))),
            other => other,
        }
    }

    /// The written form behind a named type: `type Handlers []Handler` is a sequence.
    pub(super) fn structure(&self, ty: Ty<'g>) -> Ty<'g> {
        if let Ty::Applied(of, args) = &ty {
            return self.structure(of.as_ref().clone()).with(args);
        }
        let Ty::Named { symbol, .. } = ty else { return ty };
        let Some(item) = self.item_of(symbol) else { return ty };
        // `delegate int Measure(Box box);`
        if let (DeclKind::Type, Some(id)) = (item.kind, item.signature) {
            return Ty::Function(item.place, id, None);
        }
        let (Typing::Written(term) | Typing::Value(term)) = item.typing else { return ty };
        self.bounded(Ty::Unknown, || self.structure(self.eval_value(item.written(term))))
    }

    fn call(&self, at: Written<'g>, callee: TermId, args: List) -> Ty<'g> {
        if let Some(ty) = (self.rules.built_in_call)(self, at, callee, args) {
            return ty;
        }
        self.called(at, callee, args, self.structure(self.eval(at.at(callee)).dereferenced()))
    }

    /// What a call of something with this type gives back.
    fn called(&self, at: Written<'g>, callee: TermId, args: List, of: Ty<'g>) -> Ty<'g> {
        match of {
            // A conversion.
            Ty::TypeName(ty) => ty.as_ref().clone(),
            Ty::Applied(of, given) => self.called(at, callee, args, of.as_ref().clone()).with(&given),
            Ty::Function(place, id, _) => self.returned(at.at(callee), place, id),
            Ty::PerBuild(types) => {
                let each = types.iter().map(|ty| self.called(at, callee, args, self.structure(ty.clone())));
                self.per_build(each.collect())
            }
            Ty::Outside(Origin::Open) if self.is_given(at, args) => Ty::Unknown,
            outside @ Ty::Outside(Origin::Closed | Origin::Open) => outside,
            Ty::Outside(Origin::Unread | Origin::Handed) => Ty::Outside(Origin::Handed),
            _ => Ty::Unknown,
        }
    }

    /// Whether something in a list of arguments is of the project, or may be.
    fn is_given(&self, at: Written<'g>, args: List) -> bool {
        at.list(args).any(|argument| self.eval_value(argument).touches_project())
    }

    /// What `new` gives for a class, or for something with this type.
    fn constructed(&self, class: Ty<'g>) -> Ty<'g> {
        match class {
            // `new () => Type`
            Ty::Function(place, id, _) => self.results(place, id),
            // `<T extends typeof Class>(type: T)`
            Ty::Parameter { symbol, index, constraint } => {
                let constraint = Rc::new(self.constructed(constraint.as_ref().clone().value()));
                Ty::Parameter { symbol, index, constraint }
            }
            ty => ty,
        }
    }

    /// What a call of a function with this signature gives back.
    fn returned(&self, callee: Written<'g>, place: Written<'g>, id: SignatureId) -> Ty<'g> {
        let callee = if let Term::Applied { base, .. } = callee.term() { callee.at(base) } else { callee };
        let of = if let Term::Name(name) = callee.term() { callee.name(name).of } else { None };
        let mut results = place.list(place.signature(id).results);
        let given = match (of, results.next(), results.next()) {
            (Some(of), Some(only), None) => self.as_receiver(only, &self.eval_value(callee.at(of))),
            _ => None,
        };
        given.unwrap_or_else(|| self.results(place, id))
    }

    pub(super) fn results(&self, place: Written<'g>, id: SignatureId) -> Ty<'g> {
        let mut results = place.list(place.signature(id).results);
        match (results.next(), results.next()) {
            (None, _) => Ty::Plain,
            (Some(only), None) => self.eval_value(only),
            _ => Ty::Results(place, id),
        }
    }

    fn item(&self, of: Ty<'g>, index: u32, count: u32, comma_ok: bool) -> Ty<'g> {
        match of {
            Ty::Results(place, id) => {
                let results = place.signature(id).results;
                if results.range().len() != count as usize {
                    return Ty::Unknown;
                }
                let result = place.list(results).nth(index as usize);
                result.map_or(Ty::Unknown, |term| self.eval_value(term))
            }
            Ty::Unknown => Ty::Unknown,
            Ty::Outside(_) => of,
            Ty::PerBuild(types) => {
                self.per_build(types.iter().map(|ty| self.item(ty.clone(), index, count, comma_ok)).collect())
            }
            Ty::Applied(of, args) if matches!(*of, Ty::Results(..)) => {
                self.item(of.as_ref().clone(), index, count, comma_ok).with(&args)
            }
            // `value, ok := m[key]`
            _ if index == 0 && (count == 1 || comma_ok) => of,
            _ => Ty::Unknown,
        }
    }

    pub(super) fn element(&self, of: Ty<'g>, part: Part) -> Ty<'g> {
        // `F[int]` and `T[int]` are written like an index.
        if let (Ty::TypeName(ty), true) = (&of, self.rules.applies_types) {
            if !matches!(ty.as_ref(), Ty::Sequence(_) | Ty::Map(..) | Ty::Pointer(_)) {
                let inner = self.structure(ty.as_ref().clone());
                return if matches!(inner, Ty::Sequence(_) | Ty::Map(..)) { self.element(inner, part) } else { of };
            }
        }
        if let (Ty::Applied(list, args), Part::Nth(at)) = (&of, part) {
            if matches!(**list, Ty::Sequence(_)) {
                return args.get(at as usize).cloned().unwrap_or(Ty::Unknown);
            }
        }
        match (self.structure(self.structure(of.value()).dereferenced()), part) {
            (Ty::PerBuild(types), _) => self.per_build(types.iter().map(|ty| self.element(ty.clone(), part)).collect()),
            (Ty::Sequence(_), Part::Key) => Ty::Plain,
            (Ty::Sequence(element) | Ty::Channel(element), _) => element.as_ref().clone(),
            (Ty::Map(_, value), Part::Value) => value.as_ref().clone(),
            (Ty::Map(key, _), _) => key.as_ref().clone(),
            (function @ Ty::Function(..), Part::Value) => function,
            (outside @ Ty::Outside(Origin::Closed | Origin::Open), _) => outside,
            (Ty::Plain, _) => Ty::Plain,
            _ => Ty::Unknown,
        }
    }

    fn applied(&self, at: Written<'g>, base: TermId, args: List) -> Ty<'g> {
        self.with_types(at, base, at.list(args).map(|argument| self.eval_value(argument)).collect())
    }

    fn with_types(&self, at: Written<'g>, base: TermId, args: Vec<Ty<'g>>) -> Ty<'g> {
        let ty = self.eval(at.at(base));
        let outside =
            matches!(&ty, Ty::Outside(_)) || matches!(&ty, Ty::TypeName(ty) if matches!(ty.as_ref(), Ty::Outside(_)));
        // `new Set<Row>()`: the class alone says that it holds something, and the types say what.
        let is_made = !self.rules.applies_types && matches!(ty, Ty::Sequence(_) | Ty::Promised(_));
        if !outside && self.rules.applies_types {
            let args = args.into();
            return match ty {
                Ty::TypeName(of) => Ty::Applied(of, args).type_name(),
                of => Ty::Applied(Rc::new(of), args),
            };
        }
        let is_told = matches!(ty.clone().value(), Ty::Outside(Origin::Named(_)));
        if !is_made && (!outside || !is_told && !args.iter().any(Ty::touches_project)) {
            return ty;
        }
        let at = at.at(base);
        match at.term() {
            Term::Name(id) => (self.rules.outside)(self, at, id, None, &args),
            Term::BuiltIn(_) => Ty::Applied(Rc::new(ty.value()), args.into()).type_name(),
            _ => Ty::Outside(Origin::Carrier),
        }
    }

    fn union(&self, at: Written<'g>, list: List) -> Ty<'g> {
        self.one_of(at.list(list).map(|part| self.eval_value(part)))
    }

    /// The type of a name that holds each of these values at some time, if they agree on their members.
    fn any_of(&self, mut values: impl Iterator<Item = Ty<'g>>) -> Ty<'g> {
        let first = values.next().unwrap_or(Ty::Plain);
        let agreed = values.try_fold(first, |all, next| match (&all, &next) {
            (_, Ty::Plain) => Some(all),
            (Ty::Plain, _) => Some(next),
            _ if self.is_same(&all, &next) => Some(all),
            // `isKnown ? size : null` can lack a value, as soon as one of the two can.
            (Ty::Pointer(of), other) if self.is_same(of, other) => Some(all),
            (other, Ty::Pointer(of)) if self.is_same(of, other) => Some(next),
            _ if [&all, &next].iter().any(|ty| matches!(ty, Ty::Outside(Origin::Unread) | Ty::Applied(..))) => None,
            _ if all.is_of_platform() && next.is_of_platform() => Some(Ty::Outside(Origin::Carrier)),
            _ => None,
        });
        agreed.unwrap_or(Ty::Unknown)
    }

    /// A union has a member only if every part has it; one named part besides the empty ones is the ordinary case.
    pub(super) fn one_of(&self, parts: impl Iterator<Item = Ty<'g>>) -> Ty<'g> {
        let mut parts = parts.filter(|part| !matches!(part, Ty::Plain)).peekable();
        if parts.peek().is_none() {
            return Ty::Plain;
        }
        self.common(parts).unwrap_or(Ty::Unknown)
    }

    /// The one type that all of them are.
    pub(super) fn common(&self, mut types: impl Iterator<Item = Ty<'g>>) -> Option<Ty<'g>> {
        let first = types.next()?;
        types.all(|other| self.is_same(&first, &other)).then_some(first)
    }

    /// Whether both certainly have the same members, or for functions, whether their results do. A call can tell functions
    /// apart by what they say about their parameters.
    fn is_same(&self, left: &Ty<'g>, right: &Ty<'g>) -> bool {
        let (Ty::Function(left, one, _), Ty::Function(right, other, _)) = (left, right) else {
            return left.is_same(right);
        };
        let is_tagged = |place: &Written, id| !place.tags(place.signature(id).params).is_empty();
        if is_tagged(left, *one) || is_tagged(right, *other) {
            return false;
        }
        let results = |place: &Written<'g>, id| -> Vec<_> {
            place.list(place.signature(id).results).map(|result| self.eval_value(result)).collect()
        };
        let (left, right) = (results(left, *one), results(right, *other));
        left.len() == right.len() && left.iter().zip(&right).all(|(left, right)| self.is_same(left, right))
    }

    fn this(&self, at: Written<'g>, class: TypePath, instance: bool) -> Ty<'g> {
        let Some(ty) = self.type_at(at.file(), class) else { return Ty::Unknown };
        if instance {
            ty
        } else {
            ty.type_name()
        }
    }
}
