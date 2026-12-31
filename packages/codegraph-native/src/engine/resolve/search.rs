//! The search for what a name means, one for every language.
//!
//! It goes from the inside out: the open scopes around the name, what its file binds it to, what lies beyond the file. A
//! language only says what each of these places has ([`Said`]). What stays open on the way goes along with the answer, so no
//! rule of a language has to remember it.

use super::*;
use crate::engine::facts::{Bound, Scope};
use crate::engine::tables::Candidates;

/// A name, and who asks for it.
#[derive(Clone, Copy)]
pub(crate) struct Ask {
    pub file: FileId,
    /// The use, if it stands in the file that is resolved. Its call and its scope decide more.
    pub id: Option<UseId>,
    pub name: Name,
    pub usage: Usage,
    /// What kind of scope around the name is asked, and nothing for what stands before a dot.
    pub scope: Option<ScopeKind>,
}

/// What one place says about a name.
#[must_use]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Said {
    /// It was read as a whole and has nothing of the name.
    No,
    /// It certainly has this, so nothing further out counts. It can be several, or one of several.
    Here(Resolution),
    /// It has this or nothing, as with a list that is worked out at run time. What stands further out can be meant as well.
    Perhaps(Resolution),
    /// The language or its platform has it here, by a list that names it.
    Given,
    /// It has not, but something is missing that could. That is the reason if nobody else has the name.
    Missed(Reason),
    /// A type or a module from outside can have it here. The reason says more if nobody else has the name.
    Outside(Option<Reason>),
    /// Something that nobody could read can have it here, and that can be any declaration of the project.
    Unread(Reason),
}

/// For a rule that still works out the answer for all places at once.
impl From<Resolution> for Said {
    fn from(found: Resolution) -> Self {
        match found {
            Resolution::External => Self::Given,
            Resolution::Unresolved(why @ Reason::MayBeHidden) => Self::Outside(Some(why)),
            Resolution::Unresolved(why) if found.is_missing() => Self::Missed(why),
            Resolution::Unresolved(why) => Self::Unread(why),
            found => Self::Here(found),
        }
    }
}

impl Said {
    /// What two places of one rank leave open together. Neither of them has something of the project.
    fn or(self, other: Self) -> Self {
        let rank = |said: &Self| match said {
            Self::Given => 4,
            Self::Unread(_) => 3,
            Self::Outside(_) => 2,
            Self::Missed(_) => 1,
            _ => 0,
        };
        let (more, less) = if rank(&other) > rank(&self) { (other, self) } else { (self, other) };
        match (more, less) {
            (Self::Outside(None), Self::Outside(why)) => Self::Outside(why),
            (Self::Outside(None), Self::Missed(why)) => Self::Outside(Some(why)),
            _ => more,
        }
    }
}

/// What the places have said so far, from the inside out.
#[derive(Default)]
struct Heard {
    /// What the one has said at which the search ended.
    end: Option<Said>,
    /// What nearer ones have or have not.
    perhaps: Vec<Resolution>,
    /// Whether a nearer one can have the name from outside the project.
    is_hidden: bool,
    /// Why nobody has it, if somebody could.
    why: Option<Reason>,
}

