//! A contextual member needs a written owner. Transfers that depend on a
//! library operation or a closure convention run only in the trusting pass.
use super::*;
use crate::engine::facts::Part;

fn named(name: Name, spellings: &[&str]) -> bool {
    spellings.iter().any(|word| Name::new(word) == name)
}

impl<'g> Resolver<'g> {
    pub(crate) fn swift_element(&self, at: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let value = ty.clone().value();
        match part {
            Part::Nth(i) => {
                if let Term::WithTarget { target, .. } = at.term() {
                    if let Term::BuiltIn(operator) = at.at(target).term() {
                        let overloads = self.reader.extensions(self.unit, at.spelling(operator));
                        return if overloads.found.is_empty() && !overloads.is_open { value } else { Ty::Unknown };
                    }
                }
                if at.is_own() {
                    let callee = match at.term() {
                        Term::Name(id) => Some(calls::Callee::Name(id)),
                        Term::TypeOf(_) => Some(calls::Callee::Receiver(at.id().2)),
                        _ => None,
                    };
                    if let Some(call) = callee.and_then(|id| self.swift_call(id)) {
                        return self.swift_argument_type(call, i).unwrap_or(Ty::Unknown);
                    }
                }
                if let Ty::Applied(_, slots) = &value {
                    return slots.get(i as usize).cloned().unwrap_or(Ty::Unknown);
                }
                if let Ty::Function(place, signature, _) = value {
                    let params = place.signature(signature).params;
                    return place.list(params).nth(i as usize).map_or(Ty::Unknown, |ty| self.eval_value(ty));
                }
                if self.reader.is_trusting && i == 0 {
                    if let Term::Element { of, part: Part::Nth(0) } = at.hinted() {
                        let methods = &["map", "forEach", "compactMap", "flatMap", "filter", "contains", "first", "last", "firstIndex"];
                        if let Some(input) = self.swift_transfer(at.at(of), methods) { return input; }
                    }
                }
                Ty::Unknown
            }
            Part::Rest => {
                let Term::Name(id) = at.term() else { return Ty::Unknown };
                let selections = &["first", "last"];
                if named(at.name(id).name, selections) {
                    if self.reader.is_trusting && matches!(ty, Ty::Unknown) {
                        return self.swift_transfer(at, selections).unwrap_or(Ty::Unknown);
                    }
                    return ty.clone();
                }
                if !self.reader.is_trusting || !at.is_own() { return Ty::Unknown; }
                let Some((origin, wrapper)) = self.swift_projection(id) else { return Ty::Unknown };
                if self.resolve(id) != origin { return Ty::Unknown; }
                if self.facts.text(self.facts.uses[id].name).starts_with('_') { return wrapper; }
                let member = self.member(&wrapper, Name::new("projectedValue"), Usage::Read, at.file());
                self.type_of(member)
            }
            Part::Value | Part::Each => {
                if matches!(at.term(), Term::TypeOf(_)) {
                    return self.swift_literal_element(value.value(), part);
                }
                if matches!(ty, Ty::TypeName(_)) {
                    return match (value, part) {
                        (Ty::Sequence(item), Part::Each) | (Ty::Map(_, item), Part::Value) => item.as_ref().clone(),
                        _ => Ty::Unknown,
                    };
                }
                self.swift_value(value, part, at.file())
            }
            _ => Ty::Unknown,
        }
    }

    fn swift_adopts(&self, ty: &Ty<'g>, interfaces: &[&str]) -> bool {
        let Some((key, _)) = ty.thing() else { return false };
        let Some(parts) = self.swift_parts(ty) else { return false };
        let mut bases = std::iter::once(key).chain(parts.each.iter().map(|(part, _)| *part)).flat_map(|key| self.bases(key));
        bases.any(|base| {
            if base.kind != BaseKind::Extends { return false; }
            let Term::Name(id) = base.written.term() else { return false };
            named(base.written.name(id).name, interfaces) && !self.meaning(base.written, id).is_found()
        })
    }

