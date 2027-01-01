//! A call spells an ordered sequence of labels. A default or variadic slot
//! may be skipped; only the first trailing closure may omit a written label.
use super::*;
use crate::engine::facts::{Marks, Tag};
use crate::engine::resolve::calls::tagged;

type Slot = Tag<Name, u64>;

/// `Self(...)` has a receiver term but no name that denotes a declaration.
#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub(super) enum Callee {
    Name(UseId),
    Value(UseId),
    Result(UseId),
    Receiver(TermId),
}

/// Return the parameter for the requested label only if the entire call fits.
#[derive(Clone, Copy)]
enum Wanted {
    Label(Name),
    Argument(usize),
}

fn matches(args: &[Slot], params: &[Slot], wanted: Option<Wanted>) -> Option<Option<(usize, Slot)>> {
    let optional = |p: &Slot| p.marks.has(Marks::OPTIONAL | Marks::MANY);
    let (mut i, mut rest, mut found) = (0, false, None);
    for (index, arg) in args.iter().enumerate() {
        let behind = arg.marks.has(Marks::BEHIND);
        loop {
            let parameter = params.get(i)?;
            let label = if rest { None } else { parameter.label };
            if (label == arg.label || behind && arg.label.is_none()) && (!behind || parameter.marks.has(Marks::BEHIND)) {
                if wanted.is_some_and(|wanted| match wanted {
                    Wanted::Label(name) => arg.label == Some(name),
                    Wanted::Argument(at) => at == index,
                }) {
                    if found.is_some() { return None; }
                    found = Some((i, *parameter));
                }
                rest = parameter.marks.has(Marks::MANY);
                if !rest { i += 1; }
                break;
            }
            if !optional(parameter) { return None; }
            i += 1;
            rest = false;
        }
    }
    params[i..].iter().all(optional).then_some(found)
}

impl<'g> Resolver<'g> {
    pub(super) fn swift_call(&self, id: Callee) -> Option<TermId> {
        let calls = self.memory.swift.calls.get_or_init(|| {
            self.facts.terms.iter().filter_map(|(term, each)| {
                if let Term::WithTarget { value, target } = *each {
                    if let Term::Call { callee, .. } = self.facts.terms[value] {
                        return Some((Callee::Result(name_in(self.facts, callee)?), target));
                    }
                    if matches!(self.facts.terms[target], Term::Function(_)) {
                        return Some((Callee::Value(name_in(self.facts, value)?), target));
                    }
                }
                let Term::Call { callee, .. } = *each else { return None };
                let key = match self.facts.terms[callee] {
                    Term::TypeOf(_) => Callee::Receiver(callee),
                    _ => Callee::Name(name_in(self.facts, callee)?),
                };
                Some((key, term))
            }).collect()
        });
        calls.get(&id).copied()
    }

    fn swift_fit(&self, call: TermId, item: Item<'g>, wanted: Option<Wanted>) -> Option<Option<(usize, Slot)>> {
        let Term::Call { args, .. } = self.facts.terms[call] else { return None };
        let signature = item.place.signature(item.signature?);
        if !signature.takes(args.range().len().try_into().ok()?) { return None; }
        let args = tagged(self.own(call), args);
        let params = tagged(item.place, signature.params);
        matches(&args, &params, wanted)
    }

    pub(super) fn swift_matching(&self, call: TermId, all: &mut Vec<Found>) {
        all.retain(|f| {
            if f.kind != DeclKind::Function { return true; }
            self.item_of(f.symbol).is_some_and(|item| self.swift_fit(call, item, None).is_some())
        });
        if all.iter().any(|f| f.kind == DeclKind::Function) { all.retain(|f| f.kind == DeclKind::Function); }
    }