impl<'g> Resolver<'g> {
    /// What a bare name of this file means.
    pub(super) fn bare(&self, id: UseId, name: Name) -> Resolution {
        let Use { usage, lexical, opened, .. } = self.facts.uses[id];
        if self.is_elsewhere(id) {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        let bound = || match lexical {
            Lexical::Local(decl) => Some(self.declared(decl)),
            Lexical::Import(import) => Some(self.bound(Binder::Import(import), usage)),
            Lexical::Unsure if self.reader.is_trusting => Some(self.despite_words(id, name)),
            Lexical::Unsure => Some(Resolution::Unresolved(Reason::Unsupported)),
            Lexical::Among(among) => Some(self.among(id, among, name, usage)),
            Lexical::Free => None,
        };
        // Most names stand in no open scope, and their file says what they are.
        let known = if opened.is_none() { bound() } else { None };
        if let Some(found) = known.filter(|found| found.is_found()) {
            return self.picked(id, found);
        }
        let ask = Ask { file: self.file, id: Some(id), name, usage, scope: None };
        let heard = self.search(self.own(TermId::new(0)), id, &ask, || known.or_else(bound));
        let found = self.picked(id, self.answer(self.together(&heard), self.rules.undeclared.alone));
        if heard.is_hidden && !self.is_proven(id, found) {
            self.unless_hidden(found)
        } else {
            found
        }
    }

    /// Whether the function around a call declares something in another build that the call runs there. It is nearer than what
    /// the name means in this one.
    fn is_elsewhere(&self, id: UseId) -> bool {
        let Use { name, scope, usage, lexical, .. } = self.facts.uses[id];
        if self.facts.elsewhere.is_empty() || self.reader.is_trusting || !matches!(usage, Usage::Call(_)) {
            return false;
        }
        let bound = if let Lexical::Local(decl) = lexical { Some(self.facts.decls[decl].scope) } else { None };
        // What a type declares there, other files know as well.
        let is_nearer = |(at, each): &(ScopeId, &Scope)| Some(*at) != bound && each.kind != ScopeKind::Type;
        self.facts.scopes_from(scope).take_while(is_nearer).any(|(at, _)| self.facts.is_elsewhere(at, name))
    }

    /// What a name inside a term means, in whichever file it stands.
    pub(super) fn meaning(&self, at: Written<'g>, id: UseId) -> Resolution {
        if at.is_own() {
            return self.resolve(id);
        }
        let NameShape { name, of, usage, bound } = at.name(id);
        if let Some(of) = of {
            return self.member(&self.eval(at.at(of)), name, usage, at.file());
        }
        if matches!(bound, Bound::Inside | Bound::Parameter(_)) {
            return Resolution::Unresolved(Reason::Unsupported);
        }
        let ask = Ask { file: at.file(), id: None, name, usage, scope: None };
        let heard = self.search(at, id, &ask, || match bound {
            Bound::Here(stable) => Some(Resolution::Target(Symbol { file: at.file(), stable })),
            Bound::Import(import) => Some((self.rules.imported)(self, at, import, usage)),
            _ => None,
        });
        let found = self.answer(self.together(&heard), self.rules.undeclared.alone);
        if heard.is_hidden {
            self.unless_hidden(found)
        } else {
            found
        }
    }

    /// What a name means at the top of a file, as other files see it.
    pub(super) fn at_top(&self, file: FileId, name: Name, usage: Usage) -> Resolution {
        let ask = Ask { file, id: None, name, usage, scope: None };
        self.answer(self.nearest(self.beyond(&ask)), self.rules.undeclared.alone)
    }

    /// What a use behind a dot means if it has this name.
    pub(super) fn behind_dot(&self, id: UseId, of: TermId, name: Name) -> Resolution {
        let Use { usage, scope, .. } = self.facts.uses[id];
        let receiver = self.seen_from(scope, self.eval(self.own(of)));
        let said = self.has(&Ask { file: self.file, id: Some(id), name, usage, scope: None }, &receiver);
        let found = self.answer(said, self.rules.undeclared.behind_dot);
        if usage == Usage::Perhaps {
            self.perhaps(found)
        } else {
            found
        }
    }

    /// The member of a receiver, as code in the file `from` writes it.
    pub(super) fn member(&self, receiver: &Ty<'g>, name: Name, usage: Usage, from: FileId) -> Resolution {
        let said = self.has(&Ask { file: from, id: None, name, usage, scope: None }, receiver);
        self.answer(said, self.rules.undeclared.behind_dot)
    }

    /// What a type has under a name.
    fn has(&self, ask: &Ask, ty: &Ty<'g>) -> Said {
        count(Work::PlacesAsked, 1);
        match ((self.rules.has)(self, ask, ty), ty) {
            // Nobody can say of a type that nobody knows that it has nothing.
            (Said::No, Ty::Unknown) => Said::Unread(Reason::UnknownReceiver),
            (Said::No, Ty::Outside(_)) => Said::Outside(None),
            (said, _) => said,
        }
    }

    /// What the places say that a file does not bind a name to.
    fn beyond<'a>(&'a self, ask: &'a Ask) -> impl Iterator<Item = Said> + use<'a, 'g> {
        self.rules.beyond.iter().map(move |place| {
            count(Work::PlacesAsked, 1);
            place(self, ask)
        })
    }

