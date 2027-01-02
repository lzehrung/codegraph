//! What a name means in SQL: the object that the files before this one have left under it.
//!
//! Files of one folder with numbers run one after the other. Files without a number run after them, and nothing says in
//! which order. Every folder with numbers is a database of its own.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use super::*;
use crate::engine::facts::flags::sql as marks;
use crate::engine::facts::sql::{object_path, temporary, usual_places, ANY, WRITES_USUAL};
use crate::engine::facts::{Bound, DeclKind, List, NameId, Typing, ROOT_PATH};
use crate::engine::tables::{Found as Row, Item, ThingKey};

/// Whether a use says that its file depends on another one. A column says nothing that its table has not said, unless a
/// third file has added it.
pub(crate) fn depends(facts: &FileFacts, results: &FileResults, id: UseId, decl: &Decl) -> bool {
    let (Place::Key(of) | Place::KeyOrName(of)) = facts.uses[id].place else { return true };
    let Resolution::Target(symbol) = results.of(id) else { return true };
    let is_there = |table: UseId| matches!(results.of(table), Resolution::Target(table) if table.file == symbol.file);
    !decl.flags.has(Flags::MEMBER) || !names_behind(facts, of, MAX_NAMES).any(is_there)
}

/// The uses that stand for the tables behind a term.
fn names_behind(facts: &FileFacts, of: TermId, most: usize) -> Box<dyn Iterator<Item = UseId> + '_> {
    match facts.terms[of] {
        _ if most == 0 => Box::new(std::iter::empty()),
        Term::Name(id) => Box::new(std::iter::once(id)),
        Term::Union(list) | Term::OneOf(list) => {
            Box::new(facts.list(list).iter().flat_map(move |each| names_behind(facts, *each, most - 1)))
        }
        Term::Either(one, other) => {
            Box::new(names_behind(facts, one, most - 1).chain(names_behind(facts, other, most - 1)))
        }
        _ => Box::new(std::iter::empty()),
    }
}

/// Names of a table that leads to another name are followed this often.
const MAX_NAMES: usize = 32;

/// What is kept while one file is resolved.
#[derive(Default)]
pub(crate) struct Memory {
    /// Whether some file writes `dbo` or `main`, which can be what others leave out.
    has_usual: std::cell::OnceCell<bool>,
    /// The names between quotes that have capitals, with the same names in lower case.
    lower: std::cell::OnceCell<HashMap<NameId, NameId>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Changes the database, in the order of the numbers.
    Up,
    /// Takes back what the file with the same number does, and runs in the opposite order.
    Down,
    /// Has no number.
    Rest,
}

/// When a file runs.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Moment<'p> {
    /// The folder of the files that run in one order.
    folder: &'p str,
    name: &'p str,
    phase: Phase,
    /// The file makes what it asks for if nothing has the name yet. So only what has run before it counts.
    makes_it: bool,
}

fn has_number(name: &str) -> bool {
    let name = name.strip_prefix(['V', 'U', 'v', 'u']).unwrap_or(name);
    name.starts_with(|first: char| first.is_ascii_digit())
}

impl<'p> Moment<'p> {
    pub(crate) fn of(path: &'p str) -> Self {
        let (mut folder, mut name) = path.rsplit_once('/').unwrap_or(("", path));
        // `20240101_orders/up.sql` has its number in the folder.
        let above = folder.rsplit_once('/').unwrap_or(("", folder));
        if !has_number(name) && has_number(above.1) {
            (folder, name) = (above.0, &path[path.len() - name.len() - 1 - above.1.len()..]);
        }
        // `2_orders.down.sql` and `2-orders-down.sql`, but not `2_rollback_orders.sql`.
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        let last = stem.rsplit(['.', '_', '-', '/']).next();
        let phase = match () {
            () if !has_number(name) => Phase::Rest,
            () if matches!(last, Some("down" | "undo" | "rollback")) || name.starts_with(['U', 'u']) => Phase::Down,
            () => Phase::Up,
        };
        Self { folder, name, phase, makes_it: false }
    }

    /// Nothing for two files whose order nobody knows.
    fn compare(&self, other: &Self) -> Option<Ordering> {
        match (self.phase, other.phase) {
            (Phase::Rest, Phase::Rest) => None,
            (Phase::Up, Phase::Rest) => Some(Ordering::Less),
            (Phase::Rest, Phase::Up) => Some(Ordering::Greater),
            (Phase::Rest, _) | (_, Phase::Rest) => None,
            _ if self.folder != other.folder => None,
            (Phase::Up, Phase::Down) => Some(Ordering::Less),
            (Phase::Down, Phase::Up) => Some(Ordering::Greater),
            (Phase::Up, _) => Some(by_number(self.name, other.name)),
            (Phase::Down, _) => Some(by_number(other.name, self.name)),
        }
    }
}

