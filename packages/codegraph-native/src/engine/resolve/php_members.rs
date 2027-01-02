//! What an object or a class of PHP has under a name.
//!
//! The class itself counts first, then the traits that it takes, then the class that it extends, then what its interfaces
//! ask for. Each of these can be one that nobody here has read. Then nobody knows what stands behind it either.

use super::*;
use crate::engine::facts::flags::php as marks;
use crate::engine::facts::php::Room;
use crate::engine::facts::{below, BaseKind, DeclKind, Term, Typing};
use crate::engine::tables::FoundBase;

/// More classes above one than anybody writes.
const MOST_ABOVE: usize = 64;

/// The class whose code asks.
#[derive(Clone, Copy)]
struct Asking {
    name: Name,
    /// The same as a word that no rule took has it. In a class, that can be one more member.
    word: Option<Name>,
    class: Option<ThingKey>,
    /// The class that takes the trait which is asked. What is private there belongs to this class.
    takes: Option<ThingKey>,
}

impl<'g> Resolver<'g> {
    /// What stands behind `->` or `::`.
    pub(crate) fn php_has(&self, ask: &Ask, of: &Ty<'g>) -> Said {
        let (ty, is_object) = if let Ty::TypeName(ty) = of { (ty.as_ref(), false) } else { (of, true) };
        let Some((class, symbol)) = ty.thing() else { return Said::Unread(Reason::UnknownReceiver) };
        let class_around = ask.id.and_then(|id| self.php_class_around(id));
        let word = ask.id.map(|id| self.php_word(id));
        let asking = Asking { name: ask.name, word, class: class_around, takes: None };
        let key = (class, asking.name, asking.class, is_object);
        if let Some(known) = self.memory.php.members.borrow().get(&key) {
            return *known;
        }
        let member = || match self.php_member(class, asking, &mut Vec::new()) {
            Said::No if class_around == Some(class) => self.php_taker_has((class, symbol), asking),
            Said::No => Said::Missed(Reason::NoSuchMember),
            said => said,
        };
        let is_open = matches!(ty, Ty::Named { kind: DeclKind::Interface, .. });
        let said = match asking.class.filter(|_| is_object).and_then(|around| self.php_hidden(class, around, asking, is_open)) {
            Some((own, true)) => Said::Here(own),
            // Mostly it is what the written type says.
            Some(_) if self.reader.is_trusting => member(),
            Some((own, false)) => match member() {
                Said::Here(found) | Said::Perhaps(found) => {
                    let both = [own, found].into_iter().filter_map(|one| self.item_behind(one));
                    Said::Here(self.at_most(both.map(|item| item.symbol), Reason::SeveralMembers))
                }
                Said::Missed(_) => Said::Perhaps(own),
                said => said,
            },
            None => member(),
        };
        self.memory.php.members.borrow_mut().insert(key, said);
        said
    }

    /// What the classes that take a trait have for its code: `$this->name`. Nobody knows for which of them it runs, so they have
    /// to agree.
    fn php_taker_has(&self, code: (ThingKey, Option<Symbol>), asking: Asking) -> Said {
        let (mut takers, mut next) = (vec![code], 0);
        while let Some(&(taker, symbol)) = takers.get(next).filter(|_| takers.len() <= MOST_ABOVE) {
            next += 1;
            let item = symbol.and_then(|symbol| self.item_of(symbol)).filter(|item| marks::is_trait(item.flags));
            let Some(row) = item.and_then(|item| self.type_key(self.file, below(item.name))) else { continue };
            for base in self.bases(row) {
                let Term::Dispatch(above, below) = base.written.term() else { continue };
                let [above, below] = [above, below].map(|of| self.eval_value(base.written.at(of)).thing());
                // Two files can declare one trait.
                let is_it = above.is_some_and(|(above, _)| above == taker);
                takers.extend(below.filter(|found| is_it && !takers.contains(found)));
            }
        }
        let each = takers[..next].iter().map(|&(taker, _)| {
            self.php_member(taker, Asking { class: Some(taker), ..asking }, &mut Vec::new())
        });
        match self.equals(each.filter(|said| *said != Said::No)) {
            Said::Here(found) | Said::Perhaps(found) if next == takers.len() => Said::Perhaps(found),
            _ => Said::Missed(Reason::NoSuchMember),
        }
    }

