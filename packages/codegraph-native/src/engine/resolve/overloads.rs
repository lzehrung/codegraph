//! Match a call to a declaration and substitute the types supplied or implied at the call.

use super::calls::{fit, tagged};
use super::collections::Collections;
use super::inheritance::{Hits, Inheritance};
use super::*;
use crate::engine::facts::{Marks, Part, SignatureId, Tag};
use crate::engine::tables::Item;

/// Whether an argument can take a parameter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Fit {
    No,
    Unknown,
    Yes,
    /// It has exactly the type that the parameter asks for.
    Same,
}

/// A call as its arguments show it.
pub(super) struct Call<'g> {
    pub args: Vec<(Tag<Name, u64>, Written<'g>)>,
    /// The number of written type arguments, if it has any.
    pub types: Option<usize>,
    pub callee: TermId,
}

/// A method that the number of arguments, their labels and the type arguments of a call allow.
pub(super) struct Choice<'g> {
    pub level: usize,
    pub found: Found,
    pub item: Item<'g>,
    pub params: Vec<(Tag<Name, u64>, Written<'g>)>,
    /// The number of the parameter that takes each argument.
    pub taken: Vec<Option<usize>>,
    pub fit: Fit,
    /// Whether the code around the call can see it.
    pub access: Fit,
}