/// Compares names with their numbers as numbers: `2_a` comes before `10_a`.
fn by_number(one: &str, other: &str) -> Ordering {
    let (mut one, mut other) = (one, other);
    loop {
        let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
        let (left, right) = (digits(one), digits(other));
        if left > 0 && right > 0 {
            let number = |text: &'_ str, end: usize| text[..end].trim_start_matches('0').to_string();
            let (a, b) = (number(one, left), number(other, right));
            match a.len().cmp(&b.len()).then(a.cmp(&b)) {
                Ordering::Equal => (one, other) = (&one[left..], &other[right..]),
                found => return found,
            }
            continue;
        }
        match (one.chars().next(), other.chars().next()) {
            (Some(a), Some(b)) if a == b => (one, other) = (&one[a.len_utf8()..], &other[b.len_utf8()..]),
            (a, b) => return a.cmp(&b),
        }
    }
}

/// Whether a file without a number is what the migrations in a folder below it start from: `schema.sql` beside them.
fn is_start(moment: &Moment, folder: &str) -> bool {
    moment.phase == Phase::Rest && folder.strip_prefix(moment.folder).is_some_and(|rest| rest.starts_with('/'))
}

/// By folder, then in the order of their run. What has no order follows its path. A file that says that a name is gone, and
/// makes something of the name all the same, makes it later.
pub(crate) fn in_order(reader: &Reader, mut rows: Vec<Row>) -> Vec<Row> {
    let path = |row: &Row| reader.path_of(row.symbol.file);
    rows.sort_by(|left, right| {
        let (one, other) = (Moment::of(path(left)), Moment::of(path(right)));
        let apart = (one.phase == Phase::Rest, one.folder).cmp(&(other.phase == Phase::Rest, other.folder));
        let in_time = apart.then_with(|| one.compare(&other).unwrap_or(Ordering::Equal));
        let is_gone = |row: &Row| marks::gone(row.flags);
        in_time.then_with(|| path(left).cmp(path(right))).then_with(|| is_gone(right).cmp(&is_gone(left)))
    });
    rows
}

/// Whether two files run one after the other on the same database.
pub(crate) fn is_in_sequence(reader: &Reader, one: FileId, other: FileId) -> bool {
    one == other
        || Moment::of(reader.path_of(one))
            .compare(&Moment::of(reader.path_of(other)))
            .is_some_and(|_| Moment::of(reader.path_of(one)).folder == Moment::of(reader.path_of(other)).folder)
}

/// What files have left under a name.
#[derive(Default)]
struct Left {
    /// The one that has it. Nobody doubts it if there is no other.
    each: Vec<Row>,
    is_doubted: bool,
    /// The last of them has ended it.
    is_gone: bool,
}

impl Left {
    /// Takes the next file in order.
    fn take(&mut self, row: Row) {
        let (flags, is_soft) = (row.flags, marks::soft(row.flags));
        if marks::gone(flags) {
            *self = Self { is_gone: true, ..Self::default() };
        } else if marks::doubted(flags) {
            self.is_doubted = true;
        } else if !is_soft || self.each.is_empty() {
            *self = Self { each: vec![row], is_doubted: is_soft && self.is_doubted, is_gone: false };
        }
    }
}

impl<'g> Resolver<'g> {
    /// What a name means that the statements around it in its own file do not explain.
    pub(crate) fn sql_key(&self, id: UseId, name: Name, of: TermId) -> Resolution {
        let each = &self.facts.uses[id];
        let own = if let Lexical::Local(decl) = each.lexical { Some(self.declared(decl)) } else { None };
        let at = Moment { makes_it: own.is_some(), ..Moment::of(self.reader.path_of(self.file)) };
        let unknown = Resolution::Unresolved(Reason::UnknownName);
        let found = match self.facts.terms[of] {
            Term::Cast(same) => match self.facts.terms[same] {
                Term::Name(same) => self.resolve(same),
                _ => unknown,
            },
            Term::Union(levels) => self.sql_member(id, name, levels, at, own),
            Term::Either(column, row) if matches!(self.facts.terms[column], Term::Name(_)) => {
                self.sql_row(column, row, own)
            }
            Term::Unknown => own.unwrap_or(Resolution::Unresolved(Reason::Unsupported)),
            Term::Call { callee, .. } => self.sql_parameter(callee, name),
            // What `u` in `u.id` leads to, as far as another reader can tell.
            Term::Either(word, places) if matches!(self.facts.terms[word], Term::BuiltIn(_)) => {
                let Term::BuiltIn(word) = self.facts.terms[word] else { return unknown };
                match self.sql_object(self.own(places), self.facts.name(word), None, at, self.file) {
                    Said::Here(found) | Said::Perhaps(found) => found,
                    _ => unknown,
                }
            }
            _ => {
                let arity = if let Usage::Call(count) = each.usage { count } else { None };
                let mut said = self.sql_object(self.own(of), name, arity, at, self.file);
                // Something has happened to the name that nobody follows, or a temporary table hides it for a while.
                let is_doubted =
                    matches!(self.facts.terms[of], Term::Either(_, why) if self.facts.terms[why] == Term::Unknown);
                let is_temporary =
                    matches!(each.lexical, Lexical::Local(own) if self.facts.decls[own].container == temporary());
                said = match said {
                    Said::Here(found) if own.is_some() && (is_doubted || is_temporary) => Said::Perhaps(found),
                    Said::No if own.is_none() && is_doubted => self.sql_elsewhere(name, self.file),
                    said => said,
                };
                let text = self.facts.text(each.name).to_lowercase();
                // Every table is a type as well.
                if matches!(said, Said::No) && name == Name::new(&format!("type.{text}")) {
                    said = self.sql_object(self.own(of), Name::new(&format!("table.{text}")), arity, at, self.file);
                }
                // A word that no rule has read can be one more version of a function, or the only thing of the name.
                match self.beside_own(said, own, arity.is_some()) {
                    Resolution::External if is_doubted || self.has_word(id) => {
                        Resolution::Unresolved(Reason::Unsupported)
                    }
                    found if arity.is_some() && self.has_word(id) => self.perhaps(found),
                    found => found,
                }
            }
        };
        let found = if own.is_none() && !found.is_found() {
            self.sql_in_lower_case(id, of, at).unwrap_or(found)
        } else {
            found
        };
        match found {
            // Nobody has read the statement as a whole, so the name can still mean something.
            found if each.usage == Usage::Perhaps && (found.is_missing() || found == Resolution::External) => {
                Resolution::Unresolved(Reason::Unsupported)
            }
            // All that could have the name has been read, so it means nothing in the project, unless the word means a row.
            found if found.is_missing() && each.usage != Usage::Qualifier => Resolution::External,
            Resolution::External if each.usage == Usage::Qualifier => Resolution::Unresolved(Reason::UnknownReceiver),
            Resolution::OneOf(_) => found,
            found if each.usage == Usage::Perhaps => self.perhaps(found),
            found => found,
        }
    }

