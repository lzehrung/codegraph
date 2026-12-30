//! What the types of the library hold, and what their methods give back. Crates that take the place of the library keep its
//! names. A type of the project, also one named `Option`, has an identity of its own and cannot enter here.
use std::sync::LazyLock;

use super::*;
use crate::engine::facts::{Bound, List, Part};

/// What a type is for. The first three have a form of their own in [`Ty`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Holder {
    /// Leads to what it holds, whose members it has.
    Pointer,
    List,
    Map,
    Option,
    Result,
    /// Gives what it holds only through a call.
    Cell,
    /// What such a call gives: a pointer, whether or not somebody has to unwrap or to await it.
    Guard,
    Entry,
}

/// What a method gives back, by what its receiver holds.
#[derive(Clone, Copy, Debug)]
enum Gives {
    Same,
    /// The same, but nobody knows the error.
    Kept,
    Held,
    Error,
    Perhaps,
    Guard,
    List,
    Lists,
    /// Pairs with a number, with the key of a map, or with an element of the argument.
    Counted,
    Pairs,
    Zipped,
    Keys,
    Values,
    Entry,
    /// It holds then what a closure gives: that itself, what an option holds or what a list holds.
    Mapped,
    Filtered,
    Flat,
    /// What the closure gives.
    Result,
    /// Something that has no members of the project.
    Other,
}

type Table<Key, Value> = LazyLock<HashedMap<Key, Value>>;

static HOLDERS: Table<Name, Holder> = LazyLock::new(|| {
    let rows = [
        (Holder::Pointer, "Arc Box Cow Data Extension Form Json Lazy LazyCell LazyLock Path Pin Query Rc State"),
        (Holder::List, "BTreeSet BinaryHeap DoubleEndedIterator ExactSizeIterator HashSet IndexSet IntoIterator Iterator"),
        (Holder::List, "LinkedList SmallVec Stream Vec VecDeque"),
        (Holder::Map, "AHashMap BTreeMap DashMap FxHashMap HashMap IndexMap"),
        (Holder::Option, "Option"),
        (Holder::Result, "Result"),
        (Holder::Cell, "Cell Mutex OnceCell OnceLock RefCell RwLock Weak"),
        (Holder::Guard, "Future Guard"),
        (Holder::Entry, "Entry"),
    ];
    let named = |(holder, names): (Holder, &'static str)| names.split(' ').map(move |name| (Name::new(name), holder));
    rows.into_iter().flat_map(named).collect()
});

static METHODS: Table<(Holder, Name), Gives> = LazyLock::new(|| {
    use Holder::*;
    let rows = [
        (Pointer, Gives::Same, "as_mut as_ref clone deref deref_mut to_owned"),
        (List, Gives::Same, "as_mut as_mut_slice as_ref as_slice by_ref chain clone cloned collect copied cycle drain filter"),
        (List, Gives::Same, "fuse inspect into_iter into_vec iter iter_mut peekable rev skip skip_while split_off step_by"),
        (List, Gives::Same, "take take_while to_owned to_vec"),
        (List, Gives::Perhaps, "back back_mut find first first_mut front front_mut get get_mut last last_mut max max_by"),
        (List, Gives::Perhaps, "max_by_key min min_by min_by_key next next_back nth peek pop pop_back pop_front reduce rfind"),
        (List, Gives::Held, "remove swap_remove"),
        (List, Gives::Lists, "chunks chunks_exact chunks_mut windows"),
        (List, Gives::Counted, "enumerate"),
        (List, Gives::Zipped, "zip"),
        (List, Gives::Mapped, "map"),
        (List, Gives::Filtered, "filter_map"),
        (List, Gives::Flat, "flat_map"),
        (List, Gives::Other, "all any append capacity clear contains count dedup ends_with extend fold for_each insert is_empty"),
        (List, Gives::Other, "join len partition position product push push_back push_front reserve resize retain reverse"),
        (List, Gives::Other, "sort sort_by sort_by_key sort_unstable sort_unstable_by sort_unstable_by_key starts_with sum"),
        (List, Gives::Other, "swap truncate try_fold try_for_each"),
        (Map, Gives::Same, "as_mut as_ref clone to_owned"),
        (Map, Gives::Perhaps, "get get_mut insert remove"),
        (Map, Gives::Pairs, "drain into_iter iter iter_mut range"),
        (Map, Gives::Keys, "into_keys keys"),
        (Map, Gives::Values, "into_values values values_mut"),
        (Map, Gives::Entry, "entry"),
        (Map, Gives::Other, "append clear contains_key extend is_empty len retain"),
        (Entry, Gives::Same, "and_modify"),
        (Entry, Gives::Held, "or_default or_insert or_insert_with or_insert_with_key"),
        (Option, Gives::Same, "as_deref as_deref_mut as_mut as_ref clone cloned copied filter inspect or take replace"),
        (Option, Gives::Kept, "context ok_or ok_or_else or_else transpose with_context"),
        (Option, Gives::Held, "expect get_or_insert get_or_insert_with insert unwrap unwrap_or unwrap_or_default unwrap_or_else"),
        (Option, Gives::List, "into_iter iter iter_mut"),
        (Option, Gives::Mapped, "map"),
        (Option, Gives::Result, "and_then"),
        (Option, Gives::Other, "is_none is_none_or is_some is_some_and"),
        (Result, Gives::Same, "as_deref as_deref_mut as_mut as_ref clone cloned copied inspect inspect_err"),
        (Result, Gives::Kept, "context map_err ok or_else with_context"),
        (Result, Gives::Held, "expect unwrap unwrap_or unwrap_or_default unwrap_or_else"),
        (Result, Gives::Error, "expect_err unwrap_err"),
        (Result, Gives::Mapped, "map"),
        (Result, Gives::Result, "and_then"),
        (Result, Gives::Other, "is_err is_ok is_ok_and"),
        (Cell, Gives::Guard, "borrow borrow_mut get get_mut get_or_init into_inner load lock read replace take try_borrow"),
        (Cell, Gives::Guard, "try_borrow_mut try_lock try_read try_write write"),
        (Cell, Gives::Perhaps, "upgrade"),
        (Cell, Gives::Same, "clone"),
        (Cell, Gives::Other, "set store swap"),
        (Guard, Gives::Same, "map_err ok"),
        (Guard, Gives::Held, "expect unwrap unwrap_or_else"),
    ];
    let named = |(holder, gives, names): (Holder, Gives, &'static str)| {
        names.split(' ').map(move |name| ((holder, Name::new(name)), gives))
    };
    rows.into_iter().flat_map(named).collect()
});

fn holding<'g>(holder: Holder, held: &[Ty<'g>]) -> Ty<'g> {
    let at = |index: usize| held.get(index).cloned().unwrap_or(Ty::Unknown);
    let name = match holder {
        Holder::Pointer => return Ty::Pointer(Rc::new(at(0))),
        Holder::List => return Ty::Sequence(Rc::new(at(0))),
        Holder::Map => return Ty::Map(Rc::new(at(0)), Rc::new(at(1))),
        Holder::Option => "Option",
        Holder::Result => "Result",
        Holder::Cell => "Cell",
        Holder::Guard => "Guard",
        Holder::Entry => "Entry",
    };
    Ty::Applied(Rc::new(Ty::Outside(Origin::Named(Name::new(name)))), held.into())
}

