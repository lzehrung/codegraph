//! What a name means in Ruby.
//!
//! A constant is looked for in each module that is written around it, of which only what the module declares itself counts.
//! Then come what the innermost of them includes and extends, and the top of the program. What stands before `::` gives its
//! own constants and those from above it. `@name` belongs to an object, so what its class and those above write is one
//! variable.
//!
//! A method is looked for in what `prepend` puts before the class, in the class, in what it includes, and then above it in the
//! same way. The class itself has methods of its own, and then those of what it extends. A call on `self` can also be
//! answered by a class below, which `self` can be an object of, and by a method outside of every class.
//!
//! A gem can add to any module. That is no doubt about what the project itself declares. But if the project reads
//! `Kit::Lost` and declares none, others fill `Kit`, and a constant from the top can be another one in there.

use std::collections::HashMap;
use std::sync::LazyLock;

use super::*;
use crate::engine::facts::flags::ruby as marks;
use crate::engine::facts::below;
use crate::engine::facts::ruby::{below_unnamed, given_by, handed_to, headed, of_main, sent_to, read_from, CLASS_METHODS};
use crate::engine::facts::{is_own_file, name_in, of_values, path_of, ROOT_PATH};
use crate::engine::name::{names, HashedSet};
use crate::engine::tables::{directory_of, join, Candidates, FoundBase, Item};

/// How many names a path has at most.
const MAX_NAMES: usize = 16;
/// How many modules can stand above one.
const MAX_ABOVE: usize = 256;
/// How many classes below one are asked for a method.
const MAX_BELOW: usize = 4096;
/// How many parts of a module a name stands for. A namespace has one in every file.
const MAX_PARTS: usize = 4;

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// Whether others than the project declare constants in a module.
    filled: RefCell<HashedMap<ThingKey, bool>>,
    /// The clauses of a module that bring it constants, see [`Resolver::ruby_clauses_above`].
    clauses: RefCell<HashedMap<ThingKey, Rc<[(usize, bool)]>>>,
    /// Whether a method runs its block as the code around it.
    calling: RefCell<HashMap<Resolution, bool>>,
    /// What the name of a module with many parts means here.
    spaces: RefCell<HashedMap<(ThingKey, Name), Resolution>>,
    /// Whether a name is declared in another module than the text says.
    elsewhere: RefCell<HashedMap<Name, Rc<[Misnamed]>>>,
    /// What writes a variable, and whether more does than anybody follows.
    pub(super) writes: RefCell<HashMap<(ThingKey, Name, bool), (Rc<[Symbol]>, bool)>>,
    /// The files that this one requires itself.
    loaded: OnceCell<HashSet<FileId>>,
    /// How many more calls are followed for the value in question.
    pub(super) steps: Cell<usize>,
    orders: RefCell<HashedMap<ThingKey, Rc<Order>>>,
    below: RefCell<HashedMap<ThingKey, Rc<Below>>>,
    heirs: RefCell<HashedMap<ThingKey, Rc<Heirs>>>,
    /// The modules that have more than this many below them.
    many: RefCell<HashedMap<ThingKey, usize>>,
}

/// A definition such as `class Kit::Box` whose text does not say where it belongs: `Kit` is another name of a module, or one
/// that stands further out.
#[derive(Clone, Copy, Debug)]
struct Misnamed {
    /// The module that the text says. Without it, the name can be gone from every module: `remove_const(:Box)`.
    written: Option<ThingKey>,
    /// The module that has it, with its path, if anybody can tell.
    real: Option<(ThingKey, TypePath)>,
}

/// What the classes below one bring, which its objects can have as well. Each module stands here once.
#[derive(Debug, Default)]
pub(super) struct Below {
    /// Asked before the class: a class that extends it, what that one includes.
    pub before: Vec<ThingKey>,
    /// Asked after it: what stands above a class that includes a module.
    pub after: Vec<ThingKey>,
    pub heirs: Rc<Heirs>,
}

/// The classes and modules below one.
#[derive(Debug, Default)]
pub(super) struct Heirs {
    all: Vec<(ThingKey, Symbol)>,
    /// Whether there is more than anybody follows.
    pub is_cut: bool,
    /// Whether every object can have the module: `include Kit` outside of every class.
    is_for_all: bool,
}

/// How many classes below one are asked for a method each. With more of them the index says who has it.
const MAX_ASKED: usize = 16;
/// How many classes that include a module say what its `super` runs.
const MAX_INCLUDERS: usize = 64;

/// The modules that are asked for a method one after the other.
#[derive(Clone, Debug, Default)]
pub(super) struct Order {
    pub modules: Vec<ThingKey>,
    /// Whether one of them has a `method_missing`, which can hand on any call.
    hands_on: bool,
    /// From which one on something else can come before, because nobody can read all that stands above.
    unread_from: Option<usize>,
    /// The methods that others define or remove in one of the modules, whenever that is.
    changed: Vec<(ThingKey, Name)>,
    /// The methods that a word can have made in one of the modules. They come before those of the next one.
    made: Vec<(ThingKey, Name)>,
    /// Whether a class or a module from outside the project is among them.
    has_outside: bool,
    /// Whether the class has nothing of `Object`, and so no method from outside of every class.
    is_bare: bool,
    /// Whether the module itself has the methods with a mark of `module_function`.
    has_functions: bool,
}

/// What stands above a module while it is put together. Nothing is something that nobody can read.
type Steps = Vec<Option<ThingKey>>;

impl Order {
    fn steps(&self) -> Steps {
        let mut steps: Steps = self.modules.iter().copied().map(Some).collect();
        self.unread_from.into_iter().for_each(|at| steps.insert(at, None));
        steps
    }

    /// Takes over what another one says of its modules.
    fn note(&mut self, other: &Self) {
        self.hands_on |= other.hands_on;
        self.changed.extend_from_slice(&other.changed);
        self.made.extend_from_slice(&other.made);
        self.has_outside |= other.has_outside;
        self.is_bare |= other.is_bare;
    }

    fn add(&mut self, steps: Steps) {
        for step in steps {
            match step {
                Some(module) if self.modules.contains(&module) => {}
                Some(module) if self.modules.len() < MAX_ABOVE => self.modules.push(module),
                _ => self.stop(),
            }
        }
    }

    fn stop(&mut self) {
        self.unread_from.get_or_insert(self.modules.len());
    }
}

/// Names that so many classes have that the only method of the project says nothing.
static EVERYDAY: LazyLock<HashedSet<Name>> = LazyLock::new(|| {
    names("[] all call count each empty? first find get hash id include? inspect key last length map name new open path run set size \
        to_a to_h to_i to_json to_s type update value values")
});

/// Whether a module is one of those of Rails that leave what they include to the class, by what it gives.
fn is_concern(given: &[FoundBase]) -> bool {
    given.iter().any(|base| matches!(base.written.term(), Term::This { .. }))
}

/// Puts what a module brings behind the one that takes it in. What is there already stays where it is, and nobody adds what
/// the class above has.
fn take_in(between: &mut Steps, above: &[ThingKey], brought: Steps) {
    let mut at = 0;
    for step in brought {
        let there = step.and_then(|_| between.iter().position(|each| *each == step));
        match step {
            _ if there.is_some() => at = there.map_or(at, |there| there + 1),
            Some(module) if above.contains(&module) => {}
            _ if between.len() >= MAX_ABOVE => return between.insert(at, None),
            _ => {
                between.insert(at, step);
                at += 1;
            }
        }
    }
}