    /// What a name between quotes means to SQLite, which does not look at its capitals. PostgreSQL finds nothing.
    fn sql_in_lower_case(&self, id: UseId, of: TermId, at: Moment) -> Option<Resolution> {
        let each = &self.facts.uses[id];
        let lower = self.memory.sql.lower.get_or_init(|| self.facts.use_names.iter().copied().collect());
        let lower = self.facts.name(*lower.get(&each.name)?);
        let found = match self.facts.terms[of] {
            Term::Union(levels) => self.sql_member(id, lower, levels, at, None),
            Term::Space(_) | Term::OneOf(_) | Term::Either(..) | Term::Map(..) => {
                let arity = if let Usage::Call(count) = each.usage { count } else { None };
                match self.sql_object(self.own(of), lower, arity, at, self.file) {
                    Said::Here(found) | Said::Perhaps(found) => found,
                    _ => return None,
                }
            }
            _ => return None,
        };
        match found {
            Resolution::OneOf(_) => Some(found),
            _ => found.is_found().then(|| self.perhaps(found)),
        }
    }

    /// The declarations that only have the name if nobody looks at capitals.
    fn sql_cased(&self, rows: impl IntoIterator<Item = Row>) -> Option<Resolution> {
        let meant = |row: Row| {
            let item = self.reader.item(row.symbol)?;
            let Typing::Value(from) = item.typing else { return None };
            let Term::Space(stable) = item.written(from).term() else { return None };
            Some(Resolution::Target(Symbol { file: row.symbol.file, stable }))
        };
        let found: Vec<_> = rows.into_iter().filter(|row| marks::cased(row.flags)).filter_map(meant).collect();
        (!found.is_empty()).then(|| self.one_of_these(&found, Reason::SeveralMembers))
    }

    /// The parameter that a call names: `f(wanted => 1)`.
    fn sql_parameter(&self, callee: TermId, name: Name) -> Resolution {
        let Term::Name(call) = self.facts.terms[callee] else { return Resolution::Unresolved(Reason::UnknownReceiver) };
        let function = match self.as_shared(self.resolve(call)) {
            Resolution::Target(function) => function,
            Resolution::External => return Resolution::External,
            _ => return Resolution::Unresolved(Reason::UnknownReceiver),
        };
        let item = self.item_of(function);
        let named = item.and_then(|item| {
            let tags = item.place.tags(item.place.signature(item.signature?).params);
            tags.into_iter().find(|(_, tag)| tag.label == Some(name)).and_then(|(_, tag)| tag.parameter)
        });
        named.map_or(Resolution::External, |stable| Resolution::Target(Symbol { file: function.file, stable }))
    }

    /// A row, by a name that could be a column as well.
    fn sql_row(&self, column: TermId, row: TermId, own: Option<Resolution>) -> Resolution {
        let meaning = |term: TermId| {
            if let Term::Name(id) = self.facts.terms[term] {
                self.resolve(id)
            } else {
                Resolution::External
            }
        };
        let row = own.unwrap_or_else(|| meaning(row));
        match meaning(column) {
            found if found.is_missing() => row,
            Resolution::Unresolved(_) => self.perhaps(row),
            _ => Resolution::NotAReference,
        }
    }