/// A list that has a type at each place.
fn tuple<'g>(each: [Ty<'g>; 2]) -> Ty<'g> {
    Ty::Applied(Rc::new(Ty::Sequence(Rc::new(Ty::Unknown))), each.into())
}

fn is_tuple(of: &Ty) -> bool {
    matches!(of, Ty::Sequence(each) if matches!(**each, Ty::Unknown))
}

/// What a type is for, and what it holds.
fn held<'a, 'g>(ty: &'a Ty<'g>) -> Option<(Holder, &'a [Ty<'g>])> {
    match ty {
        Ty::Pointer(of) => Some((Holder::Pointer, std::slice::from_ref(of))),
        Ty::Sequence(of) => Some((Holder::List, std::slice::from_ref(of))),
        Ty::Map(..) => Some((Holder::Map, &[])),
        Ty::Applied(of, held) => match **of {
            Ty::Outside(Origin::Named(name)) => Some((*HOLDERS.get(&name)?, held)),
            _ => None,
        },
        _ => None,
    }
}

/// Aliases with their arguments in place: `type Shared<T> = Arc<Mutex<T>>`.
fn settled<'g>(ty: &Ty<'g>) -> Ty<'g> {
    match ty {
        Ty::TypeName(of) => settled(of),
        Ty::Applied(of, args) => match &**of {
            Ty::Applied(..) | Ty::Pointer(_) | Ty::Map(..) | Ty::TypeName(_) => settled(&of.with(args)),
            Ty::Sequence(_) if !is_tuple(of) => settled(&of.with(args)),
            _ => ty.clone(),
        },
        _ => ty.clone(),
    }
}

/// What stands behind a pointer, whose own names come first.
fn behind<'g>(ty: &Ty<'g>) -> Option<Ty<'g>> {
    match held(ty)? {
        (Holder::Pointer | Holder::Guard, [of, ..]) => Some(settled(of)),
        _ => None,
    }
}

impl<'g> Resolver<'g> {
    pub(super) fn rust_prelude(&self, name: Name) -> bool {
        const PRELUDE: &str = "Box DoubleEndedIterator ExactSizeIterator IntoIterator Iterator Option Result String Vec \
            alloc core std";
        static NAMES: LazyLock<HashedSet<Name>> = LazyLock::new(|| PRELUDE.split(' ').map(Name::new).collect());
        NAMES.contains(&name)
    }

