//! The successful value of a written standard holder. Project types, including
//! a project type named Option, have project identities and cannot enter here.
use super::*;
use crate::engine::facts::{List, Part};

fn applied<'g>(name: Name, values: &[Ty<'g>]) -> Ty<'g> {
    Ty::Applied(Rc::new(Ty::Outside(Origin::Named(name))), values.into())
}

fn payload<'a, 'g>(ty: &'a Ty<'g>, index: usize) -> Option<&'a Ty<'g>> {
    let Ty::Applied(kind, args) = ty else { return None };
    let Ty::Outside(Origin::Named(name)) = **kind else { return None };
    let available = name == Name::new("Result") || index == 0 && name == Name::new("Option");
    args.get(index).filter(|_| available)
}

impl<'g> Resolver<'g> {
    pub(super) fn rust_prelude(&self, name: Name) -> bool {
        ["Option", "Result", "Box", "Vec"].iter().any(|text| name == Name::new(text))
    }

    pub(super) fn rust_standard(&self, file: FileId, from: &str, name: Name) -> bool {
        from == "std::sync" && name == Name::new("Arc")
            && self.rust_outer(file, Name::new("std"), Usage::Type) == UNKNOWN
    }

    pub(crate) fn rust_outside(&self, at: Written<'g>, id: UseId, args: &[Ty<'g>]) -> Ty<'g> {
        let word = at.name(id);
        if word.of.is_some() { return Ty::Unknown; }
        let name = word.name;
        if at.is_own() && matches!(self.facts.uses[id].lexical, Lexical::Import(_)) && name != Name::new("Arc") {
            return Ty::Unknown;
        }
        let Some(value) = args.first() else { return Ty::Outside(Origin::Named(name)); };
        if name == Name::new("Vec") {
            return Ty::Sequence(Rc::new(value.clone()));
        }
        if name == Name::new("Box") || name == Name::new("Arc") {
            return Ty::Pointer(Rc::new(value.clone()));
        }
        applied(name, args)
    }

    pub(crate) fn rust_part(&self, _: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        match part {
            Part::Nth(index) => payload(ty, index as usize).cloned().unwrap_or(Ty::Unknown),
            _ => self.element(ty.clone(), part),
        }
    }

    pub(crate) fn rust_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let Term::Name(id) = at.at(callee).term() else { return None };
        let name = at.name(id);
        let receiver = self.eval_value(at.at(name.of?));
        let is = |text| name.name == Name::new(text);
        if let Some(value) = payload(&receiver, 0) {
            if is("unwrap") || is("expect") { return Some(value.clone()); }
            if is("as_ref") || is("as_mut") { return Some(receiver); }
        }
        if let Ty::Sequence(value) = &receiver {
            if is("iter") || is("copied") || is("skip") { return Some(receiver); }
            if is("first") || is("last") || is("next") {
                return Some(applied(Name::new("Option"), std::slice::from_ref(value.as_ref())));
            }
        }
        if let Ty::Outside(Origin::Named(owner)) = receiver {
            if is("new") && (owner == Name::new("Box") || owner == Name::new("Arc")) {
                let value = self.eval_value(at.list(args).next()?);
                return Some(Ty::Pointer(Rc::new(value)));
            }
        }
        None
    }
}