    /// Whether some file has the word of a use where no rule has read it.
    fn has_word(&self, id: UseId) -> bool {
        let word = Name::new(&self.facts.text(self.facts.uses[id].name).to_lowercase());
        self.reader.names(UnitId::program(self.facts.language.family()), Meaning::VALUE, word).is_open
    }

    /// What other files have under a name comes before what this one only makes if there is nothing yet. A version of a
    /// function stands beside those of other files.
    fn beside_own(&self, said: Said, own: Option<Resolution>, is_function: bool) -> Resolution {
        let said = match said {
            Said::Here(found) if is_function && own.is_some() => Said::Perhaps(found),
            said => said,
        };
        match (said, own) {
            (Said::Here(found), _) => found,
            (Said::Perhaps(found), Some(own)) => self.one_of_these(&[found, own], Reason::SeveralMembers),
            (Said::Perhaps(_), None) => self.answer(said, Resolution::External),
            (_, Some(own)) => own,
            (Said::Unread(why), None) => Resolution::Unresolved(why),
            _ => Resolution::External,
        }
    }

    /// The object that has a name at a moment. `of` says where it is looked for.
    fn sql_object(&self, of: Written<'g>, name: Name, arity: Option<u16>, at: Moment, from: FileId) -> Said {
        let said = self.sql_exactly(of, name, arity, at, from);
        if !matches!(said, Said::No) {
            return said;
        }
        let rows = self.reader.names(UnitId::program(self.facts.language.family()), Meaning::VALUE, name).found;
        self.sql_cased(rows.into_iter().filter(|row| row.symbol.file != from)).map_or(said, Said::Perhaps)
    }

    fn sql_exactly(&self, of: Written<'g>, name: Name, arity: Option<u16>, at: Moment, from: FileId) -> Said {
        let (of, types) = match of.term() {
            Term::Either(places, types) | Term::Map(places, types) => (of.at(places), Some(of.at(types))),
            _ => (of, None),
        };
        let places: Vec<TypePath> = match of.term() {
            Term::Space(place) => vec![place],
            Term::OneOf(list) => of
                .list(list)
                .filter_map(|each| if let Term::Space(place) = each.term() { Some(place) } else { None })
                .collect(),
            _ => return Said::Unread(Reason::UnknownReceiver),
        };
        let is_written = matches!(of.term(), Term::Space(_));
        let unit = UnitId::program(self.facts.language.family());
        let rows = self.reader.names(unit, Meaning::VALUE, name).found;
        let rows: Vec<_> = rows.into_iter().filter(|row| row.symbol.file != from && !marks::cased(row.flags)).collect();
        let item = |row: &Row| self.reader.item(row.symbol);
        let place_of = |row: &Row| item(row).map(|item| item.container);
        let usual = usual_places();
        // `a` can be `dbo.a`, and that is not `public.a`.
        let stands_at = |row: &Row, place: TypePath| {
            let Some(own) = place_of(row) else { return false };
            own == place
                || !is_written && place == ROOT_PATH && usual.contains(&own)
                || is_written && usual.contains(&place) && own == ROOT_PATH && !marks::public(row.flags)
        };
        // A schema with another name than before has what the old one had.
        let nothing = || {
            let moved = self.reader.names(unit, Meaning::VALUE, Name::new(ANY)).found;
            let is_moved = moved.iter().any(|row| place_of(row).is_some_and(|place| places.contains(&place)));
            if is_moved {
                self.sql_elsewhere(name, from)
            } else {
                Said::No
            }
        };
        if rows.is_empty() {
            return nothing();
        }
        for place in &places {
            let here: Vec<_> = rows.iter().copied().filter(|row| stands_at(row, *place)).collect();
            if here.is_empty() {
                continue;
            }
            let schema = |row: &Row| place_of(row).filter(|own| *own != ROOT_PATH || marks::public(row.flags));
            let schemas: HashSet<_> = here.iter().filter_map(schema).collect();
            if schemas.len() > 1 {
                return self.sql_elsewhere(name, from);
            }
            // All that is said of it there is that something has come from another schema.
            if here.iter().all(|row| marks::doubted(row.flags)) {
                return self.sql_elsewhere(name, from);
            }
            return self.sql_left(here, types, arity, at);
        }
        if is_written {
            return nothing();
        }
        // The temporary table of another file is not there beside an own one.
        let is_near = |row: &Row| !at.makes_it || place_of(row) != Some(temporary());
        let rows: Vec<_> = rows.iter().copied().filter(is_near).collect();
        if rows.is_empty() {
            return Said::No;
        }
        // Nobody writes the schema if the connection sets where names are looked for.
        let schemas: HashSet<_> = rows.iter().filter_map(place_of).collect();
        match self.sql_left(rows, types, arity, at) {
            Said::Here(found) if schemas.len() > 1 => Said::Perhaps(found),
            said => said,
        }
    }

