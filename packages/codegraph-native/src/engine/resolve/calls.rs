//! Which parameter takes each argument of a call, by its place and by its label.
//!
//! A call can mean several functions: one on each way through the code, or in each build. Each is asked by itself before
//! anything is joined, because functions with equal results can have other parameters.

use super::*;
use crate::engine::facts::{List, Marks, SignatureId, Tag};

/// The number of the parameter that takes each argument, and nothing for an argument where nobody knows it. No answer at
/// all if a call with these arguments cannot mean a function with these parameters.
pub(crate) fn fit(args: &[Tag<Name, u64>], params: &[Tag<Name, u64>]) -> Option<Vec<Option<usize>>> {
    let mut taken = vec![false; params.len()];
    let (mut next, mut is_spread) = (0, false);
    let take = |arg: &Tag<Name, u64>| {
        is_spread |= arg.marks.has(Marks::MANY);
        let is_behind = arg.marks.has(Marks::BEHIND);
        if is_spread && arg.label.is_none() && !is_behind {
            return Some(None);
        }
        // Labels mostly come in the order of the parameters, so the search goes on behind the last one.
        let mut around = (next..params.len()).chain(0..next).inspect(|_| count(Work::PartsCompared, 1));
        let by_label = Marks::ONLY_NAMED | Marks::ANY_NAME;
        let at = match arg.label {
            Some(_) => {
                let own = around.clone().find(|at| params[*at].label == arg.label);
                own.or_else(|| around.find(|at| params[*at].marks.has(Marks::ANY_NAME)))?
            }
            None if is_behind => params.len().checked_sub(1)?,
            None => (next..params.len()).find(|at| !params[*at].marks.has(by_label) || params[*at].marks.has(Marks::MANY))?,
        };
        if arg.marks.has(Marks::PLACE) != params[at].marks.has(Marks::PLACE) {
            return None;
        }
        let takes_more = params[at].marks.has(Marks::MANY | Marks::ANY_NAME);
        next = if takes_more { at } else { at + 1 };
        (!std::mem::replace(&mut taken[at], !takes_more)).then_some(Some(at))
    };
    let found = args.iter().map(take).collect::<Option<Vec<_>>>()?;
    let can_lack = Marks::OPTIONAL | Marks::MANY | Marks::ANY_NAME;
    let is_full = params.iter().zip(taken).all(|(each, is_taken)| is_taken || each.marks.has(can_lack));
    (is_full || is_spread).then_some(found)
}

/// All that a call can mean.
#[derive(Default)]
pub(super) struct Matches<'g> {
    args: Vec<Tag<Name, u64>>,
    /// The parameter that takes each argument, with its type, in each function that they fit.
    functions: Vec<Vec<Option<(Tag<Name, u64>, Written<'g>)>>>,
    /// What else can be called: something from outside, a type whose constructor nobody here wrote, or what nobody knows.
    others: Vec<Ty<'g>>,
    /// Whether the question what it calls came back to itself.
    is_cut: bool,
}

impl<'g> Resolver<'g> {
    /// The parameter that a label of a call names, in each function that the call can mean.
    pub(super) fn parameter(&self, call: TermId, label: Name) -> Resolution {
        let unknown = Resolution::Unresolved(Reason::UnknownReceiver);
        let matches = self.matches(call);
        let mut all = (0..).zip(&matches.args).filter(|(_, arg)| arg.label == Some(label));
        // Of two arguments with one label nobody says which one this is.
        let at = all.next().filter(|_| all.next().is_none());
        let named = matches.functions.iter().map(|taken| match at.and_then(|(at, _)| taken[at]) {
            // It collects every label that no other parameter has.
            Some((tag, _)) if tag.marks.has(Marks::ANY_NAME) => Resolution::External,
            Some((Tag { parameter: Some(stable), .. }, ty)) => Resolution::Target(Symbol { file: ty.file(), stable }),
            _ => unknown,
        });
        let others = matches.others.iter().map(|ty| match ty {
            Ty::Outside(_) => Resolution::External,
            // It can take what the type declares under this name. Without that, something else takes it.
            Ty::TypeName(ty) => match self.perhaps(self.member(ty, label, Usage::Read, self.file)) {
                Resolution::Unresolved(Reason::NoSuchMember) => unknown,
                found => found,
            },
            _ => unknown,
        });
        self.whichever(named.chain(others)).unwrap_or(Resolution::Unresolved(Reason::NoSuchMember))
    }