    /// A private member of the class whose code asks. It comes before whatever a class below has under the name, if the object
    /// is one of those: `$below->read()`. No such rule holds for `::`. The second part is whether the object certainly is one.
    fn php_hidden(&self, class: ThingKey, around: ThingKey, asking: Asking, is_open: bool) -> Option<(Resolution, bool)> {
        if class == around {
            return None;
        }
        let asking = Asking { class: Some(around), takes: None, ..asking };
        let has = |class: ThingKey| match self.php_declared_in(class, asking) {
            Said::No => self.php_taken(class, &self.bases(class), asking, &mut Vec::new()),
            said => said,
        };
        let own = match has(around) {
            Said::Here(found) | Said::Perhaps(found) => found,
            _ => return None,
        };
        if !self.item_behind(own).is_some_and(|item| item.flags.has(Flags::PRIVATE)) {
            return None;
        }
        if is_open {
            return Some((own, false));
        }
        let mut at = class;
        for _ in 0..MOST_ABOVE {
            let bases = self.bases(at);
            let extended = bases.iter().find(|base| base.kind == BaseKind::Extends)?;
            let Some((above, _)) = self.eval_value(extended.written).thing() else { return Some((own, false)) };
            at = above;
            if at == around {
                return Some((own, true));
            }
            // The code of a trait runs for each class that takes it, and nobody knows for which one it does here.
            if [Said::Here(own), Said::Perhaps(own)].contains(&has(at)) {
                return Some((own, false));
            }
        }
        None
    }

    /// The name of a member without what its room adds to it.
    fn php_word(&self, id: UseId) -> Name {
        let text = self.facts.text(self.facts.uses[id].name);
        let is_property = self.facts.name(self.facts.uses[id].name) == Name::new(&Room::Variable.member(text));
        let sign = if is_property && !text.starts_with('$') { "$" } else { "" };
        Name::new(&format!("{sign}{}", text.to_ascii_lowercase()))
    }

    fn php_class_around(&self, id: UseId) -> Option<ThingKey> {
        let mut around = self.facts.scopes_from(self.facts.uses[id].scope);
        let (_, class) = around.find(|(_, scope)| scope.kind == ScopeKind::Type)?;
        self.type_key(self.file, class.container)
    }

    /// `seen` are the classes that somebody has asked already: an interface can be reached on several ways.
    fn php_member(&self, class: ThingKey, asking: Asking, seen: &mut Vec<ThingKey>) -> Said {
        if seen.contains(&class) {
            return Said::No;
        }
        if seen.len() == MOST_ABOVE {
            return Said::Unread(Reason::Unsupported);
        }
        seen.push(class);
        let own = self.php_declared_in(class, asking);
        if own != Said::No {
            return own;
        }
        let bases = self.bases(class);
        let of_kind = |kind: BaseKind| bases.iter().filter(move |base| base.kind == kind);
        let taken = self.php_taken(class, &bases, asking, seen);
        let is_asked_for = |said: &Said| {
            matches!(said, Said::Here(found) | Said::Perhaps(found)
                if self.item_behind(*found).is_some_and(|item| item.flags.has(Flags::SIGNATURE)))
        };
        if taken != Said::No && !is_asked_for(&taken) {
            return taken;
        }
        let asking = Asking { takes: None, ..asking };
        let extended = self.php_peers(of_kind(BaseKind::Extends), asking, seen);
        if extended != Said::No {
            return extended;
        }
        // A trait can ask for a method as an interface does.
        if taken != Said::No {
            return taken;
        }
        self.php_peers(of_kind(BaseKind::Implements), asking, seen)
    }

