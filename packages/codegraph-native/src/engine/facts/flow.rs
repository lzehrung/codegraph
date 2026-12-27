//! What a name can be at the place that the rules have come to, in a language that can bind a name again. Lives only while
//! a file is read.
//!
//! Each way through the code is read once. [`Flow::end_way`] takes back what it has bound, and [`Flow::join`] puts
//! together what the ways leave behind. So the work follows the bindings, and not the ways through the code.

use std::collections::HashSet;
use std::mem::{replace, take};
use std::rc::Rc;

use super::lexical::Bindings;
use super::*;
use crate::engine::name::HashedMap;
use crate::engine::work::{count, Work};

/// A name of one scope.
pub(super) type Spot = (ScopeId, Name);

/// What one way through the code has bound.
pub(crate) type Way = HashedMap<Spot, Reaching>;

/// Bindings that do not count yet.
pub(crate) type Held = Vec<(Spot, Binder)>;

/// More bindings of a name than this are not told apart, and more jumps out of a loop are not followed.
const MAX_EACH: usize = 8;

/// What a name can be at one place.
#[derive(Clone)]
pub(crate) struct Reaching {
    /// Each of them holds here on some way.
    pub(super) each: Rc<[Binder]>,
    /// It can be something else as well.
    pub(super) is_open: bool,
    /// On some way nothing has bound it.
    can_lack: bool,
    /// How long the log was when the oldest of them came into force. What is older than a loop can also come from the
    /// round before.
    since: usize,
}

impl Binder {
    fn star(self) -> Option<ImportId> {
        if let Self::Star(id) | Self::MaybeStar(id) = self {
            Some(id)
        } else {
            None
        }
    }
}

impl Reaching {
    fn nothing(since: usize) -> Self {
        Self { each: Rc::default(), is_open: false, can_lack: true, since }
    }

    fn open_if(self, is_open: bool) -> Self {
        Self { is_open: self.is_open || is_open, ..self }
    }

    fn is_part_of(&self, other: &Self) -> bool {
        self.each.iter().all(|binder| binder.star().is_some() || other.each.contains(binder))
    }

    /// What holds where ways meet. Without any, nobody has said what holds.
    fn join<'r>(sets: impl IntoIterator<Item = &'r Self>) -> Self {
        let mut all = Self { can_lack: false, ..Self::nothing(usize::MAX) };
        let (mut each, mut stars) = (Vec::new(), Vec::new());
        let mut ways = 0;
        for set in sets {
            ways += 1;
            all.is_open |= set.is_open;
            all.can_lack |= set.can_lack;
            all.since = all.since.min(set.since);
            for binder in set.each.iter() {
                count(Work::PartsCompared, 1 + each.len());
                match binder.star() {
                    Some(star) => stars.push((star, *binder)),
                    None if !each.contains(binder) => each.push(*binder),
                    None => {}
                }
            }
            let is_more = each.len() > MAX_EACH;
            all.is_open |= is_more;
            each.truncate(MAX_EACH);
        }
        // They stand behind all others, so one that a way lacks may bring nothing.
        while let Some(&(star, first)) = stars.first() {
            let is_sure = stars.iter().filter(|(_, other)| *other == Binder::Star(star)).count() == ways;
            each.push(if is_sure { first } else { Binder::MaybeStar(star) });
            stars.retain(|(other, _)| *other != star);
        }
        all.is_open |= each.is_empty() && !all.can_lack;
        all.each = each.into();
        all
    }
}

/// Joins what is said of each name, and counts how often something is.
fn joined(all: impl IntoIterator<Item = (Spot, Reaching)>) -> HashedMap<Spot, (Reaching, usize)> {
    let mut found = HashedMap::<Spot, Vec<Reaching>>::default();
    for (spot, set) in all {
        found.entry(spot).or_default().push(set);
    }
    found.into_iter().map(|(spot, sets)| (spot, (Reaching::join(&sets), sets.len()))).collect()
}

