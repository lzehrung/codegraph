//! What another reader has found in a text with mistakes. The grammar of PostgreSQL does not know all statements of T-SQL,
//! MySQL and SQLite, and `src/languages/sql/found-names.ts` knows their tables and routines. All of it is likely, and none of
//! it counts where the rules have read a statement as a whole.

use std::ops::Range;

use super::*;
use crate::engine::facts::lower::Beside;

/// What a name is called for, by the last bits of its role less one.
const KINDS: [(&str, Mark); 5] = [
    ("table", marks::TABLE),
    ("table", marks::VIEW),
    ("table", marks::INDEX),
    ("function", marks::NONE),
    ("trigger", marks::TRIGGER),
];
const KIND: u32 = 7;
/// It is used here. Without this it is declared.
const USE: u32 = 8;
/// It leads to the other name behind it, as `u` and `id` do in `u.id`, and is no use of that.
const LEAD: u32 = 16;
/// It stands between double quotes, so its capitals count.
const EXACT: u32 = 32;

/// Nothing of a project stands in one of these schemas.
const SYSTEM: [&str; 4] = ["sys", "information_schema", "pg_catalog", "performance_schema"];

pub(super) struct Found {
    /// What is declared, in the order of the text, from the last to the first.
    declared: Vec<Beside>,
    used: Vec<Beside>,
    /// The parts of the text with a mistake, from one `;` to the next.
    broken: Vec<Range<u32>>,
}

impl Found {
    pub(super) fn new(all: Vec<Beside>) -> Self {
        let (used, mut declared): (Vec<_>, Vec<_>) = all.into_iter().partition(|each| each.role & (USE | LEAD) != 0);
        declared.sort_by_key(|each| std::cmp::Reverse(each.span.start));
        Self { declared, used, broken: Vec::new() }
    }
}

/// A name as the tables know it.
struct Known<'a> {
    space: &'static str,
    mark: Mark,
    schema: Option<&'a str>,
    /// With its kind in front.
    name: String,
    /// The word itself, as it is written.
    word: &'a str,
}

fn known(each: &Beside) -> Option<Known<'_>> {
    let (space, mark) = *KINDS.get((each.role & KIND).checked_sub(1)? as usize)?;
    let path = each.name.rsplit('\u{1}').next()?;
    let (schema, word) = path.split_once('\0').map_or((None, path), |(schema, word)| (Some(schema), word));
    let name =
        if each.role & EXACT != 0 { format!("{space}.{word}") } else { format!("{space}.{}", word.to_lowercase()) };
    Some(Known { space, mark, schema, name, word })
}

impl Sql<'_, '_> {
    /// Makes the objects of some statements with a mistake that no rule has declared there. `uses` is the first use in them.
    pub(super) fn declare_found(&mut self, found: &mut Found, nodes: &[Node], uses: usize) {
        let ([first, ..], [.., last]) = (nodes, nodes) else { return };
        let span = self.b.byte_span(&(first.start_byte()..last.end_byte()));
        found.broken.push(span.start..span.end);
        while let Some(each) = found.declared.pop_if(|each| each.span.start < span.end) {
            let Some(Known { space, mark, schema, name, word }) = known(&each) else { continue };
            let own = &self.b.facts.uses.as_slice()[uses..];
            let is_declared = |role: &Use| role.span == each.span && matches!(role.place, Place::Declaration(_));
            if each.span.start < span.start || own.iter().any(is_declared) {
                continue;
            }
            let title = schema.map_or(word.to_string(), |schema| format!("{schema}.{word}"));
            let title = self.b.name_as(&name, &title);
            let place = schema.map_or(self.search_path[0], |schema| schema_path(&schema.to_lowercase()));
            let key = (place, self.known(title));
            self.writes_usual |= self.usual.contains(&place);
            self.take(key);
            if schema.is_none() {
                self.bare.insert(key);
            }
            let kind = if space == "function" { DeclKind::Function } else { DeclKind::Variable };
            let undone = if self.is_undoing { Flags::REPLACED } else { Flags::default() };
            let flags = Flags::EXPORTED | Flags::OPEN_USES | undone | mark | self.public_mark(key);
            let decl = self.b.declare_span(each.span, title, kind, flags, Builder::module_scope(), place);
            self.also_known(decl, &word.to_lowercase());
            self.torn.insert(decl);
            if kind == DeclKind::Function {
                let object = self.changed(key);
                object.parts.insert(Name::new("?"), Some(decl));
                object.is_doubted = true;
            } else {
                self.put(key, Object { decl: Some(decl), is_doubted: true, ..Object::at(object_path(key)) });
            }
        }
    }