    /// What has a name in some schema, if nobody can say in which one it is by now.
    fn sql_elsewhere(&self, name: Name, from: FileId) -> Said {
        let rows = self.reader.names(UnitId::program(self.facts.language.family()), Meaning::VALUE, name).found;
        let is_state = |row: &Row| marks::gone(row.flags) || marks::doubted(row.flags) || marks::cased(row.flags);
        // A temporary table ends with the run of its file.
        let is_kept = |row: &Row| self.reader.item(row.symbol).is_some_and(|item| item.container != temporary());
        let is_made = |row: &&Row| !is_state(row) && row.symbol.file != from && is_kept(row);
        let all: Vec<_> = rows.iter().filter(is_made).map(|row| Resolution::Target(row.symbol)).collect();
        match all.is_empty() {
            true => Said::Unread(Reason::Unsupported),
            false => Said::Perhaps(self.one_of_these(&all, Reason::SeveralMembers)),
        }
    }

    /// What rows of one name leave at a moment. Functions can have several versions.
    fn sql_left(&self, rows: Vec<Row>, types: Option<Written<'g>>, arity: Option<u16>, at: Moment) -> Said {
        let is_function = rows.iter().any(|row| row.kind == DeclKind::Function);
        if !is_function {
            return self.sql_state(rows, at);
        }
        let mut versions = BTreeMap::<u64, Vec<Row>>::new();
        // A text that nobody reads can have changed each of them.
        let (doubts, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|row| marks::doubted(row.flags));
        for row in rows {
            let Some(item) = self.reader.item(row.symbol) else { continue };
            let written = self.sql_types(&item);
            let is_it = |types: Written| {
                if let Term::BuiltIn(name) = types.term() {
                    Some(types.spelling(name)) == written
                } else {
                    true
                }
            };
            let is_asked = types.is_none_or(|types| match types.term() {
                // A call means none of these, because its own file has said what has become of them.
                Term::OneOf(list) => !types.list(list).any(is_it),
                _ => is_it(types),
            });
            if !is_asked {
                continue;
            }
            let fits = arity.is_none_or(|count| item.signature.is_none_or(|id| item.place.signature(id).takes(count)));
            if fits {
                let each = versions.entry(written.map_or(0, |name| name.0)).or_default();
                if let (true, Some(version)) = (each.is_empty(), written) {
                    // What ends a version stands below the name of the function.
                    each.extend(
                        self.sql_members(&item, version).into_iter().filter(|end| end.symbol.file != self.file),
                    );
                }
                each.push(row);
            }
        }
        let said = versions.into_values().map(|rows| self.sql_state([rows, doubts.clone()].concat(), at));
        let said: Vec<_> = said.collect();
        let found: Vec<_> = said
            .iter()
            .filter_map(|said| if let Said::Here(found) | Said::Perhaps(found) = said { Some(*found) } else { None })
            .collect();
        match (&found[..], &said[..]) {
            ([], _) => Said::No,
            (_, [only]) => *only,
            ([only], _) if said.iter().all(|said| !matches!(said, Said::Perhaps(_))) => Said::Here(*only),
            _ => Said::Perhaps(self.one_of_these(&found, Reason::SeveralMembers)),
        }
    }

    /// What files say about a member of an object. One of them can write `dbo.a` where another only says `a`.
    fn sql_members(&self, item: &Item<'g>, name: Name) -> Vec<Row> {
        let (unit, usual) = (UnitId::program(self.facts.language.family()), usual_places());
        let members = |path: TypePath| {
            self.reader.members(ThingKey::new(unit, item.symbol.file, path), Meaning::VALUE, name).found
        };
        let mut rows: Vec<_> = members(item.path).into_iter().collect();
        let is_public = marks::public(item.flags);
        if item.container == ROOT_PATH && !is_public && self.sql_has_usual() {
            rows.extend(usual.iter().flat_map(|place| members(object_path((*place, item.name)))));
        } else if usual.contains(&item.container) {
            let bare = members(object_path((ROOT_PATH, item.name))).into_iter();
            rows.extend(bare.filter(|row| !marks::public(row.flags)));
        }
        rows
    }

    fn sql_has_usual(&self) -> bool {
        let unit = UnitId::program(self.facts.language.family());
        let is_written = || !self.reader.names(unit, Meaning::VALUE, Name::new(WRITES_USUAL)).found.is_empty();
        *self.memory.sql.has_usual.get_or_init(is_written)
    }

    fn sql_types(&self, item: &Item<'g>) -> Option<Name> {
        let Typing::Value(types) = item.typing else { return None };
        let types = item.written(types);
        if let Term::BuiltIn(name) = types.term() {
            Some(types.spelling(name))
        } else {
            None
        }
    }