    /// The type that a function literal opens because the callee declares it so: `block: Server.() -> Unit`. Nothing if
    /// certainly no function that the call can mean does that.
    pub(super) fn receiver_of_argument(&self, call: TermId, argument: u32) -> Option<Ty<'g>> {
        let matches = self.matches(call);
        let opened = matches.functions.iter().map(|taken| {
            match taken.get(argument as usize)?.map(|(_, ty)| self.eval_value(ty)) {
                Some(Ty::Function(place, id, _)) => {
                    place.signature(id).receiver.map(|receiver| self.eval_value(place.at(receiver)))
                }
                _ => Some(Ty::Unknown),
            }
        });
        let is_open = matches.functions.is_empty() || !matches.others.is_empty();
        let each: Vec<_> = opened.chain(is_open.then_some(Some(Ty::Unknown))).collect();
        let is_opened = each.iter().any(Option::is_some);
        is_opened.then(|| self.per_build(each.into_iter().map(|ty| ty.unwrap_or(Ty::Unknown)).collect()))
    }

    /// Whether a call can give a variable another value that it gets as an argument. Of a function that nobody here has read,
    /// nobody expects that it puts another object in the place of a new one.
    pub(super) fn can_rewrite(&self, at: Written<'g>, call: TermId, argument: u32) -> bool {
        if !at.is_own() {
            return true;
        }
        let matches = self.matches(call);
        let takes_it = |taken: &Vec<Option<(Tag<_, _>, _)>>| {
            taken[argument as usize].as_ref().is_none_or(|(tag, _)| tag.marks.has(Marks::SHARED))
        };
        if matches.is_cut || matches.functions.iter().any(takes_it) {
            return true;
        }
        if matches.others.is_empty() {
            return matches.functions.is_empty();
        }
        !matches!(at.hinted(), Term::Construct(..)) || self.may_share(at.at(call))
    }

    /// Whether one of the functions takes a variable that a call can mean, because only some way through the code makes them.
    fn may_share(&self, call: Written<'g>) -> bool {
        let Term::Call { callee, .. } = call.term() else { return false };
        let Term::Name(id) = call.at(callee).term() else { return false };
        let (Resolution::Several(set) | Resolution::OneOf(set)) = self.meaning(call, id) else { return false };
        let targets = self.sets.borrow()[set as usize].targets.clone();
        let mut items = targets.iter().filter_map(|target| self.item_behind(Resolution::from(*target)));
        items.any(|item| {
            let params = item.signature.map(|id| tagged(item.place, item.place.signature(id).params));
            params.is_some_and(|params| params.iter().any(|tag| tag.marks.has(Marks::SHARED)))
        })
    }

    /// Matches a call of this file with each function that it can mean, once for all of its arguments.
    fn matches(&self, call: TermId) -> Rc<Matches<'g>> {
        if let Some(known) = self.calls.borrow().get(&call) {
            return Rc::clone(known);
        }
        let mut found = Matches::default();
        let (at, cuts) = (self.own(call), self.cuts.get());
        let called = match at.term() {
            Term::Call { callee, args } => Some((callee, args, self.eval(at.at(callee)))),
            Term::Construct(of, args) => Some((of, args, self.eval_value(at.at(of)).as_written())),
            _ => None,
        };
        if let Some((callee, args, ty)) = called {
            found.args = tagged(at, args);
            self.add_functions(ty, self.is_bound(at.at(callee)), &mut found);
            // `partial(send, port=1)`: an outside function can call what it is given, with the labels that it gets.
            let is_outside = found.others.iter().any(|ty| matches!(ty, Ty::Outside(_)));
            let mut by_place = at.list(args).zip(&found.args).filter(|(_, tag)| tag.label.is_none());
            let is_member = |arg: Written| matches!(arg.term(), Term::Name(name) if arg.name(name).of.is_some());
            // It can also copy a value of the project, and give what a label names another value.
            let is_callable = |arg| match self.eval(arg) {
                Ty::Function(_, _, Some(_)) | Ty::TypeName(_) | Ty::Named { .. } | Ty::Inline(..) => true,
                // A method that nobody has found can be one as well.
                ty => matches!(ty, Ty::Unknown) && is_member(arg),
            };
            if is_outside && by_place.any(|(arg, _)| is_callable(arg)) {
                found.others.push(Ty::Unknown);
            }
        }
        found.is_cut = self.cuts.get() != cuts;
        let found = Rc::new(found);
        self.calls.borrow_mut().insert(call, Rc::clone(&found));
        found
    }

    /// Adds whatever runs when something with this type is called.
    fn add_functions(&self, called: Ty<'g>, is_bound: Option<bool>, found: &mut Matches<'g>) {
        match (self.structure(called), is_bound) {
            (Ty::Function(place, id, _), Some(is_bound)) => self.add_function(place, id, is_bound, found),
            (Ty::Applied(of, _), _) => self.add_functions(of.as_ref().clone(), is_bound, found),
            (Ty::PerBuild(types), _) => types.iter().for_each(|ty| self.add_functions(ty.clone(), is_bound, found)),
            (Ty::TypeName(ty), _) => match self.constructor(&ty, found.args.len()) {
                Some(Ty::Function(place, id, _)) => self.add_function(place, id, true, found),
                // The labels can say which of several it is.
                Some(Ty::PerBuild(types)) => {
                    let first = found.functions.len();
                    for ty in types.iter() {
                        match ty {
                            Ty::Function(place, id, _) => self.add_function(*place, *id, true, found),
                            _ => found.others.push(Ty::Unknown),
                        }
                    }
                    if found.functions.len() > first + 1 {
                        found.functions.truncate(first);
                        found.others.push(Ty::Unknown);
                    }
                }
                Some(_) => found.others.push(Ty::Unknown),
                None => found.others.push(Ty::TypeName(ty)),
            },
            (outside @ Ty::Outside(_), _) => found.others.push(outside),
            _ => found.others.push(Ty::Unknown),
        }
    }

    /// What runs when code calls a type: what its declaration says itself, or a member. Nothing if nobody here wrote it.
    fn constructor(&self, ty: &Ty<'g>, args: usize) -> Option<Ty<'g>> {
        let item = if let Ty::Named { symbol, .. } = ty.clone().unapplied() { self.item_of(symbol) } else { None };
        if let Some((item, id)) = item.and_then(|item| Some((item, item.signature?))) {
            return Some(Ty::Function(item.place, id, None));
        }
        let usage = Usage::Construct(u16::try_from(args).ok());
        let runs = self.member(ty, Name::new(self.rules.constructor?), usage, self.file);
        match runs {
            Resolution::External | Resolution::Unresolved(Reason::NoSuchMember) => None,
            Resolution::OneOf(set) => {
                let targets = self.sets.borrow()[set as usize].targets.clone();
                Some(self.per_build(targets.iter().map(|target| self.type_of(Resolution::from(*target))).collect()))
            }
            runs => Some(self.type_of(runs)),
        }
    }

    /// Adds a function if the arguments fit. What stands before the dot can have taken its first parameter.
    fn add_function(&self, place: Written<'g>, id: SignatureId, is_bound: bool, found: &mut Matches<'g>) {
        let list = place.signature(id).params;
        let params: Vec<_> = tagged(place, list).into_iter().zip(place.list(list)).collect();
        let is_receiver = |tag: &Tag<_, _>| is_bound && tag.marks.has(Marks::RECEIVER);
        let own = &params[usize::from(params.first().is_some_and(|(tag, _)| is_receiver(tag)))..];
        let taken = fit(&found.args, &own.iter().map(|(tag, _)| *tag).collect::<Vec<_>>());
        found.functions.extend(taken.map(|taken| taken.into_iter().map(|at| Some(own[at?])).collect()));
    }

    /// Whether a value stands before the dot of a callee: `repo.save(1)`, and not `Repo.save(repo, 1)`. Nothing if it
    /// depends on the way through the code.
    fn is_bound(&self, callee: Written<'g>) -> Option<bool> {
        let of = if let Term::Name(name) = callee.term() { callee.name(name).of } else { None };
        let is_value = |ty: &Ty| !matches!(ty, Ty::TypeName(_) | Ty::Module(_));
        let of = of.map(|of| self.eval(callee.at(of)));
        let mut each =
            if let Some(Ty::PerBuild(types)) = &of { types.iter() } else { of.as_slice().iter() }.map(is_value);
        let first = each.next().unwrap_or(false);
        each.all(|other| other == first).then_some(first)
    }
}

/// What each item of a list says besides its term.
pub(super) fn tagged(place: Written, list: List) -> Vec<Tag<Name, u64>> {
    let mut all = vec![Tag::default(); list.range().len()];
    place.tags(list).into_iter().for_each(|(at, tag)| all[at] = tag);
    all
}
