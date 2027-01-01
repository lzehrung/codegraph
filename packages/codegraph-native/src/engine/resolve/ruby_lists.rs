//! What a list, a hash or a relation of Rails holds, and what their methods give and hand to a block. Whoever has a list can
//! put something else into it, so all of this is only likely.
//!
//! A list is `Ty::Applied` of the class with what it holds. The class `<<` stands for what the code puts into a variable,
//! which says nothing as long as no list is written into it as well.

use std::sync::LazyLock;

use super::collections::Gives;
use super::ruby_values::Runs;
use super::*;
use crate::engine::facts::Part;
use crate::engine::name::HashedMap;

/// What the methods of a list give. Each of them hands its block the values one by one.
static OF_LISTS: LazyLock<HashedMap<Name, Gives>> = LazyLock::new(|| {
    let table = [
        (Gives::All, "append compact compact! concat distinct drop drop_while each each_with_index filter filter! find_all find_each \
            includes joins limit merge not offset order preload push reject reject! reorder reverse reverse_each rotate select \
            select! shuffle sort sort! sort_by sort_by! take_while to_a uniq uniq! unshift values where"),
        (Gives::One, "at build create create! delete_at detect dig fetch find find_by find_by! first last max max_by min min_by \
            new pop sample shift sole take"),
        (Gives::Results, "collect filter_map flat_map map"),
        (Gives::Other, "all? any? count delete_if each_slice each_value each_with_object find_index group_by index index_by \
            index_with none? one? partition reduce inject sum tally_by to_h to_set transform_values"),
    ];
    table.iter().flat_map(|(gives, names)| names.split_whitespace().map(|name| (Name::new(name), *gives))).collect()
});

/// What the class of a model gives: a list of its values, or one of them.
static OF_MODELS: LazyLock<HashedMap<Name, Gives>> = LazyLock::new(|| {
    let table = [
        (Gives::All, "all distinct includes joins limit none not order preload unscoped where"),
        (Gives::One, "create create! find find_by find_by! find_or_create_by find_or_create_by! find_or_initialize_by first last sole \
            take"),
    ];
    table.iter().flat_map(|(gives, names)| names.split_whitespace().map(|name| (Name::new(name), *gives))).collect()
});

/// The class of a list, and what it holds if anybody knows.
fn as_list<'t, 'g>(ty: &'t Ty<'g>) -> Option<(Name, Option<&'t Ty<'g>>)> {
    let class = |ty: &Ty| match ty {
        Ty::Outside(Origin::Named(name)) if ["Array", "Hash", "Relation", "<<"].map(Name::new).contains(name) => Some(*name),
        _ => None,
    };
    match ty {
        Ty::Applied(of, held) => Some((class(of)?, held.first())),
        _ => Some((class(ty)?, None)),
    }
}

/// Whether both are lists of one class, or one of them only says what the code puts into a list.
pub(super) fn are_lists(left: &Ty, right: &Ty) -> bool {
    let any = Name::new("<<");
    matches!((as_list(left), as_list(right)), (Some((left, _)), Some((right, _))) if left == right || left == any || right == any)
}

pub(super) fn is_only_filled(ty: &Ty) -> bool {
    as_list(ty).is_some_and(|(class, _)| class == Name::new("<<"))
}

fn list_of<'g>(class: Name, held: Ty<'g>) -> Ty<'g> {
    Ty::Applied(Rc::new(Ty::Outside(Origin::Named(class))), Rc::from([held]))
}

