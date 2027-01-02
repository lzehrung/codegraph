//! What an object or a class of PHP has under a name.
//!
//! The class itself counts first, then the traits that it takes, then the class that it extends, then what its interfaces
//! ask for. Each of these can be one that nobody here has read. Then nobody knows what stands behind it either.

use super::*;
use crate::engine::facts::php::Room;
use crate::engine::facts::{BaseKind, DeclKind, Term, Typing};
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
        let ty = if let Ty::TypeName(ty) = of { ty.as_ref() } else { of };
        let Some((class, _)) = ty.thing() else { return Said::Unread(Reason::UnknownReceiver) };
        let class_around = ask.id.and_then(|id| self.php_class_around(id));
        let word = ask.id.map(|id| self.php_word(id));
        let asking = Asking { name: ask.name, word, class: class_around, takes: None };
        let key = (class, asking.name, asking.class);
        if let Some(known) = self.memory.php.members.borrow().get(&key) {
            return *known;
        }
        let said = match self.php_member(class, asking, &mut Vec::new()) {
            Said::No => Said::Missed(Reason::NoSuchMember),
            said => said,
        };
        self.memory.php.members.borrow_mut().insert(key, said);
        said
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
        let mut own = self.reader.members(class, Meaning::VALUE, asking.name);
        if own.found.iter().any(|each| !each.flags.has(Flags::ALIAS)) {
            own.found.retain(|each| !each.flags.has(Flags::ALIAS));
        }
        match own.found[..] {
            [] => {
                let is_word = |word| self.reader.members(class, Meaning::VALUE, word).is_open;
                if own.is_open || asking.word.is_some_and(is_word) {
                    return Said::Unread(Reason::Unsupported);
                }
            }
            [other, ..] if other.flags.has(Flags::ALIAS) => return self.php_adapted(other),
            // Only the class itself sees what is private, whatever it is called on.
            [only] if only.flags.has(Flags::PRIVATE) && ![Some(class), asking.takes].contains(&asking.class) => {
                return Said::Unread(Reason::NoSuchMember);
            }
            // A parameter of the constructor can declare a property, and nothing else can have the name then.
            _ => return self.said(&own),
        }
        let bases = self.bases(class);
        let of_kind = |kind: BaseKind| bases.iter().filter(move |base| base.kind == kind);
        let taken = self.php_peers(of_kind(BaseKind::Embeds), Asking { takes: asking.takes.or(Some(class)), ..asking }, seen);
        let is_asked_for = |said: &Said| {
            matches!(said, Said::Here(found) | Said::Perhaps(found)
                if self.item_behind(*found).is_some_and(|item| item.flags.has(Flags::SIGNATURE)))
        };
        match taken {
            Said::No => {}
            // Each class has a property of its own, which others that take the trait do not share.
            Said::Here(found) if self.item_behind(found).is_some_and(|item| item.kind != DeclKind::Function) => {
                return Said::Perhaps(found);
            }
            _ if is_asked_for(&taken) => {}
            _ => return taken,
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

    /// The method of a trait that a class has under a name that it chooses: `Sized::go as run`.
    fn php_adapted(&self, other: Found) -> Said {
        let item = self.item_of(other.symbol);
        let of = item.and_then(|item| match item.typing {
            Typing::Written(term) => Some(item.written(term)),
            _ => None,
        });
        match of.map(|of| (of, of.term())) {
            Some((of, Term::Name(id))) => match self.meaning(of, id) {
                Resolution::Unresolved(why) => Said::Unread(why),
                found => Said::Perhaps(found),
            },
            _ => Said::Unread(Reason::SeveralMembers),
        }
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
            _ if each.contains(&Said::Unread(Reason::MissingModule)) => Said::Unread(Reason::MissingModule),
            _ => self.equals(each.into_iter()),
        }
    }
}