    /// Asks the scopes around a name, then what its file binds it to, or else what lies beyond the file.
    fn search(&self, at: Written<'g>, id: UseId, ask: &Ask, bound: impl FnOnce() -> Option<Resolution>) -> Heard {
        let mut heard = Heard::default();
        let around = at.openings(id).map(|(kind, opening)| self.scope_has(at, kind, opening, ask));
        if self.hear_all(&mut heard, around) {
            return heard;
        }
        match bound() {
            Some(found) => self.hear(&mut heard, found.into()),
            None => self.hear_all(&mut heard, self.beyond(ask)),
        };
        heard
    }

    /// What an open scope around a name has under it.
    fn scope_has(&self, at: Written<'g>, kind: ScopeKind, opening: Opening, ask: &Ask) -> Said {
        let (ty, term) = match opening {
            Opening::MembersOf(term) => (self.eval(at.at(term)), at.at(term).term()),
            Opening::Globs(first) if at.is_own() => {
                return (self.rules.brought)(self, first, ask.name, ask.usage).map_or(Said::No, Said::Here);
            }
            Opening::ReceiverOfArgument { call, argument } => match self.receiver_of_argument(call, argument) {
                Some(ty) => (ty, Term::Unknown),
                None => return Said::No,
            },
            Opening::Unsaid | Opening::Globs(_) => (Ty::Unknown, Term::Unknown),
        };
        // A namespace can have the name of a class or an enum, and sees no members. The body of an enum sees nothing else.
        // A block that has its names from elsewhere has whatever is there.
        let is_space = kind == ScopeKind::Namespace;
        let is_free = kind == ScopeKind::Function || matches!(term, Term::Space(_));
        let is_name = |flags: Flags| flags.has(Flags::MEMBER) != is_space || flags.has(Flags::EXTENSION);
        let is_seen = |found| is_free || self.item_behind(found).is_none_or(|item| is_name(item.flags.shared));
        let said = match self.has(&Ask { scope: Some(kind), ..*ask }, &ty) {
            Said::Here(found) if !is_seen(found) => Said::No,
            said => said,
        };
        // Other files can have parts of the same body, and nothing says which of them run in one program.
        let (Said::No | Said::Missed(_), Term::This { class, .. }) = (said, term) else { return said };
        if class & GLOBAL_PATH == 0 {
            return said;
        }
        let all = ThingKey::new(UnitId::global(), at.file(), class);
        let parts = ask.usage.meaning(self.rules).each().flat_map(|one| self.reader.members(all, one, ask.name).found);
        let parts: Vec<_> = parts.filter(|part| is_name(part.flags.shared)).map(|part| part.symbol).collect();
        if parts.is_empty() {
            return said;
        }
        Said::Here(self.at_most(parts.into_iter(), Reason::SeveralMembers))
    }

    /// What a place says to somebody who wants to know what is likely: a thing that can be there is, and a thing that
    /// nobody has read is not.
    fn as_likely(&self, said: Said) -> Said {
        match said {
            Said::Perhaps(found) if self.reader.is_trusting => Said::Here(found),
            Said::Unread(_) if self.reader.is_trusting => Said::No,
            said => said,
        }
    }

    /// Takes note of what the next place says. The search ends if nothing further out can count.
    fn hear(&self, heard: &mut Heard, said: Said) -> bool {
        match self.as_likely(said) {
            Said::No => {}
            Said::Missed(why) => heard.why = Some(why),
            Said::Outside(why) => {
                heard.is_hidden = true;
                heard.why = why.or(heard.why);
            }
            Said::Perhaps(found) => heard.perhaps.push(found),
            said => heard.end = Some(said),
        }
        heard.end.is_some()
    }

    fn hear_all(&self, heard: &mut Heard, mut places: impl Iterator<Item = Said>) -> bool {
        places.any(|said| self.hear(heard, said))
    }