/// Code of which one way runs, or that can stop halfway, or run again.
#[derive(Default)]
pub(crate) struct Branch {
    undo: usize,
    log: usize,
    was_dead: bool,
    /// What the ways have bound that end where the branch does. Those of a loop break out of it.
    ways: Vec<Way>,
    /// The ways that go back to the start of a loop.
    rounds: Vec<Way>,
    /// There are more ways out of a loop or back than these.
    has_more: bool,
    /// The bare names in a loop, with their start and their scope.
    reads: Vec<(Name, u32, ScopeId)>,
}

/// What a way through the code leaves before its text ends, as `return` or a mistake, `break` and `continue` do.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Exit {
    Function,
    Loop,
    Round,
}

#[derive(Default)]
pub(crate) struct Flow {
    pub(super) is_on: bool,
    now: Way,
    /// What each change took away.
    undo: Vec<(Spot, Option<Reaching>)>,
    /// What each change put there, also on the ways that were taken back.
    log: Vec<(Spot, Reaching)>,
    /// Nothing gets here, because the way has ended before.
    is_dead: bool,
    /// The loops around the place in the same function.
    loops: Vec<Branch>,
    /// The scopes around the place, and for a function the loops around it.
    scopes: Vec<(Branch, Option<Vec<Branch>>)>,
    held: Option<Held>,
    /// What a bare name was in each scope around it that had bound it, by its start.
    reads: HashMap<(u32, ScopeId), Reaching>,
    /// What holds when a scope has run.
    pub(super) ends: Way,
    /// What functions bind in the scopes around them, at a time that nobody knows.
    elsewhere: Way,
    /// How long the log was when a function was defined, or when the loops around it began.
    defined: HashMap<ScopeId, usize>,
    /// The last place in the log where a name is something that it is not when its scope has run.
    replaced: HashedMap<Spot, usize>,
    /// Names for which a scope asks the file: `global name`.
    pub(crate) globals: HashSet<Spot>,
}

impl Flow {
    /// Code that never runs binds nothing.
    fn set(&mut self, spot: Spot, to: Reaching) {
        if self.is_dead {
            return;
        }
        count(Work::PartsCompared, 1);
        self.log.push((spot, to.clone()));
        let before = self.now.insert(spot, to);
        self.undo.push((spot, before));
    }

    fn at(&self, spot: &Spot) -> Reaching {
        self.now.get(spot).cloned().unwrap_or(Reaching::nothing(0))
    }

    /// What was bound since a change.
    fn way(&self, undo: usize) -> Way {
        count(Work::PartsCompared, self.undo.len() - undo);
        self.undo[undo..].iter().map(|(spot, _)| (*spot, self.now[spot].clone())).collect()
    }

    pub(crate) fn is_bound(&self, spot: &Spot) -> bool {
        self.now.contains_key(spot)
    }

    pub(crate) fn delete(&mut self, scope: ScopeId, name: Name) {
        self.set((scope, name), Reaching::nothing(self.log.len() + 1));
    }

    /// Takes note of what a bare name can be here.
    pub(super) fn read(&mut self, start: u32, name: Name, scope: ScopeId, facts: &FileFacts) {
        for (id, _) in facts.scopes_from(scope) {
            if let Some(set) = self.now.get(&(id, name)) {
                self.reads.insert((start, id), set.clone().open_if(self.is_dead));
            }
        }
        self.loops.last_mut().into_iter().for_each(|around| around.reads.push((name, start, scope)));
    }

    /// Ends the way here, so that nothing behind it is reached on it.
    pub(crate) fn leave(&mut self, from: Exit) {
        let was_dead = replace(&mut self.is_dead, true);
        let Some(mut around) = self.loops.pop() else { return };
        if from != Exit::Function && !was_dead {
            let jumps = if from == Exit::Loop { &mut around.ways } else { &mut around.rounds };
            around.has_more |= jumps.len() == MAX_EACH;
            if jumps.len() < MAX_EACH {
                jumps.push(self.way(around.undo));
            }
        }
        self.loops.push(around);
    }