    /// What the files that run before a moment leave under one name.
    fn sql_state(&self, rows: Vec<Row>, at: Moment) -> Said {
        let doubted: Vec<_> = rows.iter().filter(|row| marks::doubted(row.flags)).map(|row| row.symbol.file).collect();
        let dated =
            in_order(&self.reader, rows).into_iter().map(|row| (Moment::of(self.reader.path_of(row.symbol.file)), row));
        let mut mine = Left::default();
        let mut others = Vec::<(&str, Left)>::new();
        let mut later = Vec::new();
        for (moment, row) in dated {
            let is_state = marks::gone(row.flags) || marks::doubted(row.flags);
            match (moment.compare(&at), moment.phase) {
                (Some(Ordering::Less), _) if moment.folder == at.folder && at.phase != Phase::Rest => mine.take(row),
                (Some(Ordering::Equal), _) => mine.take(row),
                _ if at.makes_it && at.phase != Phase::Rest => {}
                // It takes back what nobody asks about.
                (_, Phase::Down) => {}
                (Some(Ordering::Greater), _) if at.phase != Phase::Rest && !is_start(&moment, at.folder) => {
                    later.extend((!is_state).then_some(row));
                }
                (_, Phase::Up) => match others.last_mut().filter(|(folder, _)| *folder == moment.folder) {
                    Some((_, left)) => left.take(row),
                    None => {
                        let mut left = Left::default();
                        left.take(row);
                        others.push((moment.folder, left));
                    }
                },
                // A file without an order says something about its own objects only.
                (_, Phase::Rest) if !is_state => {
                    let is_doubted = doubted.contains(&row.symbol.file);
                    others.push(("", Left { each: vec![row], is_doubted, is_gone: false }));
                }
                _ => {}
            }
        }
        if let [only] = &mine.each[..] {
            let is_doubted = mine.is_doubted
                || marks::index(only.flags)
                    && match self.sql_index_is_gone(only, at) {
                        Some(true) => return Said::Unread(Reason::UnknownName),
                        is_gone => is_gone.is_none(),
                    };
            let found = Resolution::Target(only.symbol);
            return if is_doubted { Said::Perhaps(found) } else { Said::Here(found) };
        }
        if mine.is_gone {
            // A text that nobody can read may have made another one since.
            return Said::Unread(if mine.is_doubted { Reason::Unsupported } else { Reason::UnknownName });
        }
        let is_doubted = mine.is_doubted || !later.is_empty() || others.iter().any(|(_, left)| left.is_doubted);
        let found: Vec<_> =
            others.iter().flat_map(|(_, left)| &left.each).chain(&later).map(|row| row.symbol).collect();
        match &found[..] {
            [] if is_doubted => Said::Unread(Reason::Unsupported),
            [] => Said::No,
            [only] if !is_doubted => Said::Here(Resolution::Target(*only)),
            _ => match self.sql_migrated(&found) {
                Some(only) => Said::Here(Resolution::Target(only)),
                None => Said::Perhaps(self.at_most(found.into_iter(), Reason::SeveralMembers)),
            },
        }
    }

    /// The likely one of several. `mysql/` and `sqlite/` can each hold all tables, so those in the nearest folder count. And a
    /// dump of the schema repeats what the migrations have made, so a reader is best off with the migration.
    fn sql_migrated(&self, found: &[Symbol]) -> Option<Symbol> {
        if !self.reader.is_trusting {
            return None;
        }
        let folders = |file: FileId| self.reader.path_of(file).split('/').rev().skip(1).collect::<Vec<_>>();
        let own = folders(self.file);
        let shared = |symbol: &&Symbol| {
            let other = folders(symbol.file);
            own.iter().rev().zip(other.iter().rev()).take_while(|(one, other)| one == other).count()
        };
        let most = found.iter().map(|symbol| shared(&symbol)).max()?;
        let near: Vec<_> = found.iter().filter(|symbol| shared(symbol) == most).collect();
        if let [only] = near[..] {
            return Some(*only);
        }
        let is_made = |symbol: &&&Symbol| Moment::of(self.reader.path_of(symbol.file)).phase == Phase::Up;
        let mut made = near.iter().filter(is_made);
        made.next().filter(|_| made.next().is_none()).map(|only| **only)
    }

    /// Whether an index went with its table, which has another one in its place now. Nothing if nobody can say.
    fn sql_index_is_gone(&self, index: &Row, at: Moment) -> Option<bool> {
        let item = self.reader.item(index.symbol)?;
        let Typing::Value(on) = item.typing else { return Some(false) };
        let on = item.written(on);
        let Term::Either(table, _) = on.term() else { return Some(false) };
        let Term::Name(table) = on.at(table).term() else { return Some(false) };
        let shape = on.name(table);
        let made = Moment::of(self.reader.path_of(index.symbol.file));
        let unit = UnitId::program(self.facts.language.family());
        let rows = self.reader.names(unit, Meaning::VALUE, shape.name).found;
        let state = |at: Moment| {
            let rows = rows.iter().filter(|row| !marks::index(row.flags) && row.symbol.file != self.file);
            self.sql_state(rows.copied().collect(), at)
        };
        let was = match shape.bound {
            Bound::Here(stable) => Resolution::Target(Symbol { file: index.symbol.file, stable }),
            _ => {
                if let Said::Here(found) = state(made) {
                    found
                } else {
                    return None;
                }
            }
        };
        match state(at) {
            Said::Here(now) => Some(now != was),
            // It was dropped, or has another name.
            _ => None,
        }
    }