impl<'g> Resolver<'g> {
    /// `Array` with what stands in it.
    pub(super) fn ruby_list(&self, class: Ty<'g>, held: Vec<Ty<'g>>) -> Ty<'g> {
        match class {
            Ty::Outside(Origin::Named(class)) => list_of(class, self.ruby_choice(held)),
            other => other,
        }
    }

    pub(super) fn ruby_joined(&self, left: &Ty<'g>, right: &Ty<'g>) -> Ty<'g> {
        let (Some((one, left)), Some((other, right))) = (as_list(left), as_list(right)) else { return Ty::Unknown };
        let class = if one == Name::new("<<") { other } else { one };
        let held: Vec<_> = left.into_iter().chain(right).cloned().collect();
        if held.is_empty() { Ty::Outside(Origin::Named(class)) } else { list_of(class, self.ruby_choice(held)) }
    }

    fn only_likely(&self, ty: Ty<'g>) -> Ty<'g> {
        self.ruby_choice(vec![ty, Ty::Unknown])
    }

    /// One of the values that a list holds, or the list again.
    pub(super) fn ruby_part(&self, of: &Ty<'g>, part: Part) -> Ty<'g> {
        let ways = if let Ty::PerBuild(ways) = of { &ways[..] } else { std::slice::from_ref(of) };
        match ways.iter().find_map(|way| Some((way, as_list(way)?.1?))) {
            Some((list, _)) if part == Part::Each => self.only_likely(list.clone()),
            Some((_, held)) => self.only_likely(held.clone()),
            None => Ty::Unknown,
        }
    }

    /// What a method hands to its block at a place.
    pub(super) fn ruby_handed(&self, callee: Written<'g>, at: u32, by: Option<Runs<'_, 'g>>) -> Ty<'g> {
        let Term::Name(id) = callee.term() else { return Ty::Unknown };
        let NameShape { name, of: Some(of), .. } = callee.name(id) else { return Ty::Unknown };
        let is = |names: &[&str]| names.iter().any(|each| Name::new(each) == name);
        let receiver = self.ruby_seen(callee.at(of), by);
        // A method of the project hands on whatever it likes.
        if receiver.thing().is_some() && !self.ruby_methods(self.meaning(callee, id)).0.is_empty() {
            return Ty::Unknown;
        }
        if at == 0 && is(&["tap", "then", "yield_self"]) {
            return receiver;
        }
        let ways = if let Ty::PerBuild(ways) = &receiver { &ways[..] } else { std::slice::from_ref(&receiver) };
        let Some((class, Some(held))) = ways.iter().find_map(as_list) else { return Ty::Unknown };
        let wanted = match () {
            _ if !OF_LISTS.contains_key(&name) => return Ty::Unknown,
            _ if is(&["each_value"]) => 0,
            _ if class == Name::new("Hash") && is(&["each_with_index", "each_with_object"]) => return Ty::Unknown,
            _ if class == Name::new("Hash") || is(&["inject", "reduce"]) => 1,
            () => 0,
        };
        if at == wanted { self.only_likely(held.clone()) } else { Ty::Unknown }
    }

    /// What a method of a list gives, or one of the class of a model, for what the block gives.
    pub(super) fn ruby_of_table(&self, name: Name, usage: Usage, receiver: &Ty<'g>, block: Option<Ty<'g>>) -> Option<Ty<'g>> {
        if let Ty::TypeName(class) = receiver {
            let held = class.as_ref().clone();
            return match OF_MODELS.get(&name)? {
                Gives::All => Some(self.only_likely(list_of(Name::new("Relation"), held))),
                _ => Some(self.only_likely(held)),
            };
        }
        let ways = if let Ty::PerBuild(ways) = receiver { &ways[..] } else { std::slice::from_ref(receiver) };
        let (list, (class, held)) = ways.iter().find_map(|way| Some((way, as_list(way)?)))?;
        // `rows.first(3)` gives a list.
        let has_count = matches!(usage, Usage::Call(Some(1..)));
        let is_some = ["first", "last", "max", "min", "pop", "sample", "shift", "take"].iter().any(|each| Name::new(each) == name);
        Some(match OF_LISTS.get(&name)? {
            Gives::All if name == Name::new("values") => self.only_likely(list_of(Name::new("Array"), held?.clone())),
            Gives::All => self.only_likely(list.clone()),
            Gives::One if is_some && has_count && class != Name::new("Relation") => self.only_likely(list.clone()),
            Gives::One => self.only_likely(held?.clone()),
            Gives::Results => {
                let given = block?;
                let held = if name == Name::new("flat_map") { self.ruby_part(&given, Part::Value) } else { given };
                self.only_likely(list_of(Name::new("Array"), held))
            }
            _ => return None,
        })
    }

    /// The method that a list has under a name: one that the project adds to `Array`, or for a relation one of the class.
    pub(super) fn ruby_of_list(&self, ask: &Ask, list: &Ty<'g>) -> Said {
        let Some((class, held)) = as_list(list) else { return Said::No };
        let model = held.filter(|_| class == Name::new("Relation"));
        match model.map(|held| self.ruby_in(ask, &held.clone().type_name())) {
            Some(Said::Here(found) | Said::Perhaps(found)) => Said::Perhaps(found),
            // The class that includes the module can have it.
            _ if model.and_then(Ty::thing).is_some_and(|(_, symbol)| self.ruby_is_mixin(symbol)) => Said::Unread(Reason::MayBeHidden),
            _ => self.ruby_of_core(ask, class),
        }
    }
}