    pub(crate) fn branch(&mut self) -> Branch {
        Branch { undo: self.undo.len(), log: self.log.len(), was_dead: self.is_dead, ..Branch::default() }
    }

    /// Goes back to where the branch began. The way ends where the branch does, unless it has left.
    pub(crate) fn end_way(&mut self, branch: &mut Branch) {
        let way = self.take_back(branch);
        branch.ways.extend(way);
    }

    /// Goes back to where the branch began, and gives the way for [`Self::resume`]. There is none if it has left.
    pub(crate) fn take_back(&mut self, branch: &Branch) -> Option<Way> {
        let has_left = replace(&mut self.is_dead, branch.was_dead) && !branch.was_dead;
        let way = (!has_left).then(|| self.way(branch.undo));
        for (spot, before) in self.undo.drain(branch.undo..).rev() {
            match before {
                Some(before) => self.now.insert(spot, before),
                None => self.now.remove(&spot),
            };
        }
        way
    }

    pub(crate) fn resume(&mut self, way: Option<Way>) {
        self.is_dead |= way.is_none();
        way.into_iter().flatten().for_each(|(spot, set)| self.set(spot, set));
    }

    /// Goes on behind the branch with what its ways have bound. If none of them has to run, what held before holds too.
    pub(crate) fn join(&mut self, branch: Branch, is_exhaustive: bool) {
        let ways = branch.ways.len();
        self.is_dead = branch.was_dead || is_exhaustive && ways == 0;
        for (spot, (set, count)) in joined(branch.ways.into_iter().flatten()) {
            let can_stay = !is_exhaustive || count < ways;
            let set = if can_stay { Reaching::join([&self.at(&spot), &set]) } else { set };
            self.set(spot, set);
        }
    }

    /// Goes on where the code of a branch that was taken back can have stopped anywhere, as a handler does. The last part
    /// of a `try` runs behind all others. What only a mistake leads to is not told apart there, so it stays open, also
    /// behind that part. Says whether nothing but a mistake or a `return` gets here.
    pub(crate) fn stop_anywhere(&mut self, branch: &Branch, is_last: bool) -> bool {
        let was_dead = replace(&mut self.is_dead, branch.was_dead);
        let before = |(spot, set): &(Spot, Option<Reaching>)| (*spot, set.clone().unwrap_or(Reaching::nothing(0)));
        let bound = self.log[branch.log..].iter().cloned().chain(self.undo[branch.undo..].iter().map(before));
        for (spot, (set, _)) in joined(bound.filter(|(spot, _)| !self.ends.contains_key(spot))) {
            let now = self.at(&spot);
            let set = Reaching::join([&now, &set]);
            // In a loop, an older part can also come from the round before.
            let is_more = set.each.len() > now.each.len() || set.since < now.since && !self.loops.is_empty();
            let known = Reaching { can_lack: set.can_lack, ..now.open_if(set.is_open || is_more) };
            self.set(spot, if is_last && !was_dead { known } else { set });
        }
        was_dead
    }

    /// Goes on where a loop has ended by itself, and gives the ways that broke out of it. What holds where it goes round
    /// also holds at its start, the next time.
    fn end_loop(&mut self, facts: &FileFacts) -> Vec<Way> {
        let Some(mut branch) = self.loops.pop() else { return Vec::new() };
        branch.rounds.extend(self.take_back(&branch));
        if branch.has_more {
            let others: Way = self.log[branch.log..].iter().map(|(spot, _)| (*spot, Reaching::join([]))).collect();
            branch.rounds.push(others.clone());
            branch.ways.push(others);
        }
        let round = joined(branch.rounds.into_iter().flatten());
        let add = |spot: &Spot, set: &mut Reaching| {
            if let Some((round, _)) = round.get(spot).filter(|_| set.since <= branch.log) {
                *set = Reaching::join([&*set, round]);
            }
        };
        for (name, start, scope) in &branch.reads {
            count(Work::PartsCompared, 1);
            for spot in facts.scopes_from(*scope).map(|(id, _)| (id, *name)).filter(|spot| round.contains_key(spot)) {
                add(&spot, self.reads.entry((*start, spot.0)).or_insert(Reaching::nothing(0)));
            }
        }
        branch.ways.iter_mut().flatten().for_each(|(spot, set)| add(spot, set));
        for spot in round.keys() {
            let mut start = self.at(spot);
            add(spot, &mut start);
            self.set(*spot, start);
        }
        self.loops.last_mut().into_iter().for_each(|around| around.reads.extend(&branch.reads));
        branch.ways
    }