    /// The member that one of some tables has, asked level by level from the inside out.
    fn sql_member(&self, id: UseId, name: Name, levels: List, at: Moment, own: Option<Resolution>) -> Resolution {
        for level in self.facts.list(levels) {
            let tables = match self.facts.terms[*level] {
                Term::OneOf(list) => self.facts.list(list),
                // What another use of the file means is the last that can have it.
                Term::Name(same) => return self.resolve(same),
                _ => continue,
            };
            let said = tables.iter().map(|table| match self.facts.terms[*table] {
                Term::Name(table) => match (self.resolve(table), own) {
                    // The file itself has made the table, as nobody has before.
                    (Resolution::Target(table), Some(own)) if table.file == self.file => Said::Here(own),
                    (Resolution::External, None) => self.sql_member_of_unmade(table, name),
                    (table, _) => self.sql_member_of(table, name, at, MAX_NAMES),
                },
                _ => Said::Unread(Reason::UnknownReceiver),
            });
            let said = self.equals(said);
            match said {
                Said::No | Said::Missed(_) if self.has_word(id) => {
                    return own.map_or(Resolution::Unresolved(Reason::Unsupported), |own| self.perhaps(own));
                }
                Said::No | Said::Missed(_) | Said::Given => {}
                Said::Here(found) => return found,
                Said::Perhaps(_) => return self.answer(said, Resolution::External),
                Said::Unread(why) => return own.map_or(Resolution::Unresolved(why), |own| self.perhaps(own)),
                Said::Outside(_) => return own.map_or(Resolution::External, |own| self.perhaps(own)),
            }
        }
        own.unwrap_or(Resolution::Unresolved(Reason::NoSuchMember))
    }

    /// A member of a table that no file of the project makes. Files can still have added to it: `alter table a add b int`.
    fn sql_member_of_unmade(&self, table: UseId, name: Name) -> Said {
        let Use { place: Place::Key(of), name: known, .. } = self.facts.uses[table] else { return Said::Outside(None) };
        let unit = UnitId::program(self.facts.language.family());
        let place = |term: &TermId| if let Term::Space(place) = self.facts.terms[*term] { Some(place) } else { None };
        let mut places: Vec<_> = match self.facts.terms[of] {
            Term::OneOf(places) => self.facts.list(places).iter().filter_map(place).collect(),
            _ => place(&of).into_iter().collect(),
        };
        if places.contains(&ROOT_PATH) && self.sql_has_usual() {
            places.extend(usual_places());
        } else if places.iter().any(|place| usual_places().contains(place)) {
            places.push(ROOT_PATH);
        }
        let members = |place: &TypePath| {
            let path = object_path((*place, self.facts.name(known)));
            self.reader.members(ThingKey::new(unit, self.file, path), Meaning::VALUE, name).found
        };
        let rows: Vec<_> = places.iter().flat_map(members).collect();
        let is_made = |row: &&Row| !marks::gone(row.flags) && !marks::doubted(row.flags) && !marks::cased(row.flags);
        let found: Vec<_> = rows.iter().filter(is_made).map(|row| Resolution::Target(row.symbol)).collect();
        match found.is_empty() {
            true => Said::Outside(None),
            false => Said::Perhaps(self.one_of_these(&found, Reason::SeveralMembers)),
        }
    }