    /// What the body of a class says.
    fn php_declared_in(&self, class: ThingKey, asking: Asking) -> Said {
        let mut own = self.reader.members(class, Meaning::VALUE, asking.name);
        if own.found.iter().any(|each| !each.flags.has(Flags::ALIAS)) {
            own.found.retain(|each| !each.flags.has(Flags::ALIAS));
        }
        let is_word = |word| self.reader.members(class, Meaning::VALUE, word).is_open;
        match own.found[..] {
            [] if own.is_open || asking.word.is_some_and(is_word) => Said::Unread(Reason::Unsupported),
            [] => Said::No,
            [other, ..] if other.flags.has(Flags::ALIAS) => self.php_adapted(other, asking.name),
            // Only the class itself sees what is private, whatever it is called on.
            [only] if only.flags.has(Flags::PRIVATE) && ![Some(class), asking.takes].contains(&asking.class) => {
                Said::Unread(Reason::NoSuchMember)
            }
            // A parameter of the constructor can declare a property, and nothing else can have the name then.
            _ => self.said(&own),
        }
    }

    /// What a class has from the traits that it takes.
    fn php_taken(&self, class: ThingKey, bases: &[FoundBase<'g>], asking: Asking, seen: &mut Vec<ThingKey>) -> Said {
        let traits = bases.iter().filter(|base| base.kind == BaseKind::Embeds);
        let asking = Asking { takes: asking.takes.or(Some(class)), ..asking };
        self.php_peers(traits, asking, seen)
    }

    /// The method of a trait that a class chooses: `Sized::go insteadof Named`. `Sized::go as run` is another name for it, as
    /// an import can give one.
    fn php_adapted(&self, other: Found, name: Name) -> Said {
        let item = self.item_of(other.symbol);
        let of = item.and_then(|item| match item.typing {
            Typing::Written(term) => Some(item.written(term)),
            _ => None,
        });
        match of.map(|of| (of, of.term())) {
            Some((of, Term::Name(id))) => match self.meaning(of, id) {
                Resolution::Unresolved(why) => Said::Unread(why),
                found if self.item_behind(found).is_some_and(|item| item.name == name) => Said::Here(found),
                _ => Said::Here(self.found(&other)),
            },
            _ => Said::Unread(Reason::SeveralMembers),
        }
    }

    /// Whether what somebody said is a method with a body.
    fn php_runs(&self, said: &Said) -> bool {
        let Said::Here(found) = said else { return false };
        let item = self.item_behind(*found);
        item.is_some_and(|item| item.kind == DeclKind::Function && !item.flags.has(Flags::SIGNATURE))
    }

    /// What some classes of one rank have together.
    fn php_peers<'b>(
        &self,
        bases: impl Iterator<Item = &'b FoundBase<'g>>,
        asking: Asking,
        seen: &mut Vec<ThingKey>,
    ) -> Said
    where
        'g: 'b,
    {
        let each = bases.map(|base| match self.eval_value(base.written).thing() {
            Some((class, _)) => self.php_member(class, asking, seen),
            None => Said::Unread(Reason::MissingModule),
        });
        let each: Vec<_> = each.filter(|said| *said != Said::No).collect();
        match each[..] {
            [] => Said::No,
            [only] => only,
            _ => {
                let missing = Said::Unread(Reason::MissingModule);
                let mut read = each.iter().filter(|said| **said != missing);
                match (each.contains(&missing), read.next(), read.next()) {
                    (false, ..) => self.equals(each.into_iter()),
                    // PHP does not take two bodies of one name, so the trait that nobody has read has none.
                    (true, Some(only), None) if self.php_runs(only) => *only,
                    _ => missing,
                }
            }
        }
    }
}