    pub(super) fn enter(&mut self, kind: ScopeKind) {
        let branch = self.branch();
        // The body of a function runs at another time than the code around it.
        let around = (kind == ScopeKind::Function).then(|| take(&mut self.loops));
        self.is_dead &= around.is_none();
        self.scopes.push((branch, around));
    }

    /// Keeps what holds at the end of a scope. When it runs again, it has no names yet.
    pub(super) fn exit(&mut self, scope: ScopeId) {
        let Some((branch, around)) = self.scopes.pop() else { return };
        let is_dead = replace(&mut self.is_dead, false);
        let way = self.take_back(&branch).into_iter().flatten();
        let (own, others): (Vec<_>, Vec<_>) = way.partition(|(spot, _)| spot.0 == scope);
        self.ends.extend(own);
        if let Some(loops) = around {
            // What a loop binds it can bind again behind the function.
            self.defined.insert(scope, loops.first().map_or(branch.log, |outer| outer.log));
            self.loops = loops;
            return;
        }
        others.into_iter().for_each(|(spot, set)| self.set(spot, set));
        self.is_dead |= is_dead;
    }

    /// Works out what each name is when its scope has run, and says it of the names that others can take from the file.
    pub(super) fn finish(&mut self, facts: &mut FileFacts, bindings: &Bindings) {
        let file = Builder::module_scope();
        self.exit(file);
        for (spot, chain) in bindings {
            let bound: Vec<_> = self.ends.get(spot).into_iter().chain(self.elsewhere.get(spot)).collect();
            // `name: Type` says that there is one, and gives it no value.
            let is_note = bound.is_empty();
            let end = Reaching::join(bound);
            let is_public = spot.0 == file || facts.scopes[spot.0].kind == ScopeKind::Type;
            for binder in chain.iter().filter(|_| is_public) {
                // The parts of one thing stand beside each other.
                let is_part = matches!(binder, Binder::Decl(id) if facts.decls[id].flags.has(Flags::PART));
                let (standing, flag) = match (end.each.contains(&binder), end.is_open) {
                    _ if is_note => (Standing::Sole, Flags::default()),
                    (_, true) => (Standing::Shared, Flags::VARIANT | Flags::LOOSE),
                    (is_here, false) if is_here && end.each.len() == 1 || is_part => (Standing::Sole, Flags::default()),
                    (true, false) => (Standing::Shared, Flags::VARIANT),
                    (false, false) => (Standing::Replaced, Flags::REPLACED),
                };
                match binder {
                    Binder::Import(id) => {
                        facts.imports[id].standing = standing;
                        facts.imports[id].is_rebound |= end.is_open;
                    }
                    Binder::Decl(id) => facts.decls[id].flags |= flag,
                    Binder::Star(_) | Binder::MaybeStar(_) => {}
                }
            }
            self.ends.insert(*spot, end);
        }
        for (at, (spot, set)) in self.log.iter().enumerate() {
            count(Work::PartsCompared, 1);
            if self.ends.get(spot).is_some_and(|end| !set.is_part_of(end)) {
                self.replaced.insert(*spot, at);
            }
        }
    }