    /// What all these places say, apart from the doubt whether a nearer one has the name from outside.
    fn together(&self, heard: &Heard) -> Said {
        let one_of = |last: Option<Resolution>| {
            let all: Vec<_> = heard.perhaps.iter().copied().chain(last).collect();
            self.one_of_these(&all, Reason::SeveralMembers)
        };
        let is_sure = heard.perhaps.is_empty();
        match heard.end {
            Some(Said::Here(found)) if !is_sure => Said::Here(one_of(Some(found))),
            Some(Said::Given) if !is_sure => Said::Here(self.unless_hidden(one_of(None))),
            Some(end) => end,
            None if !is_sure => Said::Perhaps(one_of(None)),
            None if heard.is_hidden => Said::Outside(heard.why),
            None => heard.why.map_or(Said::No, Said::Missed),
        }
    }

    /// What a place says that declares these under the name.
    pub(super) fn said(&self, known: &Candidates) -> Said {
        match self.thing(&known.found, Reason::SeveralMembers) {
            Some(found) => Said::Here(found),
            None if known.is_open => Said::Unread(Reason::Unsupported),
            None => Said::No,
        }
    }

    /// What some places say together of which the first that certainly has the name counts.
    pub(super) fn nearest(&self, places: impl Iterator<Item = Said>) -> Said {
        let mut heard = Heard::default();
        self.hear_all(&mut heard, places);
        match self.together(&heard) {
            Said::Here(found) if heard.is_hidden => Said::Here(self.unless_hidden(found)),
            Said::Perhaps(found) if heard.is_hidden => Said::Perhaps(self.unless_hidden(found)),
            said => said,
        }
    }

    /// What some places of one rank say together about a type or a value. Two of one name would not compile, so the one
    /// that has it is certain whatever the others say. Functions can overload each other over all of these places, so
    /// their candidates have to stand in one list before anybody chooses.
    pub(super) fn equals(&self, places: impl Iterator<Item = Said>) -> Said {
        let (mut here, mut perhaps, mut rest) = (Vec::new(), Vec::new(), Said::No);
        for said in places {
            match self.as_likely(said) {
                Said::Here(found) => here.push(found),
                Said::Perhaps(found) => perhaps.push(found),
                said => rest = rest.or(said),
            }
        }
        match rest {
            _ if !here.is_empty() => Said::Here(self.one_of_these(&here, Reason::MayBeHidden)),
            Said::Given | Said::Unread(_) => rest,
            _ if !perhaps.is_empty() => Said::Perhaps(self.one_of_these(&perhaps, Reason::SeveralMembers)),
            _ => rest,
        }
    }

    /// The answer for whoever asked, from what all places say together.
    pub(super) fn answer(&self, said: Said, undeclared: Resolution) -> Resolution {
        match said {
            Said::No => undeclared,
            Said::Here(found) | Said::Perhaps(found @ Resolution::OneOf(_)) => found,
            Said::Perhaps(found) => self.perhaps(found),
            Said::Given | Said::Outside(None) => Resolution::External,
            Said::Missed(why) | Said::Outside(Some(why)) | Said::Unread(why) => Resolution::Unresolved(why),
        }
    }

