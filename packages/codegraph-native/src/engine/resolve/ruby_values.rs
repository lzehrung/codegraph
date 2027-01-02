//! Of what class a value is in Ruby.
//!
//! | Value | What is known |
//! |---|---|
//! | `Row.new` | exactly this class |
//! | `self`, `rescue Lost => error` | this class or one below it |
//! | a call | what the method gives at each of its ends, seen from the receiver |
//! | a variable, `@name` | what each write gives it, wherever the class or one above it writes |
//!
//! `nil` says nothing. If the ways to a value do not agree, or one of them is not known, each class that is known is only
//! likely.

use super::*;
use crate::engine::facts::flags::ruby as marks;
use crate::engine::tables::Item;
use crate::engine::facts::ruby::read_from;
use crate::engine::facts::{of_values, path_of, List, NameShape, Part, TypePath, ROOT_PATH};

/// Methods that give the object itself, or one like it.
const SAME: [&str; 6] = ["clone", "dup", "freeze", "itself", "tap", "with_indifferent_access"];
/// How many classes a value can be of.
const MAX_CLASSES: usize = 4;
/// How many calls are followed for one value. A method can call several others, and each of them again.
const MAX_STEPS: usize = 64;
/// How many modules below a class are asked what they write into a variable of its objects.
const MAX_WRITERS: usize = 64;

/// Who runs a method: `self` in the code of this class.
#[derive(Clone, Copy)]
pub(super) struct Runs<'a, 'g> {
    me: &'a Ty<'g>,
    class: TypePath,
}