    fn swift_literal_element(&self, ty: Ty<'g>, part: Part) -> Ty<'g> {
        match (&ty, part) {
            (Ty::Sequence(element), Part::Each) | (Ty::Map(_, element), Part::Value) => return element.as_ref().clone(),
            (_, Part::Each) => {}
            _ => return Ty::Unknown,
        }
        if self.swift_adopts(&ty, &["OptionSet"]) { return ty; }
        if !self.swift_adopts(&ty, &["ExpressibleByArrayLiteral"]) { return Ty::Unknown; }
        let Some((key, _)) = ty.thing() else { return Ty::Unknown };
        let Some(parts) = self.swift_parts(&ty) else { return Ty::Unknown };
        let owners = std::iter::once(key).chain(parts.each.iter().map(|(part, _)| *part));
        let inits = owners.flat_map(|owner| self.reader.members(owner, Meaning::VALUE, Name::new("init")).found);
        let mut elements = inits.filter_map(|init| {
            let item = self.item_of(init.symbol)?;
            let params = item.place.signature(item.signature?).params;
            if params.range().len() != 1 { return None; }
            let (_, tag) = item.place.tags(params).into_iter().next()?;
            if tag.label != Some(Name::new("arrayLiteral")) { return None; }
            Some((item.place.list(params).next()?, item.flags))
        });
        if let (Some((one, flags)), None) = (elements.next(), elements.next()) {
            if !marks::constrained(flags) && !marks::in_arm(flags) { return self.eval_value(one); }
        }
        Ty::Unknown
    }

    fn swift_value(&self, ty: Ty<'g>, part: Part, from: FileId) -> Ty<'g> {
        if let Ty::Sequence(element) = &ty { return element.as_ref().clone(); }
        if let Ty::Map(_, value) = &ty {
            return if part == Part::Value { value.as_ref().clone() } else { Ty::Unknown };
        }
        if ty.thing().is_none() { return Ty::Unknown; }
        if part == Part::Value {
            let sub = self.member(&ty, Name::new("subscript"), Usage::Read, from);
            if let Some(item) = self.item_behind(sub) {
                if let Some(sig) = item.signature { return self.results(item.place, sig); }
            }
        }
        let sequences = &["Collection", "BidirectionalCollection", "RandomAccessCollection", "Sequence"];
        if !self.reader.is_trusting || !self.swift_adopts(&ty, sequences) {
            return Ty::Unknown;
        }
        let element = self.member(&ty, Name::new("Element"), Usage::Type, from);
        if element.is_found() { return self.type_of(element).value(); }
        let sub = self.member(&ty, Name::new("subscript"), Usage::Read, from);
        if let Some(item) = self.item_behind(sub) {
            if let Some(sig) = item.signature { return self.results(item.place, sig); }
        }
        Ty::Unknown
    }

    fn swift_transfer(&self, at: Written<'g>, methods: &[&str]) -> Option<Ty<'g>> {
        let Term::Name(id) = at.term() else { return None };
        let name = at.name(id);
        let of = name.of?;
        if !named(name.name, methods) || self.meaning(at, id).is_found() { return None; }
        let receiver = self.eval_value(at.at(of));
        let input = self.swift_value(receiver, Part::Each, at.file());
        (!matches!(input, Ty::Unknown)).then_some(input)
    }

    pub(crate) fn swift_collection_call(&self, callee: Written<'g>) -> Option<Ty<'g>> {
        if !self.reader.is_trusting { return None; }
        let Term::Name(id) = callee.term() else { return None };
        let name = callee.name(id);
        if named(name.name, &["filter", "dropLast"]) {
            self.swift_transfer(callee, &["filter", "dropLast"])?;
            return Some(self.eval_value(callee.at(name.of?)));
        }
        self.swift_transfer(callee, &["first", "last", "removeLast"])
    }

    pub(super) fn swift_projection(&self, id: UseId) -> Option<(Resolution, Ty<'g>)> {
        let each = &self.facts.uses[id];
        let word = self.facts.text(each.name);
        let name = Name::new(word.strip_prefix(['_', '$'])?);
        let origin = match each.place {
            Place::Bare if matches!(each.lexical, Lexical::Free) => {
                // The synthesized names belong to the property on the
                // enclosing instance, not to a local with the same stem.
                let (_, owner) = self.facts.scopes_from(each.scope).find(|(_, scope)| scope.kind == ScopeKind::Type)?;
                let Some(Opening::MembersOf(this)) = owner.opening else { return None };
                self.member(&self.eval_value(self.own(this)), name, Usage::Read, self.file)
            }
            Place::Member(of) => self.behind_dot(id, of, name),
            _ => return None,
        };
        let item = self.item_behind(origin)?;
        let Typing::Written(ty) = item.typing else { return None };
        let Term::WithTarget { target, .. } = item.written(ty).term() else { return None };
        let wrapper = self.eval_value(item.written(target));
        let owner = self.item_of(wrapper.thing()?.1?)?;
        marks::wrapper(owner.flags).then_some((origin, wrapper))
    }
}