    /// Takes note of the names in statements with a mistake that the rules have not read as what they are.
    pub(super) fn name_found(&mut self, found: Found) {
        let Found { used, broken, .. } = found;
        let is_broken = |span: Span| {
            let at = broken.partition_point(|part| part.end <= span.start);
            broken.get(at).is_some_and(|part| part.start <= span.start)
        };
        let used: Vec<_> = used.into_iter().filter(|each| is_broken(each.span)).collect();
        if used.is_empty() {
            return;
        }
        let placed = self.b.facts.uses.iter().map(|(id, each)| ((each.span.start, self.known(each.name)), id));
        let placed: HashMap<(u32, Name), UseId> = placed.collect();
        let mut starts: HashSet<u32> = placed.keys().map(|(start, _)| *start).collect();
        let mut made = HashMap::<Name, Vec<DeclId>>::new();
        for (id, decl) in self.b.facts.decls.iter() {
            if decl.flags.has(Flags::EXPORTED) && !decl.flags.has(Flags::MEMBER) {
                made.entry(self.known(decl.name)).or_default().push(id);
            }
        }
        for each in used {
            let Some(Known { space, schema, name, word, .. }) = known(&each) else { continue };
            let (is_lead, known) = (each.role & LEAD != 0, Name::new(&name));
            // What the file makes above, or else below: a procedure can name a table that a later statement makes.
            let place = schema.map(|schema| schema_path(&schema.to_lowercase()));
            let is_there = |id: &&DeclId| {
                let own = self.b.facts.decls[**id].container;
                place.is_none_or(|place| own == place || own == ROOT_PATH && self.usual.contains(&place))
            };
            let all = made.get(&known).map_or(&[][..], Vec::as_slice);
            let mut own: Vec<_> = all.iter().filter(is_there).copied().collect();
            // The schema is the database in MySQL, and a dump of one only writes it now and then.
            let is_system = schema.is_some_and(|schema| SYSTEM.contains(&&*schema.to_lowercase()));
            if own.is_empty() && !is_system {
                own.extend_from_slice(all);
            }
            let above = own.iter().rev().find(|id| self.b.facts.decls[**id].span.start < each.span.start);
            let own = above.or(own.first()).copied();
            if let Some(id) = placed.get(&(each.span.start, known)).filter(|_| !is_lead) {
                // The rules have read the word as what it is, before anybody knew that the file makes it.
                let read = &mut self.b.facts.uses[*id];
                if let (Some(own), Place::Key(_), false) = (own, read.place, matches!(read.lexical, Lexical::Local(_)))
                {
                    (read.lexical, read.usage) = (Lexical::Local(own), Usage::Perhaps);
                }
                continue;
            }
            let places = match place {
                Some(place) => {
                    self.writes_usual |= self.usual.contains(&place);
                    let places = if is_system { vec![place] } else { vec![place, ROOT_PATH] };
                    let places: Vec<_> = places.into_iter().map(|place| self.b.term(Term::Space(place))).collect();
                    let places = self.b.list(&places);
                    self.b.term(Term::OneOf(places))
                }
                None => self.places(None).1,
            };
            let lead = each.name.split_once('\u{1}').map(|(lead, _)| lead);
            let (id, of) = match lead {
                Some(lead) => {
                    let target = self.b.name_as(&name, word);
                    let target = self.b.term(Term::BuiltIn(target));
                    (self.b.name_as(&format!("lead.{lead}"), lead), self.b.term(Term::Either(target, places)))
                }
                None => (self.b.name_as(&name, word), places),
            };
            let place = if own.is_some() { Place::Bare } else { Place::Key(of) };
            let id = self.b.push_use(id, each.span, place, Usage::Perhaps);
            if let Some(own) = own {
                self.b.facts.uses[id].lexical = Lexical::Local(own);
            }
            // Nobody has read what stands there, so it can still be anything else of its name.
            let word = lead.unwrap_or(word);
            if starts.insert(each.span.start) && word != "[" && space != "trigger" {
                let word = self.b.name(&word.to_lowercase());
                self.b.push_use(word, each.span, Place::Unplaced, Usage::Read);
            }
        }
    }
}
