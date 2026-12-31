//! What two languages that the engine does not read yet would say about names: C++ and Ruby. Neither walks over the scopes
//! around a name or keeps a doubt, because the search does. `tests/trial.rs` reads small programs with these rules.

use super::*;
use crate::engine::facts::{name_in, ROOT_PATH};
use crate::engine::tables::FoundBase;

pub(crate) type Place = fn(&Resolver, &Ask) -> Said;

const UNKNOWN: Said = Said::Unread(Reason::UnknownReceiver);
const TOO_FAR: Said = Said::Unread(Reason::TooFar);

fn is_bare(r: &Resolver, ask: &Ask) -> bool {
    ask.id.is_some_and(|id| r.facts.uses[id].place == super::Place::Bare)
}

fn top(r: &Resolver) -> ThingKey {
    ThingKey::new(r.unit, r.file, ROOT_PATH)
}

/// What a type, a namespace or the top of the program declares itself, in any file. The parts of a namespace are one
/// thing, and before `::` stands one of them or a type.
fn own(r: &Resolver, ask: &Ask, key: ThingKey) -> Said {
    let is_before = ask.usage == Usage::Qualifier;
    let meaning = if is_before { Meaning::TYPE } else { ask.usage.meaning(r.rules) };
    let named = || match key == top(r) {
        true => r.reader.names(r.unit, meaning, ask.name),
        false => r.reader.members(key, meaning, ask.name),
    };
    match r.reader.namespace(key, ask.name).filter(|_| is_before) {
        Some(space) => Said::Here(Resolution::Target(space)),
        None => r.said(&named()),
    }
}

/// What a type or a namespace has its other names from. The name in such a clause only knows the clauses before it.
fn others<'g>(r: &Resolver<'g>, ask: &Ask, key: ThingKey) -> Vec<FoundBase<'g>> {
    let mut all = r.bases(key);
    let is_asked =
        |base: &FoundBase| base.written.is_own() && ask.id.is_some_and(|id| base.written.term() == Term::Name(id));
    all.truncate(all.iter().position(is_asked).unwrap_or(all.len()));
    all
}

/// A type or a namespace of C++, in whichever files its parts stand, then all of its bases, or what `using namespace`
/// opens in it.
pub(crate) fn cpp_has<'g>(r: &Resolver<'g>, ask: &Ask, of: &Ty<'g>) -> Said {
    let of = of.clone().value().unapplied();
    let Some((key, _)) = of.thing() else {
        // Nobody looks into a base that a parameter of the template stands for, unless the code writes `this->`.
        let is_passed = matches!(of, Ty::Parameter { .. }) && is_bare(r, ask);
        return if is_passed { Said::No } else { UNKNOWN };
    };
    match own(r, ask, key) {
        Said::No => cpp_opened(r, ask, key),
        said => said,
    }
}

fn cpp_opened(r: &Resolver, ask: &Ask, key: ThingKey) -> Said {
    let others = others(r, ask, key);
    r.equals(others.iter().map(|base| r.bounded(TOO_FAR, || cpp_has(r, ask, &r.eval_value(base.written)))))
}

pub(crate) const CPP_BEYOND: &[Place] = &[|r, ask| own(r, ask, top(r)), |r, ask| cpp_opened(r, ask, top(r))];

/// The functions in the namespaces of the arguments stand beside those that a bare call finds, unless that is a member.
pub(crate) fn cpp_picked(r: &Resolver, id: UseId, found: Resolution) -> Resolution {
    let is_member = r.item_behind(found).is_some_and(|item| item.flags.has(Flags::MEMBER));
    let args = r.facts.terms.iter().find_map(|(_, term)| match *term {
        Term::Call { callee, args } if name_in(r.facts, callee) == Some(id) => Some(args),
        _ => None,
    });
    let Some(args) = args.filter(|_| !is_member && r.facts.uses[id].place == super::Place::Bare) else { return found };
    let (name, usage) = (r.name_of(id), r.facts.uses[id].usage);
    let ask = Ask { file: r.file, id: Some(id), name, usage, scope: None };
    let beside = r.own(TermId::new(0)).list(args).filter_map(|arg| {
        let item = r.eval_value(arg).unapplied().thing().and_then(|(_, symbol)| r.item_of(symbol?))?;
        Some(own(r, &ask, ThingKey::new(r.unit, item.symbol.file, item.container)))
    });
    let found_by_scope = std::iter::once(found.into());
    r.answer(r.equals(found_by_scope.chain(beside)), found)
}

/// The type around a name whose object is `self` there.
fn innermost(r: &Resolver, ask: &Ask) -> Option<ThingKey> {
    let scope = r.facts.uses[ask.id?].scope;
    let (_, class) = r.facts.scopes_from(scope).find(|(_, each)| each.kind == ScopeKind::Type)?;
    r.class_key(r.file, class.container)
}

/// A type of Ruby, then what it includes, the last first, then what it extends.
fn above(r: &Resolver, ask: &Ask, key: ThingKey) -> Said {
    let mut others = others(r, ask, key);
    others.reverse();
    others.sort_by_key(|base| base.kind == BaseKind::Extends);
    let others = others.iter().map(|base| match r.eval_value(base.written).unapplied().thing() {
        Some((key, _)) => r.bounded(TOO_FAR, || above(r, ask, key)),
        None => UNKNOWN,
    });
    r.nearest(std::iter::once_with(|| own(r, ask, key)).chain(others))
}

fn is_constant(r: &Resolver, ask: &Ask) -> bool {
    ask.usage.meaning(r.rules) == Meaning::TYPE
}

pub(crate) fn ruby_has<'g>(r: &Resolver<'g>, ask: &Ask, of: &Ty<'g>) -> Said {
    let Some((key, _)) = of.clone().value().unapplied().thing() else { return UNKNOWN };
    match () {
        _ if !is_bare(r, ask) => above(r, ask, key),
        // A type around a constant only gives what it declares itself.
        _ if is_constant(r, ask) => own(r, ask, key),
        // A method belongs to `self`, which is no type further out.
        _ if innermost(r, ask) == Some(key) => above(r, ask, key),
        _ => Said::No,
    }
}

pub(crate) const RUBY_BEYOND: &[Place] = &[
    // The types above the innermost one come behind all types around a constant.
    |r, ask| innermost(r, ask).filter(|_| is_constant(r, ask)).map_or(Said::No, |key| above(r, ask, key)),
    |r, ask| own(r, ask, top(r)),
    // `method_missing` can hand a call that nobody takes to anything.
    |r, ask| {
        let caught = Ask { name: Name::new("method_missing"), ..*ask };
        let is_caught = |key| !is_constant(r, ask) && above(r, &caught, key) != Said::No;
        if innermost(r, ask).is_some_and(is_caught) {
            Said::Unread(Reason::Unsupported)
        } else {
            Said::No
        }
    },
];