    /// Whether a type with this name holds something, whichever crate it is from.
    pub(super) fn is_holder(&self, name: Name) -> bool {
        HOLDERS.contains_key(&name)
    }

    /// What a type leads to that can have a member of this name, and whether something points to it. Nothing if the
    /// library itself has a method of the name.
    pub(super) fn rust_leads(&self, ty: &Ty<'g>, name: Name) -> Option<(Ty<'g>, bool)> {
        let (mut ty, mut is_behind) = (settled(ty), false);
        loop {
            if held(&ty).is_some_and(|(holder, _)| METHODS.contains_key(&(holder, name))) {
                return None;
            }
            let Some(next) = behind(&ty) else { return Some((ty, is_behind)) };
            (ty, is_behind) = (next, true);
        }
    }

    /// The name under which the library knows what a term names.
    fn rust_known_as(&self, at: Written<'g>) -> Option<Name> {
        let Term::Name(id) = at.term() else { return None };
        let NameShape { name, bound, .. } = at.name(id);
        let import = match bound {
            Bound::Import(import) => Some(import),
            _ if at.is_own() => match self.facts.uses[id].lexical {
                Lexical::Import(import) => Some(import),
                _ => None,
            },
            _ => None,
        };
        match import.map(|import| at.import(import).1) {
            Some(ImportKind::Named(imported)) => Some(imported),
            _ => Some(name),
        }
    }