    fn sql_member_of(&self, table: Resolution, name: Name, at: Moment, names: usize) -> Said {
        let table = match table {
            Resolution::Target(table) => table,
            // A likely table has likely columns. If it has none, another one can still be meant.
            Resolution::OneOf(set) => {
                let tables = self.sets.borrow()[set as usize].targets.to_vec();
                let symbols = tables.iter().filter_map(|table| match table {
                    Target::Declaration(symbol) => Some(*symbol),
                    _ => None,
                });
                let migrated = self.sql_migrated(&symbols.collect::<Vec<_>>());
                let said = migrated.map(|table| self.sql_member_of(Resolution::Target(table), name, at, names));
                if let Some(said @ (Said::Here(_) | Said::Perhaps(_))) = said {
                    return said;
                }
                let said = tables.into_iter().map(|table| self.sql_member_of(table.into(), name, at, names));
                let found = said.filter_map(|said| {
                    if let Said::Here(found) | Said::Perhaps(found) = said {
                        Some(found)
                    } else {
                        None
                    }
                });
                let found: Vec<_> = found.collect();
                let is_found = !found.is_empty();
                return if is_found {
                    Said::Perhaps(self.one_of_these(&found, Reason::SeveralMembers))
                } else {
                    Said::Unread(Reason::UnknownReceiver)
                };
            }
            // No file of the project makes it.
            Resolution::External => return Said::Outside(None),
            _ => return Said::Unread(Reason::UnknownReceiver),
        };
        let Some(item) = self.reader.item(table).filter(|_| names > 0) else { return Said::Unread(Reason::TooFar) };
        let made = Moment::of(self.reader.path_of(table.file));
        let (cased, rows): (Vec<_>, Vec<_>) =
            self.sql_members(&item, name).into_iter().partition(|row| marks::cased(row.flags));
        // Migrations go on with the `schema.sql` above their folder. Beside one in their own folder, nobody knows.
        let since = |moment: &Moment| match moment.phase {
            _ if made.phase != Phase::Rest => made.compare(moment),
            Phase::Rest => None,
            _ if is_start(&made, moment.folder) => Some(Ordering::Less),
            _ if made.folder == moment.folder => None,
            _ => made.compare(moment),
        };
        let is_since = |row: &Row| {
            let moment = Moment::of(self.reader.path_of(row.symbol.file));
            row.symbol.file != self.file
                && (row.symbol.file == table.file || since(&moment) != Some(Ordering::Greater))
                && (row.symbol.file == table.file || moment.compare(&at) != Some(Ordering::Greater))
                // It takes back what nobody asks about.
                && (row.symbol.file == table.file || moment.phase != Phase::Down || at.phase == Phase::Down)
        };
        let mut rows = in_order(&self.reader, rows.into_iter().filter(is_since).collect());
        if made.phase == Phase::Rest {
            rows.sort_by_key(|row| row.symbol.file != table.file);
        }
        // A file that runs at some other time can make a table of its own with this name.
        let is_apart = |row: &Row| {
            let moment = Moment::of(self.reader.path_of(row.symbol.file));
            row.symbol.file != table.file && (moment.phase == Phase::Rest || since(&moment).is_none())
        };
        let (apart, ordered): (Vec<_>, Vec<_>) = rows.into_iter().partition(is_apart);
        // `001.sql` beside `schema.sql` can have changed the same column before or after it.
        let is_unclear = apart.iter().any(|row| {
            let moment = Moment::of(self.reader.path_of(row.symbol.file));
            moment.folder == made.folder && moment.phase != made.phase
        });
        let (states, apart): (Vec<_>, Vec<_>) =
            apart.into_iter().partition(|row| marks::gone(row.flags) || marks::doubted(row.flags));
        let mut left = Left::default();
        ordered.into_iter().for_each(|row| left.take(row));
        if left.each.is_empty() && !left.is_gone {
            apart.into_iter().for_each(|row| left.take(row));
        }
        if let [only] = &left.each[..] {
            let is_doubted =
                left.is_doubted || is_unclear || !states.is_empty() || is_apart(only) && !marks::soft(only.flags);
            let found = if marks::passed(only.flags) {
                let from = self.reader.item(only.symbol).and_then(|item| {
                    if let Typing::Value(from) = item.typing {
                        Some(item.written(from))
                    } else {
                        None
                    }
                });
                match from.map(|from| self.sql_passed(from, name, only.symbol.file, names - 1)) {
                    Some(Said::Here(found)) => found,
                    Some(said) => return said,
                    None => return Said::Unread(Reason::IncompleteUnit),
                }
            } else {
                Resolution::Target(only.symbol)
            };
            return if is_doubted { Said::Perhaps(found) } else { Said::Here(found) };
        }
        if let Some(found) = self.sql_cased(cased.into_iter().filter(|row| row.symbol.file != self.file)) {
            return Said::Perhaps(found);
        }
        if left.is_gone {
            return Said::No;
        }
        // What it was called before has the columns that it had then, and so have the tables behind a view.
        match item.typing {
            Typing::Value(was) => self.sql_passed(item.written(was), name, table.file, names - 1),
            _ if marks::whole(item.flags) => Said::No,
            _ => Said::Unread(Reason::IncompleteUnit),
        }
    }

    /// What another file says about where a column comes from.
    fn sql_passed(&self, from: Written<'g>, name: Name, file: FileId, names: usize) -> Said {
        let made = Moment::of(self.reader.path_of(file));
        let in_table = |table: Written<'g>| {
            let Term::Either(table, places) = table.term() else { return Said::Unread(Reason::UnknownReceiver) };
            let Term::Name(id) = from.at(table).term() else { return Said::Unread(Reason::UnknownReceiver) };
            let shape = from.name(id);
            let table = match shape.bound {
                Bound::Here(stable) => Resolution::Target(Symbol { file, stable }),
                _ => match self.sql_object(from.at(places), shape.name, None, made, file) {
                    Said::Here(found) => found,
                    Said::Perhaps(found) => self.perhaps(found),
                    _ => return Said::Unread(Reason::UnknownReceiver),
                },
            };
            self.sql_member_of(table, name, made, names)
        };
        match from.term() {
            Term::Space(stable) => Said::Here(Resolution::Target(Symbol { file, stable })),
            Term::OneOf(tables) => self.equals(from.list(tables).map(in_table)),
            _ => in_table(from),
        }
    }
}
