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