    pub(crate) fn rust_outside(&self, at: Written<'g>, id: UseId, receiver: Option<&Ty<'g>>, args: &[Ty<'g>]) -> Ty<'g> {
        // Whatever a path from outside leads to is from there. A member of a value can be anything.
        if args.is_empty() {
            let is_path = receiver.is_none() || matches!(at.name(id).usage, Usage::Type | Usage::Qualifier);
            return if is_path { Ty::Outside(Origin::Unread).type_name() } else { Ty::Unknown };
        }
        let Some(name) = self.rust_known_as(at) else { return Ty::Unknown };
        HOLDERS.get(&name).map_or(Ty::Unknown, |holder| match holder {
            Holder::Cell | Holder::Guard | Holder::Entry | Holder::Option | Holder::Result => {
                Ty::Applied(Rc::new(Ty::Outside(Origin::Named(name))), args.into())
            }
            _ => holding(*holder, args),
        })
    }

    pub(crate) fn rust_part(&self, _: Written<'g>, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let ty = settled(ty);
        if let Ty::PerBuild(types) = &ty {
            return self.per_build(types.iter().map(|ty| self.rust_element(ty, part)).collect());
        }
        self.rust_element(&ty, part)
    }

    fn rust_element(&self, ty: &Ty<'g>, part: Part) -> Ty<'g> {
        let nth = |index: usize, held: &[Ty<'g>]| held.get(index).cloned().unwrap_or(Ty::Unknown);
        match (ty, part) {
            (Ty::Applied(of, each), Part::Nth(at)) if is_tuple(of) => return nth(at as usize, each),
            (Ty::Map(key, value), Part::Each) => return tuple([key.as_ref().clone(), value.as_ref().clone()]),
            (Ty::Sequence(of), Part::Each | Part::Value) => return of.as_ref().clone(),
            (Ty::Map(_, value), Part::Value) => return value.as_ref().clone(),
            _ => {}
        }
        match (held(ty), part) {
            (Some((Holder::Option | Holder::Guard, held)), Part::Nth(0) | Part::Each) => nth(0, held),
            (Some((Holder::Result, held)), Part::Nth(at)) => nth(at as usize, held),
            (Some((Holder::Result, held)), Part::Each) => nth(0, held),
            (Some((Holder::Pointer | Holder::Guard, [of, ..])), _) => {
                let inner = self.rust_element(&settled(of), part);
                // `State(app): State<App>` takes what the pointer leads to.
                if matches!((&inner, part), (Ty::Unknown, Part::Nth(0))) { of.clone() } else { inner }
            }
            (None, Part::Nth(at)) if ty.clone().unapplied().thing().is_some() => {
                let slot = self.rust_member(ty, Name::new(&at.to_string()), Usage::Read, None);
                self.type_of(slot)
            }
            _ => Ty::Unknown,
        }
    }

    pub(crate) fn rust_call(&self, at: Written<'g>, callee: TermId, args: List) -> Option<Ty<'g>> {
        let (called, given) = match at.at(callee).term() {
            Term::Applied { base, args } => (at.at(base), at.list(args).next()),
            _ => (at.at(callee), None),
        };
        let Term::Name(id) = called.term() else { return None };
        let name = called.name(id);
        let is = |names: &str| names.split(' ').any(|each| Name::new(each) == name.name);
        let first = || at.list(args).next().map_or(Ty::Unknown, |value| self.eval_value(value));
        let owner = |of: TermId| if let Term::Dispatch(owner, _) = at.at(of).term() { owner } else { of };
        let Some(of) = name.of.map(|of| at.at(owner(of))) else {
            // A variant of the project can have one of these names.
            let of_result = |held: &[Ty<'g>]| Some(holding(Holder::Result, held));
            return match () {
                _ if !is("Some Ok Err") || self.meaning(called, id).is_found() => None,
                _ if is("Some") => Some(holding(Holder::Option, &[first()])),
                _ if is("Ok") => of_result(&[first()]),
                _ => of_result(&[Ty::Unknown, first()]),
            };
        };
        let of_type = self.eval(of);
        if let Ty::TypeName(ty) = &of_type {
            if matches!(**ty, Ty::Outside(_)) {
                if let Some(given) = given.filter(|_| is("from_reader from_slice from_str from_value")) {
                    return Some(holding(Holder::Guard, &[self.eval_value(given)]));
                }
                let holder = HOLDERS.get(&self.rust_known_as(of)?)?;
                return match () {
                    _ if is("clone") => Some(first()),
                    _ if is("from new pin") && args.range().len() == 1 => Some(holding(*holder, &[first()])),
                    _ => None,
                };
            }
            // What a derive or a trait from outside makes of a type of the project.
            let is_made = is("clone default from parse from_str try_from try_parse")
                && ty.as_ref().clone().unapplied().thing().is_some();
            if !is_made || self.meaning(called, id).is_found() { return None; }
            let made = ty.as_ref().clone();
            return Some(if is("clone default from parse") { made } else { holding(Holder::Result, &[made]) });
        }
        let mut ty = settled(&of_type);
        loop {
            if let Some((holder, held)) = held(&ty) {
                if let Some(gives) = METHODS.get(&(holder, name.name)) {
                    let given = given.map(|given| self.eval_value(given));
                    return Some(self.rust_given(&ty, holder, held, *gives, given, at.list(args).next()));
                }
            }
            let Some(next) = behind(&ty) else { break };
            ty = next;
        }
        if let Some(given) = given.filter(|_| is("parse downcast_ref downcast")) {
            return Some(holding(Holder::Guard, &[self.eval_value(given)]));
        }
        let is_copy = is("clone to_owned") && ty.clone().unapplied().thing().is_some();
        (is_copy && !self.meaning(called, id).is_found()).then_some(ty)
    }

    /// What a method of the library gives. `given` is a type that the call names, `value` its first argument.
    fn rust_given(
        &self,
        ty: &Ty<'g>,
        holder: Holder,
        held: &[Ty<'g>],
        gives: Gives,
        given: Option<Ty<'g>>,
        value: Option<Written<'g>>,
    ) -> Ty<'g> {
        let nth = |index: usize| held.get(index).cloned().unwrap_or(Ty::Unknown);
        let (key, only) = match ty {
            Ty::Map(key, value) => (key.as_ref().clone(), value.as_ref().clone()),
            _ => (Ty::Unknown, nth(0)),
        };
        // What the function gives that the method is handed.
        let result = || match value.map(|value| self.eval(value)) {
            Some(Ty::Function(place, id, _)) => self.results(place, id),
            _ => Ty::Unknown,
        };
        match gives {
            // `collect::<HashMap<_, _>>()` says itself what it gives.
            Gives::Same if matches!(given, Some(Ty::Map(..) | Ty::Applied(..))) => given.unwrap(),
            Gives::Same => ty.clone(),
            Gives::Kept => holding(holder, &[only]),
            Gives::Held => only,
            Gives::Error => nth(1),
            Gives::Perhaps => holding(Holder::Option, &[only]),
            Gives::Guard => holding(Holder::Guard, &[only]),
            Gives::List | Gives::Values => holding(Holder::List, &[only]),
            Gives::Lists => holding(Holder::List, &[ty.clone()]),
            Gives::Counted => holding(Holder::List, &[tuple([Ty::Plain, only])]),
            Gives::Pairs => holding(Holder::List, &[tuple([key, only])]),
            Gives::Zipped => {
                let other = value.map_or(Ty::Unknown, |value| self.rust_element(&settled(&self.eval_value(value)), Part::Each));
                holding(Holder::List, &[tuple([only, other])])
            }
            Gives::Keys => holding(Holder::List, &[key]),
            Gives::Entry => holding(Holder::Entry, &[only]),
            Gives::Mapped => holding(holder, &[result(), nth(1)]),
            Gives::Filtered | Gives::Flat => holding(holder, &[self.rust_element(&settled(&result()), Part::Each)]),
            Gives::Result => result(),
            Gives::Other => Ty::Plain,
        }
    }
}