    /// Member lookup unwraps optionals and erases type arguments. Neither
    /// operation is valid when comparing two overloads or an override.
    fn swift_identity(&self, at: Written<'g>) -> Option<Ty<'g>> {
        let identity = |part| self.bounded(None, || self.swift_identity(part));
        match at.term() {
            Term::Optional(inner) => {
                let optional = Ty::Outside(Origin::Named(Name::new("Optional")));
                return Some(Ty::Applied(Rc::new(optional), Rc::new([identity(at.at(inner))?])));
            }
            Term::Applied { base, args } => {
                let args = at.list(args).map(identity).collect::<Option<_>>()?;
                return Some(Ty::Applied(Rc::new(identity(at.at(base))?), args));
            }
            Term::Sequence(inner) => return Some(Ty::Sequence(Rc::new(identity(at.at(inner))?))),
            Term::Map(key, value) => {
                let map = Ty::Outside(Origin::Named(Name::new("Dictionary")));
                let args = [identity(at.at(key))?, identity(at.at(value))?];
                return Some(Ty::Applied(Rc::new(map), Rc::new(args)));
            }
            Term::Name(id) => {
                let word = at.name(id);
                let found = self.meaning(at, id);
                if word.usage == Usage::Type && word.of.is_none() && found.is_missing() {
                    return Some(Ty::Outside(Origin::Named(word.name)));
                }
                let item = self.item_behind(found)?;
                if marks::generic(item.flags) { return None; }
                if word.usage != Usage::Type || item.flags.has(Flags::ALIAS) {
                    let Typing::Written(term) = item.typing else { return None };
                    return identity(item.written(term));
                }
            }
            _ => {}
        }
        match self.eval_value(at) {
            ty @ (Ty::Named { .. } | Ty::Outside(Origin::Named(_))) => Some(ty),
            _ => None,
        }
    }

    /// A nonoptional result is a better hint for a nonoptional return
    /// position. It cannot prove which conditional extension applies.
    pub(super) fn swift_result_hint(&self, id: UseId, all: &[Found]) -> Option<Found> {
        let target = self.swift_call(Callee::Result(id))?;
        let optional = matches!(self.facts.terms[target], Term::Optional(_));
        let mut matches = all.iter().filter(|f| {
            let Some(item) = self.item_of(f.symbol) else { return false };
            let Some(sig) = item.signature else { return false };
            item.place.list(item.place.signature(sig).results).next()
                .is_some_and(|result| matches!(result.term(), Term::Optional(_)) == optional)
        });
        let first = *matches.next()?;
        matches.next().is_none().then_some(first)
    }

    /// A requirement's `Self` stands for the receiver, not for the
    /// protocol where the requirement happened to be written.
    fn swift_signature_type(&self, at: Written<'g>, receiver: &Ty<'g>) -> Option<Ty<'g>> {
        match at.term() {
            Term::This { .. } => Some(receiver.clone()),
            Term::TypeOf(inner) if matches!(at.at(inner).term(), Term::Either(_, _)) => Some(receiver.clone()),
            _ => self.swift_identity(at),
        }
    }

    pub(super) fn swift_same_signature(&self, left: Found, right: Found, receiver: &Ty<'g>) -> bool {
        if left.kind != right.kind || left.flags.has(Flags::STATIC) != right.flags.has(Flags::STATIC) { return false; }
        if left.kind != DeclKind::Function { return true; }
        let (Some(a), Some(b)) = (self.item_of(left.symbol), self.item_of(right.symbol)) else { return false };
        let (Some(x), Some(y)) = (a.signature, b.signature) else { return false };
        let (x, y) = (a.place.signature(x), b.place.signature(y));
        if x.params.range().len() != y.params.range().len() || x.results.range().len() != y.results.range().len() { return false; }
        let labels = |tag: Slot| (tag.label, tag.marks.has(Marks::MANY));
        let first = tagged(a.place, x.params).into_iter().map(labels);
        if !first.eq(tagged(b.place, y.params).into_iter().map(labels)) { return false; }
        let types = |at: Written<'g>, sig: &crate::engine::facts::Signature| at.list(sig.params).chain(at.list(sig.results));
        types(a.place, x).zip(types(b.place, y)).all(|(one, two)| {
            let left = self.swift_signature_type(one, receiver);
            let right = self.swift_signature_type(two, receiver);
            left.zip(right).is_some_and(|(l, r)| l.is_same(&r))
        })
    }

    /// Labels have already matched. Prefer one exact written signature,
    /// never one guess about conversions, generic arguments or constraints.
    pub(super) fn swift_exact(&self, id: UseId, all: &[Found]) -> Option<Symbol> {
        let context = self.swift_call(Callee::Name(id)).or_else(|| self.swift_call(Callee::Value(id)))?;
        let at = self.own(context);
        let (args, result) = match at.term() {
            Term::Call { args, .. } => (args, None),
            Term::Function(signature) => {
                let ty = at.signature(signature);
                (ty.params, Some(ty.results))
            }
            _ => return None,
        };
        let inputs = at.list(args).map(|arg| self.swift_identity(arg)).collect::<Option<Vec<_>>>()?;
        let mut best = None;
        for candidate in all {
            let item = self.item_of(candidate.symbol)?;
            let signature = item.place.signature(item.signature?);
            let params = signature.params;
            if params.range().len() != args.range().len() || signature.max_args.is_none() { return None; }
            let mut exact = true;
            for (actual, param) in inputs.iter().zip(item.place.list(params)) {
                exact &= actual.is_same(&self.swift_identity(param)?);
            }
            if let Some(expected) = result {
                if expected.range().len() != signature.results.range().len() { continue; }
                for (want, got) in at.list(expected).zip(item.place.list(signature.results)) {
                    exact &= self.swift_identity(want)?.is_same(&self.swift_identity(got)?);
                }
            }
            if exact && best.replace(candidate.symbol).is_some() { return None; }
        }
        best
    }