pub(super) trait Overloads<'g>: Inheritance<'g> + Collections<'g> {
    fn call(&self, id: UseId) -> Option<Call<'g>>;
    fn before(&self, id: UseId, item: &Item<'g>) -> Vec<Ty<'g>>;
    fn takes_function(&self, literal: SignatureId, wanted: &Ty<'g>) -> Fit;
    /// The same for a function that code passes by its name.
    fn takes_group(&self, _: &Ty<'g>) -> Fit {
        Fit::Unknown
    }
    fn function_type<'t>(&self, ty: &'t Ty<'g>) -> Option<(&'t Ty<'g>, &'t [Ty<'g>])>;
    fn prefer(&self, call: &Call<'g>, left: &mut Vec<&Choice<'g>>);
    /// Whether only static methods run here, or only others. Nothing if nobody can tell, or if the language does not ask.
    fn wants_static(&self, _: &Call<'g>) -> Option<bool> {
        None
    }

    /// The type of an argument of a call.
    fn argument(&self, id: UseId, place: usize) -> Option<Ty<'g>> {
        let call = self.call(id)?;
        call.args.get(place).map(|(_, arg)| self.eval_value(*arg))
    }

    /// The types that code writes behind the name of the method that it calls.
    fn given_types(&self, id: UseId) -> Vec<Ty<'g>> {
        let callee = self.call(id).map(|call| self.own(call.callee));
        let list = callee.and_then(|callee| {
            if let Term::Applied { args, .. } = callee.term() {
                Some(callee.list(args))
            } else {
                None
            }
        });
        list.into_iter().flatten().map(|ty| self.eval_value(ty)).collect()
    }

    fn choice(&self, call: &Call<'g>, level: usize, found: Found, is_added: bool) -> Option<Choice<'g>> {
        let item = self.item_of(found.symbol)?;
        let list = item.place.signature(item.signature?).params;
        if call.types.is_some_and(|count| count != item.type_parameters()) {
            return None;
        }
        let all = tagged(item.place, list).into_iter().zip(item.place.list(list));
        let params: Vec<_> = all.skip(usize::from(is_added)).collect();
        let tags = |all: &[(Tag<Name, u64>, Written<'g>)]| all.iter().map(|(tag, _)| *tag).collect::<Vec<_>>();
        let taken = fit(&tags(&call.args), &tags(&params))?;
        Some(Choice { level, found, item, params, taken, fit: Fit::Same, access: Fit::Yes })
    }

    /// The one of several methods that a call certainly runs, or all that it can run. Nothing if none fits. The last one that
    /// is left only runs for certain if nothing else has the name.
    fn choose(
        &self,
        mut choices: Vec<Choice<'g>>,
        call: &Call<'g>,
        given: impl Fn(&Item<'g>) -> Vec<(usize, Rc<[Ty<'g>]>)>,
        hits: &Hits,
        is_alone: bool,
    ) -> Option<Resolution> {
        let is_sure = !hits.is_open && !hits.is_lost;
        if choices.len() > 1 || !is_sure || !is_alone {
            for choice in &mut choices {
                let given = given(&choice.item);
                choice.fit = choice.fit.min(self.fit(call, choice, &given)).min(self.is_allowed(&choice.item, &given));
            }
            choices.retain(|choice| choice.fit != Fit::No);
        }
        // What does not take the arguments is no choice, also if it is the only one of the right kind.
        let is_static = |choice: &Choice| choice.found.flags.has(Flags::STATIC);
        if choices.iter().any(is_static) && !choices.iter().all(is_static) {
            let wanted = self.wants_static(call);
            choices.retain(|choice| wanted.is_none_or(|wanted| is_static(choice) == wanted));
        }
        let is_near = |choice: &&Choice| {
            !choices.iter().any(|other| hits.above.get(other.level).is_some_and(|above| above.contains(&choice.level)))
        };
        let nearest: Vec<_> = choices.iter().filter(is_near).collect();
        // A method that replaces one of the package can lose against another one there.
        let is_enough = |choice: &&&Choice| {
            let least = if !is_sure && choice.found.flags.has(Flags::OVERRIDABLE) { Fit::Same } else { Fit::Yes };
            choice.fit >= least
        };
        let is_here =
            nearest.iter().any(|choice| is_enough(&choice)) || is_sure && is_alone && nearest.len() == choices.len();
        let mut left: Vec<_> = if is_here { nearest } else { choices.iter().collect() };
        if is_here {
            self.prefer(call, &mut left);
        }
        let (first, others) = left.split_first()?;
        if left.iter().any(|choice| choice.access == Fit::Unknown) {
            return Some(self.at_most(choices.iter().map(|choice| choice.found.symbol), Reason::MayBeHidden));
        }
        let is_part = |other: &&Choice| {
            let both = first.found.flags.has(Flags::PART) && other.found.flags.has(Flags::PART);
            both && first.level == other.level && self.is_override(&first.found, &other.found) == Some(true)
        };
        if is_here && others.iter().all(is_part) {
            let parts: Vec<_> = left.iter().map(|choice| choice.found).collect();
            return self.thing(&parts, Reason::SeveralMembers);
        }
        let reason = if is_sure { Reason::SeveralMembers } else { Reason::MayBeHidden };
        Some(self.at_most(left.iter().map(|choice| choice.found.symbol), reason))
    }

    /// Whether the constraints of a method allow what stands for its type parameters.
    fn is_allowed(&self, item: &Item<'g>, given: &[(usize, Rc<[Ty<'g>]>)]) -> Fit {
        let first = item.first_type_parameter();
        let own = given.iter().filter(|(at, _)| *at == first).flat_map(|(_, types)| types.iter().zip(0..));
        let fits = own.take(item.type_parameters()).flat_map(|(ty, at)| {
            let all = self.reader.constraint(item.symbol, at).and_then(|all| self.eval_value(all).thing());
            let each = all.into_iter().flat_map(|(all, _)| self.bases(all));
            each.map(|one| self.takes(ty, &self.eval_value(one.written).with_each(given), true))
        });
        fits.filter(|fit| *fit < Fit::Yes).min().unwrap_or(Fit::Same)
    }

    /// How the arguments of a call fit the parameters that they take.
    fn fit(&self, call: &Call<'g>, choice: &Choice<'g>, given: &[(usize, Rc<[Ty<'g>]>)]) -> Fit {
        let args = call.args.iter().zip(&choice.taken).map(|((tag, arg), at)| {
            let Some((param, ty)) = at.map(|at| &choice.params[at]) else { return Fit::Unknown };
            let is_place = tag.marks.has(Marks::PLACE);
            let wanted = || self.eval_value(*ty).with_each(given);
            let is_group = || {
                let item =
                    if let Term::Name(id) = arg.term() { self.item_behind(self.meaning(*arg, id)) } else { None };
                item.is_some_and(|item| item.kind == DeclKind::Function)
            };
            let literal = if let Term::Function(id) = arg.term() { Some(id) } else { None };
            if literal.is_some() || is_group() {
                let wanted = wanted();
                let one = match &wanted {
                    Ty::Sequence(each) if param.marks.has(Marks::MANY) => each.as_ref(),
                    wanted => wanted,
                };
                return literal.map_or_else(|| self.takes_group(one), |literal| self.takes_function(literal, one));
            }
            if self.asks_callee(arg.id().2, call.callee) {
                // `out var size` has the type of the parameter.
                return if is_place { Fit::Yes } else { Fit::Unknown };
            }
            let (value, wanted) = (self.eval_value(*arg), wanted());
            let fit = self.takes(&value, &wanted, false);
            match &wanted {
                Ty::Sequence(each) if param.marks.has(Marks::MANY) && fit != Fit::Same => {
                    fit.max(self.takes(&value, each, false).min(Fit::Yes))
                }
                // What takes a variable takes no other type.
                _ if is_place && fit != Fit::Same => fit.min(Fit::Unknown),
                _ => fit,
            }
        });
        args.min().unwrap_or(Fit::Same)
    }

    /// Whether the type of an argument follows from the method that the call runs, as for `new()` and a function literal.
    fn asks_callee(&self, arg: TermId, callee: TermId) -> bool {
        match self.facts.terms[arg] {
            Term::Element { of, part: Part::Nth(_) } if of == callee => true,
            Term::Cast(of) | Term::Construct(of, _) | Term::Element { of, .. } | Term::Pointer(of) => {
                self.asks_callee(of, callee)
            }
            Term::OneOf(list) => self.facts.list(list).iter().any(|each| self.asks_callee(*each, callee)),
            Term::Function(_) => true,
            _ => false,
        }
    }

    /// What stands for the type parameters of a method and of the type around it, where code calls it by a name. `before` is
    /// the value that a function of the project takes from before the dot. What a function literal gives back only counts for
    /// what the call gives back, because the literal itself can ask what it is given.
    fn given(
        &self,
        id: UseId,
        item: &Item<'g>,
        call: &Call<'g>,
        before: &[Ty<'g>],
        with_results: bool,
    ) -> Vec<(usize, Rc<[Ty<'g>]>)> {
        let (each, at) = (&self.facts.uses[id], self.own(call.callee));
        let owner = match each.place {
            Place::Member(of) => self.arguments(&self.eval_value(self.own(of)), item),
            _ => self.types_around(at, id).find_map(|ty| self.arguments(&ty, item)),
        };
        let mut given: Vec<_> = owner.into_iter().collect();
        let (count, first) = (item.type_parameters(), item.first_type_parameter());
        if count == 0 {
            return given;
        }
        let own = if let Term::Applied { args, .. } = at.term() {
            at.list(args).map(|ty| self.eval_value(ty)).collect()
        } else {
            let mut found = vec![None; count];
            let params = self.params_of(item);
            for ((_, wanted), value) in params.iter().zip(before) {
                self.infer(&self.eval_value(*wanted), value, first, &mut found);
            }
            let params = params.get(before.len()..).unwrap_or_default();
            let taken = call.args.iter().enumerate();
            let taken =
                taken.filter_map(|(at, (tag, arg))| Some((arg, self.eval_value(param_for(params, at, tag)?.1))));
            for (arg, wanted) in taken.clone().filter(|(arg, _)| !self.asks_callee(arg.id().2, call.callee)) {
                self.infer(&wanted, &self.eval_value(*arg), first, &mut found);
            }
            for (arg, wanted) in taken.filter(|_| with_results) {
                if let Term::Function(literal) = arg.term() {
                    self.infer_result(&wanted, &self.results(*arg, literal), first, &mut found);
                }
            }
            found.into_iter().map(|ty| ty.unwrap_or(Ty::Unknown)).collect()
        };
        given.push((first, own));
        given
    }

    fn params_of(&self, item: &Item<'g>) -> Vec<(Tag<Name, u64>, Written<'g>)> {
        let list = item.signature.map(|id| item.place.signature(id).params);
        list.map_or(Vec::new(), |list| tagged(item.place, list).into_iter().zip(item.place.list(list)).collect())
    }

    /// The same for a parameter that gets a function which gives this back.
    fn infer_result(&self, wanted: &Ty<'g>, result: &Ty<'g>, first: usize, found: &mut [Option<Ty<'g>>]) {
        let Some((output, inputs)) = self.function_type(wanted) else { return };
        let mut fresh = vec![None; found.len()];
        self.infer(output, result, first, &mut fresh);
        for (at, (known, new)) in found.iter_mut().zip(fresh).enumerate() {
            let Some(new) = new else { continue };
            // What the function takes is settled before anybody looks at what it gives.
            let is_settled = known.is_some() && inputs.iter().any(|ty| mentions(ty, first + at));
            let is_same = known.as_ref().is_none_or(|known| self.takes(known, &new, true) == Fit::Same);
            if !is_settled {
                *known = Some(if is_same { new } else { Ty::Unknown });
            }
        }
    }

    /// Takes note of what the type parameters from a number on stand for if a parameter gets this value.
    fn infer(&self, wanted: &Ty<'g>, value: &Ty<'g>, first: usize, found: &mut [Option<Ty<'g>>]) {
        match (wanted, value) {
            (Ty::Parameter { index, .. }, value) => {
                let Some(place) = index.checked_sub(first).and_then(|at| found.get_mut(at)) else { return };
                // The type that several values have in common is not looked for.
                let is_other = place.as_ref().is_some_and(|known| self.takes(known, value, true) != Fit::Same);
                *place = Some(if is_other { Ty::Unknown } else { value.clone() });
            }
            (Ty::Pointer(wanted), Ty::Pointer(value)) | (Ty::Sequence(wanted), Ty::Sequence(value)) => {
                self.infer(wanted, value, first, found);
            }
            (Ty::Pointer(wanted), value) => self.infer(wanted, value, first, found),
            (Ty::Applied(of, wanted), Ty::Applied(other, given)) if of.is_same(other) => {
                wanted.iter().zip(given.iter()).for_each(|(wanted, value)| self.infer(wanted, value, first, found));
            }
            (Ty::Applied(_, args), value) if args.len() == 1 && self.is_list(wanted) => {
                self.infer(&args[0], &self.each(value), first, found);
            }
            // `IRule<T>` asks for what the type above gives it: `class Rules : IRule<Box>`.
            (Ty::Applied(of, _), value) if of.thing().is_some() => {
                let above = self.further_above(value);
                let same = above.iter().filter(|base| matches!(base, Ty::Applied(other, _) if of.is_same(other)));
                same.for_each(|base| self.infer(wanted, base, first, found));
            }
            _ => {}
        }
    }

    /// What a call gives back that a method of the project runs.
    fn result(&self, id: UseId, item: &Item<'g>) -> Ty<'g> {
        let Some((call, signature)) = self.call(id).zip(item.signature) else { return Ty::Unknown };
        let ty = self.results(item.place, signature);
        if ty.is_generic() {
            ty.with_each(&self.given(id, item, &call, &self.before(id, item), true))
        } else {
            ty
        }
    }

    /// What a method asks for as the argument at a place.
    fn asked(&self, id: UseId, item: &Item<'g>, at: usize) -> Ty<'g> {
        let Some(call) = self.call(id) else { return Ty::Unknown };
        let before = self.before(id, item);
        let params = self.params_of(item);
        let params = params.get(before.len()..).unwrap_or_default();
        let own = call.args.get(at).and_then(|(tag, _)| param_for(params, at, tag));
        let Some((tag, ty)) = own else { return Ty::Unknown };
        let ty = self.eval_value(*ty).with_each(&self.given(id, item, &call, &before, false));
        match ty {
            Ty::Sequence(each) if tag.marks.has(Marks::MANY) => each.as_ref().clone(),
            ty => ty,
        }
    }

    /// Whether something else in a call than the argument at a place comes from the project, so that a package can hand it
    /// to that one.
    fn has_told_others(&self, id: UseId, place: usize) -> bool {
        let Some(call) = self.call(id) else { return true };
        let callee = self.own(call.callee);
        let types = if let Term::Applied { args, .. } = callee.term() { Some(callee.list(args)) } else { None };
        let is_told = |arg: Written<'g>| match arg.term() {
            Term::Function(_) => true,
            _ => !self.asks_callee(arg.id().2, call.callee) && self.eval_value(arg).touches_project(),
        };
        let others = call.args.iter().enumerate().filter(|(at, _)| *at != place).map(|(_, (_, arg))| *arg);
        types.into_iter().flatten().chain(others).any(is_told)
    }
}

/// The parameter that takes the argument at a place, or the one that its label names.
pub(super) fn param_for<'p, 'g>(
    params: &'p [(Tag<Name, u64>, Written<'g>)],
    at: usize,
    arg: &Tag<Name, u64>,
) -> Option<&'p (Tag<Name, u64>, Written<'g>)> {
    match arg.label {
        Some(_) => params.iter().find(|(tag, _)| tag.label == arg.label),
        None => params.get(at).or(params.last().filter(|(tag, _)| tag.marks.has(Marks::MANY))),
    }
}

/// Whether a type is made with the type parameter that has a number.
pub(super) fn mentions(ty: &Ty, number: usize) -> bool {
    match ty {
        Ty::Parameter { index, .. } => *index == number,
        Ty::Pointer(of) | Ty::Sequence(of) => mentions(of, number),
        Ty::Applied(of, given) => mentions(of, number) || given.iter().any(|ty| mentions(ty, number)),
        _ => false,
    }
}