    /// What a name of a scope is for a bare name in the scope, or in a function inside of it. Nothing if the bare name
    /// asks further out.
    pub(super) fn seen(&self, spot: &Spot, kind: ScopeKind, at: u32, function: Option<ScopeId>) -> Option<Reaching> {
        let end = self.ends.get(spot)?.clone();
        let here = self.reads.get(&(at, spot.0));
        if let Some(function) = function {
            // It runs when the scope has run, but nobody proves that it did not run before.
            let was_other = here.is_some_and(|here| !here.is_part_of(&end));
            let is_replaced = self.replaced.get(spot).is_some_and(|last| *last >= self.defined[&function]);
            return Some(end.open_if(was_other || is_replaced));
        }
        let here = here.filter(|here| here.is_open || !here.each.is_empty()).map(|here| {
            let is_more = self.elsewhere.get(spot).is_some_and(|others| !others.is_part_of(here));
            here.clone().open_if(is_more || kind == ScopeKind::Type && here.can_lack)
        });
        // A class or the file asks further out until it has bound the name. Any other body has it from its start on.
        here.or((!matches!(kind, ScopeKind::Type | ScopeKind::Module)).then(|| Reaching::join([])))
    }
}

impl Builder<'_> {
    /// Says that a name is what was bound to it last. The rules of a language where that is so start with this.
    pub(crate) fn follow_order(&mut self) {
        self.flow.is_on = true;
        self.flow.enter(ScopeKind::Module);
    }

    /// Tells the flow that the code binds a name here.
    pub(super) fn follow(&mut self, spot: Spot, binder: Binder) {
        let flow = &mut self.flow;
        if let Some(held) = &mut flow.held {
            return held.push((spot, binder));
        }
        let set = Reaching { each: [binder].into(), is_open: false, can_lack: false, since: flow.log.len() + 1 };
        let mut inside = self.facts.scopes_from(self.scope).take_while(|(id, _)| *id != spot.0);
        if inside.any(|(_, each)| each.kind == ScopeKind::Function) {
            let all = Reaching::join(flow.elsewhere.get(&spot).into_iter().chain([&set]));
            flow.elsewhere.insert(spot, all);
        } else {
            flow.set(spot, set);
        }
    }

    /// Lets the names of the file mean what an import of all names brings along under them, if it does. It can bring those
    /// that `takes` says.
    pub(crate) fn bring_along(&mut self, star: ImportId, takes: impl Fn(&str) -> bool) {
        let is_taken = |spot: &Spot| spot.0 == Self::module_scope() && takes(self.facts.text(self.names[&spot.1]));
        let bound = self.flow.now.iter().filter(|(spot, _)| is_taken(spot));
        let bound: Vec<_> = bound.map(|(spot, set)| (*spot, set.clone())).collect();
        for (spot, set) in bound {
            let each = set.each.iter().copied().chain([Binder::Star(star)]).collect();
            self.flow.set(spot, Reaching { each, ..set });
        }
    }

    /// Keeps bindings back that count only later, because the text writes the name first: `name = value`. What this gives
    /// is for [`Self::held`].
    pub(crate) fn hold(&mut self) -> Option<Held> {
        self.flow.held.replace(Vec::new())
    }

    /// The bindings that were kept back since.
    pub(crate) fn held(&mut self, outer: Option<Held>) -> Held {
        replace(&mut self.flow.held, outer).unwrap_or_default()
    }

    pub(crate) fn release(&mut self, held: Held) {
        held.into_iter().for_each(|(spot, binder)| self.follow(spot, binder));
    }

    /// Starts with code that runs again and again.
    pub(crate) fn start_loop(&mut self) {
        let inside = self.flow.branch();
        self.flow.loops.push(inside);
    }

    /// Goes on with what follows a loop unless something breaks out of it, up to [`Self::leave_loop`].
    pub(crate) fn end_loop(&mut self, is_endless: bool) -> Branch {
        let ways = self.flow.end_loop(&self.facts);
        let branch = Branch { ways, ..self.flow.branch() };
        self.flow.is_dead |= is_endless;
        branch
    }

    pub(crate) fn leave_loop(&mut self, mut branch: Branch) {
        // The way without a break is the one that a reader is shown.
        let way = self.flow.take_back(&branch);
        branch.ways.splice(0..0, way);
        self.flow.join(branch, true);
    }
}