    fn swift_target(&self, call: TermId) -> Option<(Item<'g>, bool)> {
        let Term::Call { callee, .. } = self.facts.terms[call] else { return None };
        let id = name_in(self.facts, callee);
        let mut tentative = false;
        let target = id.and_then(|id| {
            let found = self.resolve(id);
            if let Resolution::OneOf(set) = found {
                let [Target::Declaration(symbol)] = *self.sets.borrow()[set as usize].targets else { return None };
                tentative = true;
                return self.item_of(symbol);
            }
            self.item_behind(found)
        });
        let item = match target {
            Some(item) if item.kind == DeclKind::Function => item,
            _ => {
                // The synthesized memberwise initializer has no declaration
                // for `init` itself. Its parameters live on the receiver type.
                let ty = match id.map(|id| (self.name_of(id), self.facts.uses[id].place)) {
                    Some((name, Place::Member(of))) if name == Name::new("init") => self.eval(self.own(of)),
                    _ => self.eval(self.own(callee)),
                };
                let Ty::TypeName(value) = &ty else { return None };
                let ask = Ask { file: self.file, id, name: Name::new("init"), usage: Usage::Call(None), scope: None };
                match self.swift_has(&ask, &ty) {
                    Said::Here(found) => self.item_behind(found)?,
                    Said::Perhaps(found) => {
                        tentative = true;
                        self.item_behind(found)?
                    }
                    Said::No | Said::Missed(_) => self.item_of(value.thing()?.1?)?,
                    _ => return None,
                }
            }
        };
        Some((item, tentative))
    }

    pub(super) fn swift_argument_type(&self, call: TermId, index: u32) -> Option<Ty<'g>> {
        let (item, tentative) = self.swift_target(call)?;
        if tentative && !self.reader.is_trusting { return None; }
        let (at, _) = self.swift_fit(call, item, Some(Wanted::Argument(index as usize)))??;
        let params = item.place.signature(item.signature?).params;
        Some(self.eval_value(item.place.list(params).nth(at)?))
    }

    fn swift_label(&self, call: TermId, label: Name) -> Option<Resolution> {
        let (item, tentative) = self.swift_target(call)?;
        let (_, parameter) = self.swift_fit(call, item, Some(Wanted::Label(label)))??;
        let stable = parameter.parameter?;
        let label = Resolution::Target(Symbol { file: item.symbol.file, stable });
        Some(if tentative { self.perhaps(label) } else { label })
    }

    // The lexical search supplies the first local function. All the
    // overloads in that exact block participate, not those of outer scopes.
    fn local_function(&self, id: UseId, first: DeclId) -> Resolution {
        let locals = self.memory.swift.locals.get_or_init(|| {
            let mut locals = HashedMap::<_, Vec<_>>::default();
            for (decl, d) in self.facts.decls.iter() {
                if d.kind == DeclKind::Function && d.flags.has(Flags::LOCAL) && !d.flags.has(Flags::MEMBER) {
                    locals.entry((d.scope, self.facts.name(d.name))).or_default().push(decl);
                }
            }
            locals
        });
        let d = &self.facts.decls[first];
        let group = &locals[&(d.scope, self.facts.name(d.name))];
        let call = self.swift_call(Callee::Name(id));
        let mut fits = group.iter().copied().filter(|&decl| {
            let item = Item::own(self.file, self.facts, decl);
            call.is_none_or(|call| self.swift_fit(call, item, None).is_some())
        });
        match (fits.next(), fits.next()) {
            (Some(decl), None) => self.declared(decl),
            _ => Resolution::Ambiguous(Reason::SeveralMembers),
        }
    }

    pub(crate) fn swift_picked(&self, id: UseId, found: Resolution) -> Resolution {
        let each = &self.facts.uses[id];
        if let Place::Argument(call) = each.place {
            return self.swift_label(call, self.name_of(id)).unwrap_or(Resolution::Unresolved(Reason::UnknownReceiver));
        }
        if found.is_missing() {
            if let Some((original, _)) = self.swift_projection(id) { return original; }
        }
        if self.reader.is_trusting && matches!(found, Resolution::Unresolved(_)) {
            if let Place::Member(of) = each.place {
                if let Some(item) = self.swift_static(id, of) { return item; }
            }
        }
        if let Lexical::Among(set) = each.lexical {
            let ask = Ask { file: self.file, id: Some(id), name: self.name_of(id), usage: each.usage, scope: None };
            let mut in_arm = self.facts.among[set].each.iter().filter_map(|binding| {
                let Binder::Decl(decl) = *binding else { return None };
                let item = Item::own(self.file, self.facts, decl);
                (marks::in_arm(item.flags) && self.swift_certain(&ask, item)).then_some(decl)
            });
            return match (in_arm.next(), in_arm.next()) {
                (Some(decl), None) => self.declared(decl),
                _ => Resolution::Ambiguous(Reason::BuildVariants),
            };
        }
        if let Resolution::Local(decl) = found {
            let d = &self.facts.decls[decl];
            if each.place == Place::Bare && d.kind == DeclKind::Function && d.flags.has(Flags::LOCAL)
                && !d.flags.has(Flags::MEMBER) && !marks::in_arm(d.flags) {
                return self.local_function(id, decl);
            }
            if !matches!(each.place, Place::Declaration(_)) && marks::in_arm(self.facts.decls[decl].flags) {
                let item = Item::own(self.file, self.facts, decl);
                let ask = Ask { file: self.file, id: Some(id), name: item.name, usage: each.usage, scope: None };
                if !self.swift_certain(&ask, item) && !self.reader.is_trusting {
                    return Resolution::Unresolved(Reason::BuildVariants);
                }
            }
        }
        found
    }
}