    /// One of some things, and nobody knows which.
    fn one_of_these(&self, all: &[Resolution], reason: Reason) -> Resolution {
        if all.iter().all(|each| *each == all[0]) {
            return all[0];
        }
        let mut targets = Vec::new();
        for found in all {
            let own = match self.as_shared(*found) {
                Resolution::OneOf(set) => self.sets.borrow()[set as usize].targets.to_vec(),
                found => self.parted(std::iter::once(found)).0,
            };
            for target in own {
                if !targets.contains(&target) {
                    targets.push(target);
                }
            }
        }
        let rest = Some(Resolution::Ambiguous(reason));
        Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false }))
    }

    /// The result for what means `found` if it is a use of the name. Nobody works out whether it is, but it can be nothing
    /// else of that name.
    pub(super) fn perhaps(&self, found: Resolution) -> Resolution {
        if self.reader.is_trusting {
            return found;
        }
        let only = match self.as_shared(found) {
            Resolution::Target(symbol) => Target::Declaration(symbol),
            Resolution::Module(Module::File(file)) => Target::File(file),
            Resolution::External | Resolution::Ambiguous(_) | Resolution::Unresolved(_) => return found,
            _ => return Resolution::Unresolved(Reason::SeveralMembers),
        };
        let rest = Some(Resolution::Ambiguous(Reason::Unsupported));
        Resolution::OneOf(self.set(Set { targets: [only].into(), rest, is_one: false }))
    }

    /// The result for what means `found` unless something nearer has the name that nobody here can see.
    pub(super) fn unless_hidden(&self, found: Resolution) -> Resolution {
        let (targets, _) = self.parted(std::iter::once(self.as_shared(found)));
        if targets.is_empty() || self.reader.is_trusting {
            return found;
        }
        let rest = Some(Resolution::Ambiguous(Reason::MayBeHidden));
        Resolution::OneOf(self.set(Set { targets: targets.into(), rest, is_one: false }))
    }

    /// Whether a name means what was found although a nearer type can have it from outside.
    fn is_proven(&self, id: UseId, found: Resolution) -> bool {
        // What the head of a type declares counts before anything that the type could have from outside.
        let is_of_head = |decl: DeclId| self.facts.scopes[self.facts.decls[decl].scope].kind == ScopeKind::Head;
        matches!(found, Resolution::Local(decl) if is_of_head(decl)) || self.is_confirmed(id, found)
    }

    /// Whether the member that code asks of a name is one that the type `found` has. Only by chance something else has both
    /// names. That goes for no value: an exception has a `Message.Length` too.
    pub(super) fn is_confirmed(&self, id: UseId, found: Resolution) -> bool {
        if self.item_behind(found).is_some_and(|item| !is_type(item.kind) && item.kind != DeclKind::Namespace) {
            return false;
        }
        let has = |each: &Use| self.member(&self.type_of(found), self.facts.name(each.name), each.usage, self.file);
        self.behind(id).is_some_and(|each| has(each).is_found())
    }

    /// The name behind the dot that follows a name.
    pub(super) fn behind(&self, id: UseId) -> Option<&'g Use> {
        let is_of_name = |each: &&Use| {
            let Place::Member(of) = each.place else { return false };
            let of = if let Term::Applied { base, .. } = self.facts.terms[of] { base } else { of };
            self.facts.terms[of] == Term::Name(id)
        };
        // Only the type arguments stand between the two.
        const NEAR: usize = 16;
        self.facts.uses.as_slice().iter().skip(id.index() + 1).take(NEAR).find(is_of_name)
    }

    /// What a name means if no word is one more declaration of it that nobody knows here.
    pub(super) fn despite_words(&self, id: UseId, name: Name) -> Resolution {
        let usage = self.facts.uses[id].usage;
        let ask = Ask { file: self.file, id: Some(id), name, usage, scope: None };
        let beyond = || self.answer(self.nearest(self.beyond(&ask)), self.rules.undeclared.alone);
        bound_around(self.facts, id).map_or_else(beyond, |decl| self.declared(decl))
    }
}

/// For a test that lets places say whatever it likes: the targets of the answer, and what the name means if it is none of
/// them.
#[cfg(test)]
pub(crate) fn said_together(
    now: &crate::engine::generation::Generation,
    places: &[Said],
    is_equal: bool,
    is_trusting: bool,
) -> (Vec<Target>, Option<Resolution>) {
    let file = now.listed()[0];
    let mut reader = now.reader();
    reader.is_trusting = is_trusting;
    let resolver = Resolver::new(file, now.facts(file).unwrap(), reader);
    let places = places.iter().copied();
    let said = if is_equal { resolver.equals(places) } else { resolver.nearest(places) };
    match resolver.answer(said, Resolution::NotAReference) {
        Resolution::OneOf(set) => {
            let Set { targets, rest, .. } = resolver.sets.borrow()[set as usize].clone();
            (targets.into(), rest)
        }
        found => {
            let (targets, others) = resolver.parted(std::iter::once(found));
            (targets, others.first().copied())
        }
    }
}