impl<'g> Resolver<'g> {
    pub(crate) fn ruby_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let said = self.ruby_of(ask, of);
        let is_open = matches!(said, Said::Unread(_)) || said == Said::No && matches!(of, Ty::Unknown);
        let only = (is_open && self.reader.is_trusting).then(|| self.ruby_only(ask)).flatten();
        only.map_or(said, Said::Here)
    }

    /// The only method that the project has under a name, which a call on anything most likely means. A word without anything
    /// before it more often is one of a library.
    fn ruby_only(&self, ask: &Ask) -> Option<Resolution> {
        let is_of_self = ask.id.is_some_and(|id| matches!(self.facts.uses[id].place, Place::Member(of) if self.ruby_is_self(of)));
        if is_of_self || self.ruby_is_variable(ask) || EVERYDAY.contains(&ask.name) {
            return None;
        }
        let mut all = self.reader.givers(ask.name).map(|(_, symbol)| symbol);
        let first = all.next()?;
        // A second name or one with keywords says nothing of its value, and is mostly that of a library.
        let is_method = |item: Item| item.flags.has(Flags::METHOD) && item.typing != Typing::Unknown;
        (all.all(|other| other == first) && self.item_of(first).is_some_and(is_method)).then_some(Resolution::Target(first))
    }

    fn ruby_of(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        if let Some(id) = ask.id.filter(|id| self.ruby_is_super(*id)) {
            return self.ruby_super(id);
        }
        if let Some(Place::Member(of)) = ask.id.map(|id| self.facts.uses[id].place) {
            if let Term::Item { index, count: 0, .. } = self.facts.terms[of] {
                return self.ruby_copied(ask, DeclId::new(index as usize));
            }
        }
        let is_constant = ask.usage.meaning(self.rules) == Meaning::TYPE;
        // Nothing around a place gives a method or a variable its meaning except `self`.
        let of_self = match ask.id.map(|id| self.facts.uses[id].place) {
            Some(Place::Member(of)) if self.ruby_is_self(of) => Some(of),
            Some(Place::Bare) if !is_constant => return Said::No,
            _ => None,
        };
        if let Some(term) = of_self.filter(|_| !is_constant) {
            return self.ruby_of_self(ask, term);
        }
        match of {
            Ty::PerBuild(types) if !is_constant => return self.ruby_of_each(ask, types),
            Ty::Applied(..) if !is_constant => return self.ruby_of_list(ask, of),
            Ty::Outside(Origin::Named(class)) if !is_constant => return self.ruby_of_core(ask, *class),
            // What a gem hands out can be an object of the project.
            Ty::Outside(Origin::Handed) => return Said::Unread(Reason::UnknownReceiver),
            Ty::Inline(..) if !is_constant => return self.ruby_or_outside(self.ruby_in(ask, of)),
            Ty::TypeName(inner) if !is_constant && matches!(**inner, Ty::Inline(..)) => {
                return self.ruby_or_outside(self.ruby_in(ask, of));
            }
            _ => {}
        }
        let Some((key, symbol)) = of.clone().value().thing() else { return Said::No };
        if !is_constant {
            // A class has names of its own, which its values do not have.
            let key = if matches!(of, Ty::TypeName(_)) { key.of_name() } else { key };
            return match self.ruby_find(ask, key) {
                said @ (Said::No | Said::Unread(_)) if self.ruby_asks_new(ask, key) => {
                    let set_up = self.ruby_find(&Ask { name: Name::new("initialize"), ..*ask }, ThingKey(key.0 & !1));
                    self.ruby_or_else(set_up, if said == Said::No { Said::Outside(None) } else { said })
                }
                said => self.ruby_or_outside(said),
            };
        }
        if ask.scope.is_some() {
            let item = symbol.and_then(|symbol| self.item_of(symbol));
            let real = item.map_or(Some(key), |item| self.ruby_real(key, item.symbol.file, item.container, item.name));
            let Some(key) = real else { return Said::Unread(Reason::Unsupported) };
            return match self.ruby_own(ask, key) {
                // Of a name in another file, nobody here knows which module is the innermost.
                Said::No if ask.id.is_none() => match self.ruby_above(ask, key, &mut vec![key]) {
                    Said::Here(found) => Said::Perhaps(found),
                    _ => Said::No,
                },
                said => said,
            };
        }
        let said = match self.ruby_line(ask, key, &mut Vec::new()) {
            // Whatever the project does not declare in one of its modules stands there by a gem.
            Said::No => Said::Outside(None),
            said => said,
        };
        match said {
            // `self.class::LIMIT` can be that of a class below.
            Said::Here(found) if of_self.is_some() => {
                let is_below = |heir: &ThingKey| self.ruby_own(ask, ThingKey(heir.0 & !1)) != Said::No;
                match self.ruby_below(of).before.iter().any(is_below) {
                    true if self.reader.is_trusting => Said::Perhaps(found),
                    true => Said::Here(self.ruby_open(found)),
                    false => said,
                }
            }
            said => said,
        }
    }

    /// What stands behind a dot. If the object can be one of another class, whatever has the name stays possible.
    pub(crate) fn ruby_guess(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let said = self.ruby_has(ask, of);
        let is_constant = ask.usage.meaning(self.rules) == Meaning::TYPE;
        let said = match said {
            // Nobody can call it from outside, so the call means something that nobody here sees.
            Said::Here(found) if matches!(ask.usage, Usage::Call(Some(_))) && self.ruby_is_hidden(ask, found) => Said::Perhaps(found),
            said => said,
        };
        match said {
            Said::Perhaps(found) if !is_constant && !self.reader.is_trusting => Said::Here(self.ruby_open(found)),
            said => said,
        }
    }

    /// Whether a call with something other than `self` before the dot leads to a method that the code there cannot call.
    fn ruby_is_hidden(&self, ask: &Ask, found: Resolution) -> bool {
        let is_of_self = |id: UseId| matches!(self.facts.uses[id].place, Place::Member(of) if self.ruby_is_self(of));
        let is_outside = ask.name != Name::new("new") && !ask.id.is_some_and(|id| is_of_self(id) || self.ruby_is_super(id));
        let Some(item) = self.item_behind(found).filter(|item| is_outside && !marks::shown(item.flags)) else { return false };
        marks::hidden(item.flags) || marks::protected(item.flags) && !self.ruby_is_within(ask, item)
    }

    /// Whether a place stands in the class that has a method, or in one below.
    fn ruby_is_within(&self, ask: &Ask, item: Item<'g>) -> bool {
        let mut around = ask.id.into_iter().flat_map(|id| self.facts.scopes_from(self.facts.uses[id].scope));
        let module = around.find(|(_, scope)| scope.opening.is_some());
        let own = module.and_then(|(_, scope)| self.type_key(self.file, scope.container));
        let of = self.type_key(item.symbol.file, of_values(item.container));
        own.zip(of).is_some_and(|(own, of)| self.ruby_order(own).modules.contains(&of))
    }

    pub(super) fn ruby_open(&self, found: Resolution) -> Resolution {
        let targets = match self.as_shared(found) {
            Resolution::OneOf(set) => self.sets.borrow()[set as usize].targets.clone(),
            found => self.parted(std::iter::once(found)).0.into(),
        };
        let rest = Resolution::Unresolved(Reason::UnknownReceiver);
        if targets.is_empty() { rest } else { Resolution::OneOf(self.set(Set { targets, rest: Some(rest), is_one: false })) }
    }

    fn ruby_or_outside(&self, said: Said) -> Said {
        if said == Said::No { Said::Outside(None) } else { said }
    }

    fn ruby_is_self(&self, term: TermId) -> bool {
        matches!(self.facts.terms[term], Term::This { .. } | Term::Inline(_) | Term::OneOf(_) | Term::After { .. })
    }

    /// What `self` at a place has under the name of a method or a variable.
    fn ruby_of_self(&self, ask: &Ask, term: TermId) -> Said {
        match self.facts.terms[term] {
            // The block can run for another object, unless the method only calls it.
            Term::After { call, value } => match self.ruby_of_self(ask, value) {
                said if self.ruby_only_calls(call) => said,
                Said::Here(found) => Said::Perhaps(found),
                Said::Perhaps(found) => Said::Perhaps(found),
                _ => self.ruby_of_object(ask, value),
            },
            // A block in the body of a class most often runs for an object of it, and else for the class.
            Term::OneOf(all) => {
                let mut each = self.facts.list(all).iter().map(|of| self.ruby_in(ask, &self.eval(self.own(*of))));
                let (object, class) = (each.next().unwrap_or(Said::No), each.next().unwrap_or(Said::No));
                match (object, class) {
                    (Said::Here(object), Said::Here(class)) if object != class => self.ruby_one_of(&[object, class]),
                    (Said::Here(_) | Said::Perhaps(_), _) => object,
                    (_, Said::Here(_) | Said::Perhaps(_)) => class,
                    _ => match self.ruby_at_top(ask, false) {
                        Said::No => self.ruby_of_object(ask, self.facts.list(all)[0]),
                        said => said,
                    },
                }
            }
            _ => match self.ruby_in(ask, &self.eval(self.own(term))) {
                said @ (Said::Here(_) | Said::Perhaps(_)) => said,
                said if self.ruby_is_bare(&self.eval(self.own(term))) => self.ruby_or_outside(said),
                said => match self.ruby_at_top(ask, matches!(self.facts.terms[term], Term::Inline(_))) {
                    // Nobody writes the variable, so it is empty.
                    Said::No if said == Said::No && self.ruby_is_variable(ask) => Said::Missed(Reason::NoSuchMember),
                    Said::No if said == Said::No => Said::Outside(None),
                    Said::No => said,
                    top => top,
                },
            },
        }
    }

    fn ruby_is_bare(&self, of: &Ty<'g>) -> bool {
        !matches!(of, Ty::TypeName(_)) && of.thing().is_some_and(|(key, _)| self.ruby_order(key).is_bare)
    }

    /// What an object has under a name that its class does not have itself. A block that the class hands on can run for one.
    fn ruby_of_object(&self, ask: &Ask, term: TermId) -> Said {
        let Term::This { class, instance: false } = self.facts.terms[term] else { return Said::Unread(Reason::UnknownReceiver) };
        match self.type_at(self.file, class).map(|object| self.ruby_in(ask, &object)) {
            Some(Said::Here(found) | Said::Perhaps(found)) => Said::Perhaps(found),
            _ => Said::Unread(Reason::UnknownReceiver),
        }
    }

    /// Whether the method of a call runs its block as the code around it, or hands it to others of the project that do. Nobody
    /// knows that of one from outside.
    fn ruby_only_calls(&self, call: UseId) -> bool {
        let found = self.resolve(call);
        if let Some(known) = self.memory.ruby.calling.borrow().get(&found) {
            return *known;
        }
        let (mut open, mut seen) = (vec![found], HashedSet::default());
        let mut only_calls = true;
        while let (true, Some(found)) = (only_calls, open.pop()) {
            let (targets, rest) = self.parted(std::iter::once(found));
            only_calls = rest.is_empty() && !targets.is_empty() && seen.len() < MAX_ABOVE;
            for target in targets.into_iter().filter(|target| seen.insert(*target)) {
                let Some(item) = self.item_behind(target.into()) else { return false };
                only_calls &= !marks::hands_on(item.flags);
                let key = self.type_key(item.symbol.file, handed_to(item.path));
                let calls = key.map(|key| self.bases(key)).unwrap_or_default();
                open.extend(calls.iter().filter_map(|call| match call.written.term() {
                    Term::Name(id) => Some(self.meaning(call.written, id)),
                    _ => None,
                }));
            }
        }
        self.memory.ruby.calling.borrow_mut().insert(found, only_calls);
        only_calls
    }

    /// What an object of a class can have, which can also be one of a class below it.
    pub(super) fn ruby_in(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let Some((key, symbol)) = of.clone().value().thing() else { return Said::Unread(Reason::UnknownReceiver) };
        let key = if matches!(of, Ty::TypeName(_)) { key.of_name() } else { key };
        let own = self.ruby_find(ask, key);
        if matches!(own, Said::No | Said::Unread(_)) && self.ruby_asks_new(ask, key) {
            let set_up = self.ruby_in(&Ask { name: Name::new("initialize"), ..*ask }, &of.clone().value());
            return self.ruby_or_else(set_up, own);
        }
        let is_known = matches!(own, Said::Here(_) | Said::Perhaps(_));
        // Whatever writes a variable of the object, it is the same one.
        if is_known && (self.reader.is_trusting || self.ruby_is_variable(ask)) {
            return own;
        }
        let few = self.ruby_below_within(of, MAX_ASKED);
        let named = if few.is_none() { self.ruby_with_name(ask, key, is_known) } else { None };
        let (modules, is_cut) = named.map(|modules| (modules, false)).unwrap_or_else(|| {
            let below = few.unwrap_or_else(|| self.ruby_below(of));
            let after = below.after.iter().filter(|_| !is_known);
            (below.before.iter().chain(after).copied().collect(), below.heirs.is_cut)
        });
        let mut others = Vec::new();
        for module in modules {
            if let Said::Here(found) | Said::Perhaps(found) = self.ruby_member(ask, self.ruby_plain(ask), module) {
                if !others.contains(&found) {
                    others.push(found);
                }
            }
        }
        match own {
            _ if others.is_empty() => match own {
                // Only who includes a module says what else its objects have.
                Said::No if self.ruby_is_mixin(symbol) => Said::Unread(Reason::MayBeHidden),
                Said::Here(found) if is_cut => Said::Perhaps(found),
                Said::No if is_cut => Said::Unread(Reason::TooFar),
                own => own,
            },
            Said::Here(found) | Said::Perhaps(found) if !others.contains(&found) => {
                others.insert(0, found);
                self.ruby_either(own, &others)
            }
            _ => self.ruby_either(own, &others),
        }
    }

    /// The modules with a method of the name that come before a class for an object of one below it. The index tells who has
    /// one at all, and to look through everything below a common class takes far longer. Nothing if that does not decide: for
    /// a module without a name, or if the class itself has no such method and somebody else does.
    fn ruby_with_name(&self, ask: &Ask, key: ThingKey, is_known: bool) -> Option<Vec<ThingKey>> {
        let above = self.ruby_order(key);
        let plain = self.ruby_plain(ask).filter(|plain| *plain != ask.name);
        let mut found = Vec::new();
        let mut asked = HashedSet::default();
        for (holder, symbol) in std::iter::once(ask.name).chain(plain).flat_map(|name| self.reader.givers(name)) {
            if above.modules.contains(&holder) {
                continue;
            }
            let item = self.item_of(symbol).filter(|item| is_known && !item.flags.has(Flags::LOOSE))?;
            let copy = Some(holder.of_name()).filter(|copy| *copy != holder && marks::function(item.flags));
            for module in std::iter::once(holder).chain(copy) {
                if asked.insert(module) && self.ruby_comes_before(module, item, key)? {
                    found.push(module);
                }
            }
        }
        Some(found)
    }

    /// Whether the module around a member comes before another one for some object. Nothing if too much stands below it.
    fn ruby_comes_before(&self, module: ThingKey, member: Item<'g>, key: ThingKey) -> Option<bool> {
        let is_before = |heir: ThingKey| {
            let order = self.ruby_order(heir);
            let mut both = order.modules.iter().filter(|each| [module, key].contains(each));
            both.next() == Some(&module) && both.next().is_some()
        };
        if is_before(module) {
            return Some(true);
        }
        let of = self.type_at(member.symbol.file, of_values(member.container));
        let Some(of) = of.filter(|of| self.ruby_is_mixin(of.thing().and_then(|(_, symbol)| symbol))) else { return Some(false) };
        let heirs = self.ruby_heirs(&of, MAX_BELOW).filter(|heirs| !heirs.is_cut)?;
        Some(heirs.all.iter().any(|(heir, _)| is_before(*heir)))
    }

    /// One of those that a class and the ones below it have. Who cannot read all of the class cannot rule out others.
    fn ruby_either(&self, own: Said, all: &[Resolution]) -> Said {
        match self.ruby_one_of(all) {
            Said::Here(found) if !matches!(own, Said::No | Said::Here(_)) => Said::Perhaps(found),
            said => said,
        }
    }

    pub(super) fn ruby_is_mixin(&self, symbol: Option<Symbol>) -> bool {
        symbol.and_then(|symbol| self.item_of(symbol)).is_some_and(|item| marks::mixin(item.flags))
    }

    /// The class or module around a member.
    fn ruby_owner(&self, item: Item<'g>) -> Option<Symbol> {
        self.type_at(item.symbol.file, of_values(item.container))?.thing()?.1
    }

    fn ruby_is_variable(&self, ask: &Ask) -> bool {
        !matches!(ask.usage, Usage::Call(_) | Usage::Named)
    }

    /// One of several things, and only a run says which.
    pub(super) fn ruby_one_of(&self, each: &[Resolution]) -> Said {
        let (targets, _) = self.parted(each.iter().map(|each| self.as_shared(*each)));
        if self.reader.is_trusting {
            return self.joined(targets.into_iter(), None, false).map_or(Said::No, Said::Here);
        }
        let rest = Some(Resolution::Ambiguous(Reason::SeveralMembers));
        Said::Here(Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false })))
    }

    /// The methods outside of every class belong to everybody. Of several files, each most likely means its own.
    /// `def self.size` there makes one that only the code outside of every class has.
    pub(super) fn ruby_at_top(&self, ask: &Ask, is_outside: bool) -> Said {
        if self.ruby_is_variable(ask) {
            return Said::No;
        }
        let mut all = self.reader.names(self.unit, Meaning::VALUE, ask.name);
        if is_outside && all.found.is_empty() {
            all = self.reader.members(ThingKey::new(self.unit, self.file, of_main()), Meaning::VALUE, ask.name);
        }
        if all.found.iter().any(|each| each.symbol.file == self.file) {
            all.found.retain(|each| each.symbol.file == self.file);
        }
        self.ruby_last_of(&all)
    }

    /// What one place has, or else what is said without it. Who cannot read all of a class cannot be sure of a later place.
    fn ruby_or_else(&self, found: Said, without: Said) -> Said {
        match found {
            Said::Here(found) if matches!(without, Said::Unread(_)) => Said::Perhaps(found),
            Said::Here(_) | Said::Perhaps(_) => found,
            _ => without,
        }
    }

    /// Whether a call makes an object, which leads to `initialize`. `alias build new` means the method of Ruby itself.
    fn ruby_asks_new(&self, ask: &Ask, key: ThingKey) -> bool {
        key == key.of_name() && !matches!(ask.usage, Usage::Call(None) | Usage::Named) && ask.name == Name::new("new")
    }

    /// The method that `alias_method` has found, which a later one in the same file replaces. One in another file can have done
    /// that before.
    fn ruby_copied(&self, ask: &Ask, method: DeclId) -> Said {
        let key = ThingKey::new(self.unit, self.file, self.facts.decls[method].container);
        let all = self.reader.members(key, Meaning::VALUE, ask.name).found;
        let found = self.declared(method);
        if all.iter().any(|each| each.symbol.file != self.file) { Said::Perhaps(found) } else { Said::Here(found) }
    }

    fn ruby_is_super(&self, id: UseId) -> bool {
        matches!(self.facts.uses[id].place, Place::Member(of) if matches!(self.facts.terms[of], Term::InstanceSuper(_)))
    }

    /// What `super` runs: the method with the name of the one around it that comes next. For a module that depends on the
    /// classes that include it.
    fn ruby_super(&self, id: UseId) -> Said {
        let around = self.facts.enclosing_function(self.facts.uses[id].scope, false).map(|method| &self.facts.decls[method]);
        let Some(method) = around.filter(|method| method.container != ROOT_PATH && !is_own_file(method.container)) else {
            return Said::Unread(Reason::UnknownReceiver);
        };
        let key = ThingKey::new(self.unit, self.file, method.container);
        // The token of `def size=` is `size`, which a word can have made.
        let plain = Some(Name::new(self.facts.text(method.name)));
        let ask = Ask { file: self.file, id: None, name: self.facts.name(method.name), usage: Usage::Call(None), scope: None };
        let of = self.type_at(self.file, of_values(method.container));
        let Some(of) = of.filter(|of| key != key.of_name() && self.ruby_is_mixin(of.thing().and_then(|(_, symbol)| symbol))) else {
            return self.ruby_or_outside(self.ruby_find_after(&ask, plain, key, Some(key)));
        };
        let Some(below) = self.ruby_below_within(&of, MAX_INCLUDERS).filter(|below| !below.heirs.is_cut) else {
            return Said::Unread(Reason::TooFar);
        };
        let (mut found, mut is_open) = (Vec::new(), false);
        for (heir, _) in below.heirs.all.iter().filter(|(_, symbol)| !self.ruby_is_mixin(Some(*symbol))) {
            let said = self.ruby_find_after(&ask, plain, *heir, Some(key));
            is_open |= !matches!(said, Said::Here(_));
            if let Said::Here(next) | Said::Perhaps(next) = said {
                if !found.contains(&next) {
                    found.push(next);
                }
            }
        }
        let said = match found[..] {
            [] => return Said::Unread(Reason::MayBeHidden),
            [only] => Said::Here(only),
            _ => self.ruby_one_of(&found),
        };
        match said {
            Said::Here(next) if is_open => Said::Perhaps(next),
            said => said,
        }
    }

    /// Asks a class and what stands above it for a method or a variable.
    pub(super) fn ruby_find(&self, ask: &Ask, key: ThingKey) -> Said {
        self.ruby_find_after(ask, self.ruby_plain(ask), key, None)
    }

    /// How the code writes the name: `self.size = 1` calls `size=`, and the token is `size`.
    fn ruby_plain(&self, ask: &Ask) -> Option<Name> {
        ask.id.map(|id| Name::new(self.facts.text(self.facts.uses[id].name)))
    }

    /// The same for what comes after one of the modules, if one is given.
    fn ruby_find_after(&self, ask: &Ask, plain: Option<Name>, key: ThingKey, after: Option<ThingKey>) -> Said {
        let order = self.ruby_order(key);
        let start = after.map_or(0, |after| order.modules.iter().position(|each| *each == after).map_or(order.modules.len(), |at| at + 1));
        let mut is_changed = false;
        for (at, module) in order.modules.iter().enumerate().skip(start) {
            is_changed |= order.changed.contains(&(*module, ask.name));
            let is_function = order.has_functions && *module == ThingKey(key.0 & !1) && key == key.of_name();
            let said = match is_function {
                true => self.ruby_member_of(ask, None, *module, |each| marks::function(each.flags)),
                false => self.ruby_member(ask, plain, *module),
            };
            match said {
                Said::No if [Some(ask.name), plain].into_iter().flatten().any(|name| order.made.contains(&(*module, name))) => {
                    // `class_attribute :size` makes one for the class and for its objects.
                    match self.ruby_member_of(ask, plain, module.of_name(), |each| marks::both(each.flags)) {
                        Said::No => is_changed = true,
                        said => return said,
                    }
                }
                Said::No => {}
                Said::Here(found) if is_changed || order.unread_from.is_some_and(|from| from <= at) => return Said::Perhaps(found),
                said => return said,
            }
        }
        match () {
            _ if order.hands_on && !self.ruby_is_variable(ask) => Said::Unread(Reason::UnknownReceiver),
            _ if is_changed || order.unread_from.is_some() => Said::Unread(Reason::Unsupported),
            _ => Said::No,
        }
    }

    /// The method or variable that a module declares itself. `plain` is how the code writes its name.
    fn ruby_member(&self, ask: &Ask, plain: Option<Name>, key: ThingKey) -> Said {
        self.ruby_member_of(ask, plain, key, |each| !marks::replaced(each.flags))
    }

    /// The same for some of its methods only.
    fn ruby_member_of(&self, ask: &Ask, plain: Option<Name>, key: ThingKey, counts: impl Fn(&Found) -> bool) -> Said {
        let named = |name| {
            let mut all = self.reader.members(key, Meaning::VALUE, name);
            all.found.retain(&counts);
            all
        };
        let mut all = named(ask.name);
        // `module_function` has made one of the same name, and only a run says which of the two comes last.
        if key == key.of_name() && !all.found.is_empty() {
            let copies = self.reader.members(ThingKey(key.0 & !1), Meaning::VALUE, ask.name).found.into_iter();
            all.found.extend(copies.filter(|each| marks::function(each.flags) && counts(each)));
        }
        all.found.retain(|each| !marks::only_writes(each.flags));
        // `self.size = 1` calls `size=`, and `attr_accessor :size` makes that one too.
        if let Some(plain) = plain.filter(|plain| all.found.is_empty() && *plain != ask.name) {
            // A later `def size` only takes the place of the reader.
            all = self.reader.members(key, Meaning::VALUE, plain);
            all.found.retain(|each| marks::writes(each.flags));
        }
        self.ruby_last_of(&all)
    }

    /// What several definitions of one name mean. Two branches or two files can have one each, and only a run says which one
    /// comes last.
    fn ruby_last_of(&self, all: &Candidates) -> Said {
        if all.found.len() < 2 {
            return match self.said(all) {
                // A definition that no rule took can come later.
                Said::Here(found) if all.is_open => Said::Perhaps(found),
                said => said,
            };
        }
        let mut found: Vec<_> = all.found.iter().collect();
        found.sort_by_key(|each| self.ruby_is_far(each));
        self.ruby_one_of(&found.into_iter().map(|each| self.found(each)).collect::<Vec<_>>())
    }

    /// Of several definitions, the one of this file most likely counts, and then one of a file that it requires.
    fn ruby_is_far(&self, each: &Found) -> (bool, bool) {
        let imports = || self.facts.imports.iter();
        let loaded = self.memory.ruby.loaded.get_or_init(|| {
            let files = imports().filter_map(|(id, import)| match self.ruby_import_target(Some(id), &import.from) {
                ImportTarget::File(file) => Some(file),
                _ => None,
            });
            files.collect()
        });
        (each.symbol.file != self.file, !loaded.contains(&each.symbol.file))
    }

    /// What [`Self::bases`] says, worked out once.
    fn ruby_bases(&self, key: ThingKey) -> Rc<[FoundBase<'g>]> {
        if let Some(known) = self.known_bases.borrow().get(&key) {
            return known.clone();
        }
        let bases: Rc<[_]> = self.bases(key).into();
        self.known_bases.borrow_mut().insert(key, bases.clone());
        bases
    }

    pub(super) fn ruby_order(&self, key: ThingKey) -> Rc<Order> {
        if let Some(known) = self.memory.ruby.orders.borrow().get(&key) {
            return known.clone();
        }
        // A class above itself is no program.
        self.memory.ruby.orders.borrow_mut().insert(key, Rc::new(Order { modules: vec![key], ..Order::default() }));
        let order = Rc::new(self.bounded(Order { modules: vec![key], unread_from: Some(1), ..Order::default() }, || self.ruby_ordered(key)));
        self.memory.ruby.orders.borrow_mut().insert(key, order.clone());
        order
    }

    fn ruby_ordered(&self, key: ThingKey) -> Order {
        let is_class = key == key.of_name();
        let mut order = Order::default();
        let bases = self.ruby_bases(ThingKey(key.0 & !1));
        if bases.iter().filter(|base| base.kind != BaseKind::Reads).count() > MAX_ABOVE {
            order.modules.push(key);
            order.stop();
            return order;
        }
        // Others change what the module has.
        for change in bases.iter().filter(|base| base.kind == BaseKind::Reads) {
            match change.written.term() {
                Term::BuiltIn(name) => order.changed.push((key, change.written.spelling(name))),
                Term::Cast(of) => {
                    if let Term::BuiltIn(name) = change.written.at(of).term() {
                        order.made.push((key, change.written.spelling(name)));
                    }
                }
                Term::This { .. } => order.hands_on = true,
                Term::Inline(_) => order.is_bare = true,
                Term::Name(_) => {}
                _ => order.stop(),
            }
        }
        let mut above = Order::default();
        for base in bases.iter().rev().filter(|base| base.kind == BaseKind::Extends) {
            let steps = self.ruby_brought(&mut order, &self.eval_value(base.written), is_class);
            above.add(steps);
        }
        let above = above.steps();
        let known: Vec<_> = above.iter().flatten().copied().collect();
        // Each clause runs in its turn, and the last one comes first.
        let (mut before, mut behind) = (Steps::new(), Steps::new());
        let mut seen = HashSet::default();
        for (base, is_sure) in self.ruby_clauses(&bases) {
            let of = self.eval_value(base.written);
            match base.kind {
                BaseKind::Embeds | BaseKind::Prepends if is_class => {
                    self.ruby_handed_on(&mut order, &mut behind, &known, (&of, is_sure), &mut seen);
                }
                BaseKind::Prepends => self.ruby_take_in(&mut order, &mut before, &[], (&of, is_sure)),
                BaseKind::Embeds if !is_class => self.ruby_take_in(&mut order, &mut behind, &known, (&of, is_sure)),
                // `extend self` has the class as a value there.
                BaseKind::Singleton if is_class && matches!(base.written.term(), Term::This { instance: true, .. }) => {
                    order.has_functions = true;
                    behind.insert(0, Some(ThingKey(key.0 & !1)));
                }
                BaseKind::Singleton if is_class => self.ruby_take_in(&mut order, &mut behind, &known, (&of, is_sure)),
                _ => {}
            }
        }
        if is_class {
            let own = self.ruby_bases(key);
            for (base, is_sure) in self.ruby_clauses(&own).filter(|(base, _)| base.kind == BaseKind::Prepends) {
                self.ruby_take_in(&mut order, &mut before, &[], (&self.eval_value(base.written), is_sure));
            }
        }
        order.add([before, vec![Some(key)], behind, above].concat());
        order.hands_on |= !self.reader.members(key, Meaning::VALUE, Name::new("method_missing")).found.is_empty();
        order
    }

    /// The clauses that say what stands above a module, and whether each of them always runs.
    fn ruby_clauses<'b>(&self, bases: &'b [FoundBase<'g>]) -> impl Iterator<Item = (&'b FoundBase<'g>, bool)> {
        let in_branches: Vec<_> = bases.iter().filter(|base| base.kind == BaseKind::Reads).map(|base| base.written.id()).collect();
        let clauses = bases.iter().filter(|base| base.kind != BaseKind::Reads);
        clauses.map(move |base| (base, !in_branches.contains(&base.written.id())))
    }

    /// What one clause brings.
    fn ruby_brought(&self, order: &mut Order, of: &Ty<'g>, is_class: bool) -> Steps {
        match of.thing() {
            Some((above, _)) => {
                let above = self.ruby_order(if is_class { above.of_name() } else { above });
                order.note(&above);
                above.steps()
            }
            // What a gem has is no doubt about what the project declares.
            None if matches!(of, Ty::Outside(origin) if *origin != Origin::Handed) => {
                order.has_outside = true;
                Steps::new()
            }
            None => vec![None],
        }
    }

    fn ruby_take_in(&self, order: &mut Order, between: &mut Steps, above: &[ThingKey], (of, is_sure): (&Ty<'g>, bool)) {
        let mut brought = self.ruby_brought(order, of, false);
        let is_new = |step: &Option<ThingKey>| !between.contains(step) && step.is_none_or(|module| !above.contains(&module));
        if !is_sure && brought.first().is_some_and(is_new) {
            brought.insert(0, None);
        }
        take_in(between, above, brought);
    }

    /// The methods that a class gets by including a module: those that the module extends it with, mostly by `ClassMethods`.
    fn ruby_handed_on(&self, order: &mut Order, to: &mut Steps, above: &[ThingKey], clause: (&Ty<'g>, bool), seen: &mut HashSet<ThingKey>) {
        let (of, is_sure) = clause;
        let Some((key, Some(symbol))) = of.thing().filter(|(key, _)| seen.insert(*key)) else { return };
        let given = self.ruby_given_by(symbol);
        // A concern leaves those that it includes itself to the class, and they come first.
        for (base, is_always) in self.ruby_clauses(&self.ruby_bases(key)).filter(|(base, _)| base.kind == BaseKind::Embeds && is_concern(&given)) {
            let inner = self.eval_value(base.written);
            if inner.thing().and_then(|(_, symbol)| symbol).is_some_and(|inner| is_concern(&self.ruby_given_by(inner))) {
                self.bounded((), || self.ruby_handed_on(order, to, above, (&inner, is_sure && is_always), seen));
            }
        }
        for (base, is_always) in self.ruby_clauses(&given) {
            self.ruby_take_in(order, to, above, (&self.eval_value(base.written), is_sure && is_always));
        }
        if given.iter().any(|base| base.kind == BaseKind::Reads && base.written.term() == Term::Unknown) {
            order.stop();
        }
        // Nothing here says so, but a module of a gem can do it.
        let methods = self.reader.members(key, Meaning::TYPE, Name::new(CLASS_METHODS));
        if let Some(methods) = methods.found.first().filter(|_| given.is_empty()) {
            let is_open = |order: &Order| order.has_outside || order.unread_from.is_some();
            if is_open(&self.ruby_order(key)) || is_open(&self.ruby_order(key.of_name())) {
                let methods = self.item_of(methods.symbol).and_then(|item| self.type_at(item.symbol.file, item.path));
                methods.into_iter().for_each(|of| self.ruby_take_in(order, to, above, (&of, false)));
            }
        }
    }

    fn ruby_given_by(&self, module: Symbol) -> Rc<[FoundBase<'g>]> {
        let given = self.item_of(module).and_then(|item| self.type_key(module.file, given_by(item.path)));
        given.map(|key| self.ruby_bases(key)).unwrap_or_default()
    }

    /// All that stands below a class or a module: classes that extend it, whoever includes it, and so on.
    pub(super) fn ruby_below(&self, of: &Ty<'g>) -> Rc<Below> {
        self.ruby_below_within(of, MAX_BELOW).unwrap_or_default()
    }

    /// The same if there are no more than `most` of them. A base class can have a thousand, and to order what each of them has
    /// takes longer than all other questions of a file.
    pub(super) fn ruby_below_within(&self, of: &Ty<'g>, most: usize) -> Option<Rc<Below>> {
        let heirs = self.ruby_heirs(of, most)?;
        let Some((key, _)) = of.clone().value().thing() else { return Some(Rc::default()) };
        let key = if matches!(of, Ty::TypeName(_)) { key.of_name() } else { key };
        if let Some(known) = self.memory.ruby.below.borrow().get(&key) {
            return Some(known.clone());
        }
        let mut below = Below { heirs, ..Below::default() };
        let mut seen: HashedSet<_> = self.ruby_order(key).modules.iter().copied().collect();
        // A class stands behind the one that it extends, which has brought the rest already.
        let mut done = HashedSet::default();
        for (heir, _) in &below.heirs.all {
            let mut is_before = true;
            for module in &self.ruby_order(*heir).modules {
                if done.contains(module) {
                    break;
                }
                is_before &= *module != key;
                if seen.insert(*module) {
                    if is_before { &mut below.before } else { &mut below.after }.push(*module);
                }
            }
            done.insert(*heir);
        }
        let below = Rc::new(below);
        self.memory.ruby.below.borrow_mut().insert(key, below.clone());
        Some(below)
    }

    /// The classes and modules below one, if there are no more than `most`.
    fn ruby_heirs(&self, of: &Ty<'g>, most: usize) -> Option<Rc<Heirs>> {
        let Some((key, Some(symbol))) = of.clone().value().thing() else { return Some(Rc::default()) };
        let key = if matches!(of, Ty::TypeName(_)) { key.of_name() } else { key };
        if let Some(known) = self.memory.ruby.heirs.borrow().get(&key) {
            return (known.all.len() <= most).then(|| known.clone());
        }
        if self.memory.ruby.many.borrow().get(&key).is_some_and(|more_than| most <= *more_than) {
            return None;
        }
        let mut heirs = Heirs::default();
        // With each class, how far below it stands.
        let mut found = vec![(key, symbol, 0)];
        let mut known = HashedSet::from_iter([key]);
        let mut next = 0;
        while let Some(&(key, symbol, depth)) = found.get(next) {
            next += 1;
            let path = self.item_of(symbol).map_or_else(|| below_unnamed(symbol.stable), |item| below(item.name));
            let Some(rows) = self.type_key(symbol.file, path) else { continue };
            for base in self.bases(rows) {
                let Term::Dispatch(above, heir) = base.written.term() else { continue };
                if base.written.at(heir).term() == Term::Unknown {
                    heirs.is_for_all = true;
                    continue;
                }
                // Another module can have the same last name.
                let above = self.eval_value(base.written.at(above));
                if above.thing().is_none_or(|(above, _)| above.of_name() != key.of_name()) {
                    continue;
                }
                let Some((heir, Some(symbol))) = self.eval_value(base.written.at(heir)).thing() else { continue };
                // The class itself has what stands above it, except for what its objects get from a module.
                let heir = match base.kind {
                    BaseKind::Singleton if key != key.of_name() => heir.of_name(),
                    BaseKind::Extends if key == key.of_name() => heir.of_name(),
                    _ if key == key.of_name() => continue,
                    _ => heir,
                };
                // So far below, the order of a class ends before it comes to this one.
                if found.len() == MAX_BELOW || depth == MAX_ABOVE {
                    heirs.is_cut = true;
                } else if known.insert(heir) {
                    if found.len() > most {
                        self.memory.ruby.many.borrow_mut().insert(key, most);
                        return None;
                    }
                    found.push((heir, symbol, depth + 1));
                }
            }
        }
        heirs.all = found[1..].iter().map(|(heir, symbol, _)| (*heir, *symbol)).collect();
        let heirs = Rc::new(heirs);
        self.memory.ruby.heirs.borrow_mut().insert(key, heirs.clone());
        Some(heirs)
    }

    /// What a module declares itself, in whichever files.
    fn ruby_own(&self, ask: &Ask, key: ThingKey) -> Said {
        if let Some(known) = self.memory.ruby.spaces.borrow().get(&(key, ask.name)) {
            return Said::Here(*known);
        }
        let meaning = ask.usage.meaning(self.rules);
        let mut all = if key == ThingKey::new(self.unit, self.file, ROOT_PATH) {
            self.reader.names(self.unit, meaning, ask.name)
        } else {
            self.reader.members(key, meaning, ask.name)
        };
        // The part of this file comes first, and then those with members of their own.
        let rank = |each: &Found| (each.symbol.file != self.file, marks::nests(each.flags));
        let are_parts = all.found.iter().all(|each| each.flags.has(Flags::PART));
        if are_parts && all.found.len() > 1 {
            all.found.sort_by_key(|each| (rank(each), self.ruby_is_far(each)));
        }
        let has_many = are_parts && all.found.len() > MAX_PARTS;
        if has_many {
            let telling = all.found.iter().take_while(|each| rank(each) != (true, true)).count();
            all.found.truncate(telling.clamp(2, MAX_PARTS));
        }
        let said = self.said(&all);
        let is_doubtful = |each: &Misnamed| {
            each.written.is_none_or(|written| written == key) || each.real.is_none_or(|(real, _)| real == key)
        };
        if meaning == Meaning::TYPE && self.ruby_misnamed(ask.name).iter().any(is_doubtful) {
            return match said {
                Said::Here(found) if self.reader.is_trusting => Said::Perhaps(found),
                // It can be any other constant of the name.
                Said::Here(found) => Said::Here(self.ruby_open(found)),
                Said::No => Said::Unread(Reason::Unsupported),
                said => said,
            };
        }
        if let (true, Said::Here(found)) = (has_many, said) {
            self.memory.ruby.spaces.borrow_mut().insert((key, ask.name), found);
        }
        said
    }

    /// The definitions of a name that stand in another module than their text says.
    fn ruby_misnamed(&self, name: Name) -> Rc<[Misnamed]> {
        if let Some(known) = self.memory.ruby.elsewhere.borrow().get(&name) {
            return known.clone();
        }
        // Whoever comes back here only wants to know which module that is.
        self.memory.ruby.elsewhere.borrow_mut().insert(name, Rc::default());
        let heads = self.type_key(self.file, headed(name)).map(|key| self.bases(key)).unwrap_or_default();
        let misnamed = heads.iter().filter_map(|head| {
            let Term::Dispatch(written, here) = head.written.term() else { return Some(Misnamed { written: None, real: None }) };
            let Term::Space(path) = head.written.at(here).term() else { return None };
            let text = self.type_key(head.written.file(), path);
            let real = self.eval_value(head.written.at(written));
            // A gem has it, and the text says under which name.
            if matches!(real, Ty::Outside(_)) {
                return None;
            }
            let thing = real.thing();
            let path = |symbol: Option<Symbol>| self.item_of(symbol?).map(|item| item.path);
            let is_other = thing.map(|(key, _)| key) != text;
            is_other.then(|| Misnamed { written: text, real: thing.and_then(|(key, symbol)| Some((key, path(symbol)?))) })
        });
        let misnamed: Rc<[_]> = misnamed.collect();
        self.memory.ruby.elsewhere.borrow_mut().insert(name, misnamed.clone());
        misnamed
    }

    /// The module that the code of a definition stands in, whatever its text says. Nothing if nobody can tell.
    fn ruby_real(&self, key: ThingKey, file: FileId, container: TypePath, name: Name) -> Option<ThingKey> {
        let around = self.type_key(file, of_values(container));
        match self.ruby_misnamed(name).iter().find(|each| each.written.is_some() && each.written == around) {
            Some(Misnamed { real, .. }) => self.type_key(file, path_of(of_values((*real)?.1), name)),
            None => Some(key),
        }
    }

    /// Where `require` leads. The directories of the load path are not written anywhere, and those named `lib` are in it, as are
    /// those of the tests.
    pub(crate) fn ruby_import_target(&self, import: Option<ImportId>, from: &str) -> ImportTarget {
        let directory = directory_of(self.reader.path_of(self.file)).unwrap_or_default();
        let file_in = |directory: &str| {
            let end = if from.ends_with(".rb") { "" } else { ".rb" };
            let (file, _) = self.reader.file_at(&format!("{}{end}", join(directory, from)))?;
            (file != self.file).then_some(ImportTarget::File(file))
        };
        if import.is_some_and(|import| !self.facts.imports[import].by_require()) {
            return file_in(directory).unwrap_or(ImportTarget::Missing);
        }
        let rules = self.reader.rules();
        let is_start = |directory: &str| *directory == *rules.root || matches!(directory.rsplit('/').next(), Some("lib" | "spec" | "test"));
        let found = rules.upwards(directory).find_map(|directory| {
            let own = is_start(directory).then(|| file_in(directory)).flatten();
            own.or_else(|| file_in(&format!("{directory}/lib")))
        });
        found.unwrap_or(ImportTarget::Outside)
    }

    /// What a module has itself or from above: from what it includes, the last first, then from the class that it extends.
    fn ruby_line(&self, ask: &Ask, key: ThingKey, seen: &mut Vec<ThingKey>) -> Said {
        if seen.contains(&key) {
            return Said::No;
        }
        seen.push(key);
        match self.ruby_own(ask, key) {
            Said::No => self.ruby_above(ask, key, seen),
            said => said,
        }
    }

    /// Where the clauses that bring a module constants stand among its bases, the one that is asked first in front, and
    /// whether each of them always runs.
    fn ruby_clauses_above(&self, key: ThingKey, bases: &[FoundBase<'g>]) -> Rc<[(usize, bool)]> {
        if let Some(known) = self.memory.ruby.clauses.borrow().get(&key) {
            return known.clone();
        }
        let in_branches: HashSet<_> = bases.iter().filter(|base| base.kind == BaseKind::Reads).map(|base| base.written.id()).collect();
        let brings = |(_, base): &(usize, &FoundBase)| !matches!(base.kind, BaseKind::Singleton | BaseKind::Reads);
        let mut clauses: Vec<_> = bases.iter().enumerate().filter(brings).rev().collect();
        clauses.sort_by_key(|(_, base)| base.kind == BaseKind::Extends);
        let clauses: Rc<[_]> = clauses.into_iter().map(|(at, base)| (at, !in_branches.contains(&base.written.id()))).collect();
        self.memory.ruby.clauses.borrow_mut().insert(key, clauses.clone());
        clauses
    }

    fn ruby_above(&self, ask: &Ask, key: ThingKey, seen: &mut Vec<ThingKey>) -> Said {
        let too_far = Said::Unread(Reason::TooFar);
        if seen.len() > MAX_ABOVE {
            return too_far;
        }
        let bases = self.ruby_bases(key);
        if bases.len() > MAX_ABOVE {
            return too_far;
        }
        // The name in such a clause only knows the clauses before it.
        let is_asked = |base: &FoundBase| {
            let before = |id: &UseId| match self.facts.uses[*id].place {
                Place::Member(of) => name_in(self.facts, of),
                _ => None,
            };
            let Term::Name(last) = base.written.term() else { return false };
            ask.id.is_some_and(|asked| std::iter::successors(Some(last), before).any(|id| id == asked))
        };
        let end = bases.iter().position(|base| base.written.is_own() && is_asked(base)).unwrap_or(bases.len());
        let line = |at: usize, seen: &mut Vec<ThingKey>| match self.eval_value(bases[at].written) {
            Ty::Outside(origin) if origin != Origin::Handed => Said::No,
            of => match of.thing() {
                Some((above, _)) => self.bounded(too_far, || self.ruby_line(ask, above, seen)),
                // Code works out what stands there: `include(old ? Early : Late)`.
                None => Said::Unread(Reason::Unsupported),
            },
        };
        let clauses = self.ruby_clauses_above(key, &bases);
        for (nth, &(at, is_sure)) in clauses.iter().enumerate().filter(|(_, (at, _))| *at < end) {
            let asked = seen.len();
            let said = line(at, seen);
            let Said::Here(found) = said else {
                if said == Said::No {
                    continue;
                }
                return said;
            };
            if !is_sure {
                return Said::Perhaps(found);
            }
            // A module that an earlier clause has brought already is not added again, and then comes later.
            let other = clauses[nth + 1..].iter().map(|(at, _)| *at).filter(|at| *at < end).find(|at| {
                seen.truncate(asked);
                ![Said::No, said].contains(&line(*at, seen))
            });
            let thing = |at: usize| self.eval_value(bases[at].written).thing();
            let Some((other, base)) = other.and_then(|other| thing(other).zip(thing(at))) else {
                return said;
            };
            let (other, base) = (self.ruby_order(other.0), base.0);
            if !other.modules.contains(&base) {
                let is_shared = self.ruby_order(base).modules.iter().any(|module| other.modules.contains(module));
                return if is_shared { Said::Perhaps(found) } else { said };
            }
            // The next clause brings it, so whatever was looked at for this one counts again.
            seen.truncate(asked);
        }
        Said::No
    }

    /// The constants from above the innermost module, for a name in it.
    pub(crate) fn ruby_inherited(&self, ask: &Ask) -> Said {
        let Some(id) = ask.id.filter(|_| ask.usage.meaning(self.rules) == Meaning::TYPE) else { return Said::No };
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope);
        let module = around.find(|(_, scope)| scope.opening.is_some());
        let Some((key, decl)) = module.and_then(|(_, scope)| Some((self.type_key(self.file, scope.container)?, scope.decl))) else {
            return Said::No;
        };
        let decl = decl.map(|decl| &self.facts.decls[decl]);
        match decl.map_or(Some(key), |decl| self.ruby_real(key, self.file, decl.container, self.facts.name(decl.name))) {
            Some(key) => self.ruby_above(ask, key, &mut vec![key]),
            None => Said::Unread(Reason::Unsupported),
        }
    }

    /// What stands outside of every module. A constant that nobody declares comes from a gem or from Ruby, and so does `$name`.
    pub(crate) fn ruby_top(&self, ask: &Ask) -> Said {
        let said = self.ruby_own(ask, ThingKey::new(self.unit, self.file, ROOT_PATH));
        match (said, ask.id) {
            (Said::Here(found), Some(id)) if self.ruby_is_in_filled(id, ask.name) => Said::Perhaps(found),
            _ => said,
        }
    }

    /// Whether others than the project declare constants in a module around a use.
    fn ruby_is_in_filled(&self, id: UseId, name: Name) -> bool {
        let used = &self.facts.uses[id];
        if used.place != Place::Bare || used.usage.meaning(self.rules) != Meaning::TYPE {
            return false;
        }
        let modules = self.facts.scopes_from(used.scope).filter(|(_, scope)| scope.opening.is_some());
        let modules: Vec<_> = modules
            .filter_map(|(_, scope)| Some((scope.container, self.facts.name(self.facts.decls[scope.decl?].name))))
            .collect();
        // `Kit::Box` inside of `Kit` starts at the top, and nobody calls a part of a module like the whole.
        modules.iter().all(|(_, own)| *own != name) && modules.iter().any(|(path, own)| self.ruby_is_filled(*path, *own))
    }

    fn ruby_is_filled(&self, path: TypePath, name: Name) -> bool {
        let key = |path| self.type_key(self.file, path);
        let (Some(module), Some(read)) = (key(path), key(read_from(name))) else { return false };
        if let Some(known) = self.memory.ruby.filled.borrow().get(&module) {
            return *known;
        }
        let mut known: HashedSet<_> = self.reader.member_names(module).map(|(_, name)| name).collect();
        // Only the last name of the module and what it declares itself decide. So a module can count as filled that is not:
        // one of two with the same name, and one that takes the constant from above. Both are rare.
        let is_filled = self.bases(read).iter().any(|base| {
            let Term::Name(id) = base.written.term() else { return false };
            let name = base.written.name(id).name;
            // One without a declaration can still have a part of its own.
            let inner = || key(of_values(path_of(path, name)));
            known.insert(name) && inner().is_none_or(|inner| self.reader.member_names(inner).next().is_none())
        });
        self.memory.ruby.filled.borrow_mut().insert(module, is_filled);
        is_filled
    }

    /// What a constant is that nobody declares. Of `Outer::Inner` alone, `class Outer::Inner::Box` says that there is such a
    /// module, and Rails makes one for each folder.
    pub(crate) fn ruby_outside(&self, at: Written<'g>, id: UseId) -> Ty<'g> {
        let (mut names, mut first, mut is_top) = (Vec::new(), id, false);
        loop {
            let NameShape { name, of, .. } = at.name(first);
            names.push(name);
            match of.map(|of| at.at(of).term()) {
                None => break,
                Some(Term::Space(_)) => {
                    is_top = true;
                    break;
                }
                Some(Term::Name(before)) if names.len() < MAX_NAMES => first = before,
                Some(_) => return Ty::Outside(Origin::Unread),
            }
        }
        // `const_set(:PART, row)` gives it a value that nobody follows.
        let set = names.last().and_then(|name| self.type_key(at.file(), read_from(*name)));
        if set.is_some_and(|key| self.bases(key).iter().any(|base| base.written.term() == Term::Unknown)) {
            return Ty::Outside(Origin::Handed);
        }
        let of_module = |(_, opening)| match opening {
            Opening::MembersOf(of) => match at.at(of).term() {
                Term::This { class, .. } => Some(class),
                _ => None,
            },
            _ => None,
        };
        let around = at.openings(first).filter_map(of_module).filter(|_| !is_top).chain([ROOT_PATH]);
        let keys = around.filter_map(|around| {
            let path = names.iter().rev().fold(around, |path, name| of_values(path_of(path, *name)));
            self.type_key(at.file(), path)
        });
        let known = keys.into_iter().find(|key| self.reader.member_names(*key).next().is_some());
        known.map_or(Ty::Outside(Origin::Unread), |key| Ty::Inline(key, None).type_name())
    }
}

/// Whether a file depends on the one with this declaration. A name before `::` only says where the next one is. A part of a
/// module counts if it has members of its own, and none of several parts does if a call says what is taken from there.
/// `$stdout` belongs to no file, whoever writes it.
pub(crate) fn depends(facts: &FileFacts, results: &FileResults, id: UseId, decl: &Decl) -> bool {
    let next = UseId::new(id.index() + 1);
    let is_told = match facts.uses.as_slice().get(next.index()) {
        Some(Use { place: Place::Member(of), usage, .. }) if facts.terms[*of] == Term::Name(id) => {
            matches!(usage, Usage::Type | Usage::Construct(_)) || matches!(results.of(id), Resolution::Several(_)) && results.of(next).is_found()
        }
        // `class Kit::Box`
        Some(Use { place: Place::Declaration(decl), span, .. }) => {
            facts.decls[*decl].flags.has(Flags::PART) && span.start == facts.uses[id].span.end + 2
        }
        _ => false,
    };
    let is_super = matches!(facts.uses[id].place, Place::Member(of) if matches!(facts.terms[of], Term::InstanceSuper(_)));
    !is_told && !is_super && !marks::nests(decl.flags) && !facts.text(facts.uses[id].name).starts_with('$')
}

/// Whether others than the project add to a module that is declared here.
pub(crate) fn is_filled(file: FileId, facts: &FileFacts, reader: Reader, decl: &Decl) -> bool {
    is_type(decl.kind) && Resolver::new(file, facts, reader).ruby_is_filled(decl.path, facts.name(decl.name))
}

/// The classes and modules whose objects can have what a member is declared for.
pub(crate) struct Kin<'g> {
    resolver: Resolver<'g>,
    own: ThingKey,
    is_mixin: bool,
    above: Rc<Order>,
    below: Rc<Below>,
}

impl<'g> Kin<'g> {
    /// Those around a member that is declared here. Nothing if it belongs to no class that anybody knows.
    pub(crate) fn of(file: FileId, facts: &'g FileFacts, reader: Reader<'g>, decl: &Decl) -> Option<Self> {
        let resolver = Resolver::new(file, facts, reader);
        let class = of_values(decl.container);
        if class == ROOT_PATH || is_own_file(class) {
            return None;
        }
        let (own, of) = (resolver.type_key(file, decl.container)?, resolver.type_at(file, class)?);
        let is_mixin = of.thing().is_some_and(|(_, symbol)| resolver.ruby_is_mixin(symbol));
        let of = if class == decl.container { of } else { of.type_name() };
        let (above, below) = (resolver.ruby_order(own), resolver.ruby_below(&of));
        Some(Self { resolver, own, is_mixin, above, below })
    }

    fn others(&self) -> impl Iterator<Item = ThingKey> + use<'_, 'g> {
        let all = self.above.modules.iter().chain(&self.below.before).chain(&self.below.after);
        all.copied().filter(|other| *other != self.own)
    }

    /// What one of the others declares under a name.
    pub(crate) fn beside(&self, meaning: Meaning, name: Name) -> Vec<Item<'g>> {
        let found = self.others().flat_map(|other| self.resolver.reader.members(other, meaning, name).found);
        found.filter_map(|found| self.resolver.item_of(found.symbol)).collect()
    }

    /// What the class itself declares under a name.
    pub(crate) fn own(&self, meaning: Meaning, name: Name) -> Vec<Item<'g>> {
        let found = self.resolver.reader.members(self.own, meaning, name).found.into_iter();
        found.filter_map(|found| self.resolver.item_of(found.symbol)).collect()
    }

    /// A module of the project in which something writes the `@name` of this one, although no class here has both.
    pub(crate) fn apart(&self, name: Name) -> Option<Symbol> {
        let mut all = self.resolver.reader.givers(name).filter(|(holder, _)| self.is_mixin && *holder != self.own);
        let is_in_mixin = |symbol| {
            let owner = self.resolver.item_of(symbol).and_then(|item| self.resolver.ruby_owner(item));
            self.resolver.ruby_is_mixin(owner)
        };
        all.find(|(_, symbol)| is_in_mixin(*symbol)).map(|(_, symbol)| symbol)
    }

    /// A method outside of every class, which each object has as well.
    pub(crate) fn at_top(&self, name: Name) -> Option<Symbol> {
        self.resolver.reader.names(self.resolver.unit, Meaning::VALUE, name).found.first().map(|found| found.symbol)
    }

    /// Whether code calls a method of these objects by a name that it works out: `public_send(name)`.
    pub(crate) fn gets_computed_calls(&self) -> bool {
        let sent = self.resolver.type_key(self.resolver.file, sent_to());
        sent.map(|sent| self.resolver.bases(sent)).unwrap_or_default().into_iter().any(|base| {
            let of = self.resolver.eval(base.written);
            let ways = if let Ty::PerBuild(ways) = &of { &ways[..] } else { std::slice::from_ref(&of) };
            ways.iter().any(|way| {
                let key = way.clone().value().thing().map(|(key, _)| if matches!(way, Ty::TypeName(_)) { key.of_name() } else { key });
                key.is_some_and(|key| key == self.own || self.others().any(|other| other == key))
            })
        })
    }

    /// Whether it is a module that nobody in the project includes, so that somebody else must, or one that everybody has.
    pub(crate) fn is_for_others(&self) -> bool {
        let is_its_own = || self.resolver.ruby_order(self.own.of_name()).modules.contains(&self.own);
        let has_no_user = || self.below.before.is_empty() && self.below.after.is_empty() && !is_its_own();
        self.is_mixin && self.own != self.own.of_name() && (self.below.heirs.is_for_all || has_no_user())
    }

    /// Whether something from outside the project is among them.
    pub(crate) fn has_outside(&self) -> bool {
        let is_open = |order: &Order| order.has_outside || order.unread_from.is_some();
        is_open(&self.above) || self.others().any(|other| is_open(&self.resolver.ruby_order(other)))
    }
}