impl<'g> Resolver<'g> {
    pub(crate) fn ruby_call(&self, at: Written<'g>, callee: TermId, args: List) -> Ty<'g> {
        let outer = self.memory.ruby.steps.replace(MAX_STEPS);
        let ty = self.ruby_asked(at, callee, args, None);
        self.memory.ruby.steps.set(outer);
        ty
    }

    /// The value of a term in a method, for whoever runs it. A class below can have other methods than the one that writes it.
    pub(super) fn ruby_seen(&self, at: Written<'g>, by: Option<Runs<'_, 'g>>) -> Ty<'g> {
        match (at.term(), by) {
            (Term::Call { callee, args }, Some(_)) => self.ruby_asked(at, callee, args, by),
            (Term::This { class, instance }, Some(Runs { me, class: own })) if of_values(class) == own => match me {
                Ty::TypeName(_) => me.clone(),
                me if instance => me.clone(),
                me => me.clone().type_name(),
            },
            _ => self.eval(at),
        }
    }

    fn ruby_asked(&self, at: Written<'g>, callee: TermId, args: List, by: Option<Runs<'_, 'g>>) -> Ty<'g> {
        let Some(steps) = self.memory.ruby.steps.get().checked_sub(1) else { return Ty::Unknown };
        self.memory.ruby.steps.set(steps);
        let callee = at.at(callee);
        let id = match callee.term() {
            Term::Name(id) => id,
            Term::BuiltIn(name) => {
                let of = at.list(args).next().map(|of| self.ruby_seen(of, by));
                return self.ruby_variable(of, callee.spelling(name));
            }
            Term::Unknown => return self.ruby_choice(at.list(args).map(|way| self.ruby_seen(way, by)).collect()),
            // `delegate :size, to: :box` calls `box`.
            Term::Element { of, part: Part::Key } => {
                let Term::BuiltIn(name) = callee.at(of).term() else { return Ty::Unknown };
                let Some(receiver) = at.list(args).next().map(|of| self.ruby_seen(of, by)) else { return Ty::Unknown };
                let ask = Ask { file: at.file(), id: None, name: callee.spelling(name), usage: Usage::Call(Some(0)), scope: None };
                let (methods, rest) = self.ruby_methods(self.ruby_run_by(&ask, &receiver));
                let results = methods.iter().map(|method| self.ruby_result(method, &receiver));
                let is_open = methods.is_empty() || rest.is_some();
                return self.ruby_choice(results.chain(is_open.then_some(Ty::Unknown)).collect());
            }
            Term::Element { of, part: Part::Nth(place) } => return self.ruby_handed(callee.at(of), place, by),
            Term::Element { of, part } => return self.ruby_part(&self.ruby_seen(callee.at(of), by), part),
            Term::Cast(class) => {
                let held: Vec<_> = at.list(args).map(|way| self.ruby_seen(way, by)).collect();
                return match self.ruby_seen(callee.at(class), by).value() {
                    class if !held.is_empty() => self.ruby_list(class, held),
                    Ty::Named { key, symbol, .. } => Ty::Inline(key, Some(symbol)),
                    other => other,
                }
            }
            _ => return Ty::Unknown,
        };
        let NameShape { name, of, usage, .. } = callee.name(id);
        let receiver = of.map(|of| self.ruby_seen(callee.at(of), by));
        if !matches!(usage, Usage::Call(_)) {
            return self.ruby_variable(receiver, name);
        }
        let Some(receiver) = receiver else { return Ty::Unknown };
        let (methods, rest) = self.ruby_methods(match by {
            None => self.meaning(callee, id),
            Some(_) => self.ruby_run_by(&Ask { file: callee.file(), id: None, name, usage, scope: None }, &receiver),
        });
        let is_class = matches!(&receiver, Ty::TypeName(of) if of.thing().is_some());
        if is_class && name == Name::new("new") && methods.iter().all(|method| method.name == Name::new("initialize")) {
            return receiver.value();
        }
        if methods.is_empty() {
            let block = || at.list(args).next().map(|last| self.ruby_seen(last, by));
            if let Some(given) = self.ruby_of_table(name, usage, &receiver, block()) {
                return given;
            }
            return match () {
                _ if SAME.iter().any(|same| Name::new(same) == name) => receiver,
                _ if name == Name::new("class") && receiver.thing().is_some() => receiver.type_name(),
                // A gem can hand out what the project has given it.
                _ if rest == Some(Resolution::External) => Ty::Outside(Origin::Handed),
                _ => Ty::Unknown,
            };
        }
        let results = methods.iter().map(|method| self.ruby_result(method, &receiver));
        self.ruby_choice(results.chain(rest.map(|_| Ty::Unknown)).collect())
    }

    /// The methods that a call can run, and what else it can mean.
    pub(super) fn ruby_methods(&self, found: Resolution) -> (Vec<Item<'g>>, Option<Resolution>) {
        let (targets, rest) = match found {
            Resolution::OneOf(set) => {
                let Set { targets, rest, .. } = self.sets.borrow()[set as usize].clone();
                (targets.into_vec(), rest)
            }
            found => {
                let (targets, rest) = self.parted(std::iter::once(found));
                (targets, rest.first().copied())
            }
        };
        (targets.into_iter().filter_map(|target| self.item_behind(target.into())).collect(), rest)
    }

    /// What a method gives back to whoever calls it on this receiver, which is `self` in it.
    fn ruby_result(&self, method: &Item<'g>, receiver: &Ty<'g>) -> Ty<'g> {
        let result = match (method.signature, method.typing) {
            (Some(signature), _) => method.place.list(method.place.signature(signature).results).next(),
            (None, Typing::Value(term)) => Some(method.written(term)),
            _ => None,
        };
        let by = (!matches!(receiver, Ty::Unknown)).then_some(Runs { me: receiver, class: of_values(method.container) });
        result.map_or(Ty::Unknown, |result| self.ruby_seen(result, by))
    }

    /// The method that a call in another method means, for a receiver of its own. Those outside of every class are for all.
    fn ruby_run_by(&self, ask: &Ask, receiver: &Ty<'g>) -> Resolution {
        if matches!(receiver, Ty::Unknown) {
            return Resolution::Unresolved(Reason::UnknownReceiver);
        }
        match self.ruby_has(ask, receiver) {
            said @ (Said::Here(_) | Said::Perhaps(_)) => self.answer(said, Resolution::External),
            said => {
                let at_top = self.ruby_at_top(ask, false);
                self.answer(if at_top == Said::No { said } else { at_top }, Resolution::External)
            }
        }
    }

    /// What a variable of an object, of a class or of everybody holds.
    fn ruby_variable(&self, of: Option<Ty<'g>>, name: Name) -> Ty<'g> {
        let Some(of) = of else {
            let all: Vec<_> = self.reader.names(self.unit, Meaning::VALUE, name).found.iter().map(|each| each.symbol).collect();
            return self.ruby_choice(self.ruby_given(&all));
        };
        let is_class = matches!(of, Ty::TypeName(_));
        let Some((key, _)) = of.clone().value().thing() else { return Ty::Unknown };
        let key = if is_class { key.of_name() } else { key };
        let (writes, is_open) = self.ruby_writes(key, name, (!matches!(of, Ty::Named { .. })).then_some(&of));
        self.ruby_choice(self.ruby_given(&writes).into_iter().chain(is_open.then_some(Ty::Unknown)).collect())
    }

    /// What writes a variable of an object, and whether more does than anybody follows. The object can be one of a class below.
    fn ruby_writes(&self, key: ThingKey, name: Name, below: Option<&Ty<'g>>) -> (Rc<[Symbol]>, bool) {
        let known_as = (key, name, below.is_some());
        if let Some(known) = self.memory.ruby.writes.borrow().get(&known_as) {
            return known.clone();
        }
        let mut modules = self.ruby_order(key).modules.clone();
        // `row.instance_variable_set(:@size, 1)`
        let set = self.type_key(self.file, read_from(name));
        let mut is_open = set.is_some_and(|set| !self.bases(set).is_empty());
        if let Some(of) = below {
            let below = self.ruby_below_within(of, MAX_WRITERS);
            let below = below.filter(|below| !below.heirs.is_cut && below.before.len() + below.after.len() <= MAX_WRITERS);
            is_open |= below.is_none();
            modules.extend(below.iter().flat_map(|below| below.before.iter().chain(&below.after)).filter(|_| !is_open));
        }
        let writes = modules.into_iter().flat_map(|module| self.reader.members(module, Meaning::VALUE, name).found);
        let found: (Rc<[Symbol]>, bool) = (writes.map(|each| each.symbol).collect(), is_open);
        self.memory.ruby.writes.borrow_mut().insert(known_as, found.clone());
        found
    }

    fn ruby_given(&self, writes: &[Symbol]) -> Vec<Ty<'g>> {
        let items = writes.iter().filter_map(|each| self.item_of(*each));
        items.map(|item| if let Typing::Value(term) = item.typing { self.eval(item.written(term)) } else { Ty::Unknown }).collect()
    }

    /// What a value is that can come from each of these.
    pub(super) fn ruby_choice(&self, ways: Vec<Ty<'g>>) -> Ty<'g> {
        let (mut known, mut is_open) = (Vec::<Ty<'g>>::new(), false);
        let flat = ways.iter().flat_map(|way| if let Ty::PerBuild(each) = way { &each[..] } else { std::slice::from_ref(way) });
        for way in flat {
            if known.len() > MAX_CLASSES {
                return Ty::Unknown;
            }
            match way {
                Ty::Plain => {}
                Ty::Unknown => is_open = true,
                _ => match known.iter_mut().find(|known| is_like(known, way)) {
                    Some(known) if ruby_lists::are_lists(known, way) => *known = self.ruby_joined(known, way),
                    // One of a class below it is no exact one.
                    Some(known) => {
                        if matches!(way, Ty::Inline(..)) {
                            *known = way.clone();
                        }
                    }
                    None => known.push(way.clone()),
                },
            }
        }
        let all = known.len();
        known.retain(|ty| !ruby_lists::is_only_filled(ty));
        is_open |= known.len() < all;
        if known.len() > 1 {
            let before = known.len();
            known.retain(|ty| !matches!(ty, Ty::Outside(_)));
            is_open |= known.len() < before;
        }
        match &known[..] {
            [] => Ty::Unknown,
            [only] if !is_open => only.clone(),
            _ => Ty::PerBuild(known.into_iter().chain(is_open.then_some(Ty::Unknown)).collect()),
        }
    }

    /// What a value of several classes has under a name.
    pub(super) fn ruby_of_each(&self, ask: &Ask, types: &[Ty<'g>]) -> Said {
        let (mut found, mut is_open) = (Vec::new(), false);
        for ty in types {
            let said = self.ruby_has(ask, ty);
            is_open |= !matches!(said, Said::Here(_));
            if let Said::Here(each) | Said::Perhaps(each) = said {
                if !found.contains(&each) {
                    found.push(each);
                }
            }
        }
        match found[..] {
            [] => Said::Unread(Reason::UnknownReceiver),
            [only] => Said::Perhaps(only),
            _ => match self.ruby_one_of(&found) {
                Said::Here(each) if is_open => Said::Perhaps(each),
                said => said,
            },
        }
    }

    /// What the project adds to a class of Ruby itself.
    pub(super) fn ruby_of_core(&self, ask: &Ask, class: Name) -> Said {
        let key = self.type_key(self.file, of_values(path_of(ROOT_PATH, class)));
        match key.map_or(Said::No, |key| self.ruby_find(ask, key)) {
            Said::No | Said::Unread(_) => Said::Outside(None),
            said => said,
        }
    }

    /// The parameter that a key in the arguments of a call names.
    pub(crate) fn ruby_label(&self, name: Name, call: TermId) -> Resolution {
        let unknown = Resolution::Unresolved(Reason::UnknownReceiver);
        let Term::Name(call) = self.facts.terms[call] else { return unknown };
        let (methods, rest) = self.ruby_methods(self.resolve(call));
        let named = |method: &Item<'g>| {
            let tags = method.place.tags(method.place.signature(method.signature?).params);
            let (_, tag) = tags.into_iter().find(|(_, tag)| tag.label == Some(name))?;
            let symbol = Symbol { file: method.symbol.file, stable: tag.parameter? };
            let own = (symbol.file == self.file).then(|| self.facts.decl_with_stable(symbol.stable)).flatten();
            Some(own.map_or(Resolution::Target(symbol), Resolution::Local))
        };
        let found: Vec<_> = methods.iter().filter_map(named).collect();
        // Another name for a method says nothing of its parameters.
        let is_sure = methods.len() == 1 && rest.is_none() && !marks::made(methods[0].flags) && !marks::second(methods[0].flags);
        match found[..] {
            // A method takes other keys as a hash.
            [] if is_sure || methods.is_empty() && rest == Some(Resolution::External) => Resolution::External,
            [] => unknown,
            [only] if is_sure => only,
            _ => match self.answer(self.ruby_one_of(&found), unknown) {
                found if rest == Some(unknown) && !self.reader.is_trusting => self.ruby_open(found),
                found => found,
            },
        }
    }
}

/// Whether both are values of one class, whatever stands below it.
fn is_like(left: &Ty, right: &Ty) -> bool {
    match (left, right) {
        (Ty::TypeName(left), Ty::TypeName(right)) => is_like(left, right),
        _ if ruby_lists::are_lists(left, right) => true,
        _ => match (left.thing(), right.thing()) {
            (Some((left, _)), Some((right, _))) => left == right,
            _ => left.is_same(right),
        },
    }
}
