//! Which SQL statements go on with one thing. `CREATE` makes another table than the one that was dropped before, also under
//! its name. `OR REPLACE` gives the same function or view another text, and `IF NOT EXISTS` does nothing if there is one.
//!
//! And what can get another name: only what ends with its statement or its function. The database keeps every other name.

use std::collections::HashSet;

use super::new_names::uses_of;
use super::things::linked;
use super::{Declared, Doubt, DoubtKind, Related, Site};
use crate::engine::facts::flags::sql as marks;
use crate::engine::facts::sql::{normal, usual_places};
use crate::engine::facts::{
    grammar_for_id, is_inner, Decl, FileFacts, Flags, Language, Meaning, Place, Term, Typing, Usage, Use, UseId,
    ROOT_PATH,
};
use crate::engine::generation::Generation;
use crate::engine::mentions::About;
use crate::engine::name::Name;
use crate::engine::resolve::sql::{in_order, is_in_sequence};
use crate::engine::tables::{FileId, ThingKey, UnitId};
use crate::parser_pool::parse_source;

/// The types of the parameters, which tell a function from others of its name.
fn version(facts: &FileFacts, decl: &Decl) -> Option<Name> {
    let types = if let Typing::Value(types) = decl.typing { facts.terms[types] } else { return None };
    if let Term::BuiltIn(name) = types {
        Some(facts.name(name))
    } else {
        None
    }
}

pub(crate) fn parts(generation: &Generation, target: Declared) -> Related {
    let mut found = Related::default();
    let Some((facts, decl)) = generation.facts(target.file).zip(target.get(generation)) else { return found };
    let (reader, name, own) = (generation.reader(), facts.name(decl.name), version(facts, decl));
    let unit = UnitId::program(facts.language.family());
    let rows =
        |container, name| reader.members(ThingKey::new(unit, target.file, container), Meaning::VALUE, name).found;
    let mut rows: Vec<_> = match decl.flags.has(Flags::MEMBER) {
        true => rows(decl.container, name),
        // What ends one version of a function stands below its name.
        false => own
            .map_or(Vec::new(), |own| rows(decl.path, own))
            .into_iter()
            .chain(reader.names(unit, Meaning::VALUE, name).found)
            .collect(),
    };
    rows.retain(|row| is_in_sequence(&reader, row.symbol.file, target.file));
    // All that goes on with the same thing, and what maybe does.
    let (mut same, mut perhaps) = (Vec::new(), Vec::new());
    for row in in_order(&reader, rows) {
        if marks::gone(row.flags) {
            if same.contains(&target) || perhaps.contains(&target) {
                break;
            }
            (same, perhaps) = Default::default();
            continue;
        }
        let Some(each) = Declared::of_symbol(generation, row.symbol).filter(|_| !marks::doubted(row.flags)) else {
            continue;
        };
        let Some((there, other)) = generation.facts(each.file).zip(each.get(generation)) else { continue };
        if version(there, other) != own {
            continue;
        }
        if other.container != decl.container {
            // `dbo.a` can be what another file calls `a`, but not `public.a`.
            let usual = usual_places();
            let is_bare = |each: &Decl| each.container == ROOT_PATH && !marks::public(each.flags);
            let is_usual = |each: &Decl| usual.contains(&each.container);
            if is_bare(other) && is_usual(decl) || is_usual(other) && is_bare(decl) {
                perhaps.push(each);
            }
            continue;
        }
        // Its file has ended the one before.
        let is_new = ![marks::soft, marks::repeated, marks::replacing].iter().any(|has| has(other.flags));
        if is_new && (same.contains(&target) || perhaps.contains(&target)) {
            break;
        }
        if is_new {
            (same, perhaps) = Default::default();
        }
        match same.is_empty() || marks::replacing(other.flags) {
            true => same.push(each),
            false => perhaps.push(each),
        }
    }
    if perhaps.contains(&target) {
        std::mem::swap(&mut same, &mut perhaps);
        perhaps.extend(same.extract_if(.., |each| *each != target));
    }
    for each in same.iter().copied().chain([target]) {
        found.members.extend(before(generation, each));
    }
    found.members.extend(same);
    found.members.retain(|each| *each != target);
    found.doubts.extend(perhaps.into_iter().map(|each| linked(generation, each)));
    found
}

/// The declarations of the same file that this one replaces.
fn before(generation: &Generation, at: Declared) -> Vec<Declared> {
    let mut found = Vec::new();
    let Some((facts, decl)) = generation.facts(at.file).zip(at.get(generation)) else { return found };
    let same = facts.declared_in(decl.container, facts.name(decl.name));
    let mut same: Vec<_> = same.filter(|id| version(facts, &facts.decls[*id]) == version(facts, decl)).collect();
    same.retain(|id| facts.decls[*id].span.start <= decl.span.start);
    while let Some(id) = same.pop().filter(|id| marks::continues(facts.decls[*id].flags)) {
        found.extend(same.last().map(|decl| Declared { decl: *decl, ..at }));
        let _ = id;
    }
    found
}

/// The database keeps what a file has made in it, callers can name a parameter, and whoever runs a query its results.
pub(crate) fn unproven(decl: &Decl) -> Option<DoubtKind> {
    let is_known = !is_inner(decl) || decl.flags.has(Flags::PARAMETER) || marks::passed(decl.flags);
    is_known.then_some(DoubtKind::Kept)
}

/// Why something inside of a statement or a function cannot get a name.
pub(crate) fn new_name_obstacle(
    generation: &Generation,
    target: Declared,
    targets: &HashSet<Declared>,
    sites: &[Site],
    name: &str,
) -> Option<Doubt> {
    let facts = generation.facts(target.file)?;
    let own = facts.declaring_use(target.decl)?;
    // A statement that nobody could read can name it as well.
    let word = normal(facts.text(facts.decls[target.decl].name).into());
    let known = ["alias.", "column.", "table.", "function.", "type."].map(|space| Name::new(&format!("{space}{word}")));
    let broken = generation.mentions().of([About::Unclear(facts.language.family())]);
    let unread = broken.into_iter().find_map(|file| {
        let facts = generation.facts(file)?;
        let is_doubtful = |at: &UseId| match &facts.uses[*at] {
            each if each.is_unplaced() || each.usage == Usage::Perhaps => true,
            Use { place: Place::Declaration(decl), .. } => facts.decls[*decl].flags.has(Flags::OPEN_USES),
            _ => false,
        };
        let names = known.into_iter().chain([Name::new(&word)]);
        let at = names.into_iter().find_map(|name| uses_of(facts, name).find(is_doubtful))?;
        Some(Doubt { kind: DoubtKind::Unread, file, at: Some(at) })
    });
    if unread.is_some() {
        return unread;
    }
    let all: Vec<(FileId, UseId)> = sites.iter().map(|site| (site.file, site.at)).chain([(target.file, own)]).collect();
    // `USING (id)` names the column of both tables.
    let is_shared = |(file, at): &(FileId, UseId)| {
        let Some((facts, results)) = generation.facts(*file).zip(generation.results(*file)) else { return false };
        let mut roles = facts.uses_at(facts.uses[*at].span.start);
        roles.any(|role| Declared::all(generation, *file, results, role).any(|each| !targets.contains(&each)))
    };
    if let Some((file, at)) = all.iter().copied().find(is_shared) {
        return Some(Doubt { kind: DoubtKind::SharedToken, file, at: Some(at) });
    }
    let is_quoted = |(file, at): &(FileId, UseId)| {
        generation.facts(*file).is_some_and(|facts| facts.quotes.iter().any(|(_, span)| *span == facts.uses[*at].span))
    };
    let quoted = all.iter().filter(|each| is_quoted(each)).count();
    let has_capitals = name.chars().any(char::is_uppercase);
    if quoted != all.len() && (quoted > 0 && has_capitals || is_reserved(name)) {
        return Some(Doubt { kind: DoubtKind::Reserved, file: target.file, at: Some(own) });
    }
    // To SQLite, `"Y"` and `y` are one name.
    let text = name.to_lowercase();
    // The statement can hold anything that the file spells, and a table any column of the project.
    let spaces = ["alias", "table", "column"].iter();
    let beside = spaces.flat_map(|space| [name, &text].map(|text| Name::new(&format!("{space}.{text}"))));
    let beside = beside.into_iter().find_map(|name| spelled(facts, name));
    if let Some(at) = beside {
        return Some(Doubt { kind: DoubtKind::Captured, file: target.file, at: Some(at) });
    }
    let column = Name::new(&format!("column.{text}"));
    let mut others = generation.mentions().of([About::Name(column)]).into_iter();
    others.find_map(|file| {
        let at = spelled(generation.facts(file)?, column)?;
        Some(Doubt { kind: DoubtKind::Captured, file, at: Some(at) })
    })
}

/// The first use of a name in a file, also with capitals between quotes.
fn spelled(facts: &FileFacts, name: Name) -> Option<UseId> {
    let cased = facts.use_names.iter().filter(|(_, lower)| facts.name(*lower) == name);
    let names = [name].into_iter().chain(cased.map(|(cased, _)| facts.name(*cased)));
    names.into_iter().find_map(|name| uses_of(facts, name).next())
}

/// Words that SQLite keeps for itself, and PostgreSQL does not.
const OF_SQLITE: &str =
    "add alter autoincrement commit delete drop escape exists index insert set transaction update values";

/// Whether the language keeps a word for itself, or it is no name at all.
fn is_reserved(name: &str) -> bool {
    let read = |text: &str, grammar: Option<(&'static str, tree_sitter::Language)>| {
        let tree = grammar.and_then(|(id, grammar)| parse_source(text, id, &grammar).ok())?;
        let root = tree.root_node();
        (!root.has_error()).then(|| root.to_sexp())
    };
    // Where any word can stand, the parser says which kind it has.
    let query = read(&format!("select {name}.a, 1 as {name} from b as {name}"), Language::Sql.grammar());
    let kept = ["(reserved_keyword", "(type_func_name_keyword"];
    let is_kept = query.is_none_or(|query| kept.iter().any(|kind| query.contains(kind)));
    let plpgsql = grammar_for_id("plpgsql").map(|grammar| ("plpgsql", grammar));
    let body = read(&format!("declare {name} int; begin {name} := 1; end"), plpgsql);
    let word = name.to_lowercase();
    is_kept || body.is_none_or(|body| !body.contains("(stmt_assign")) || OF_SQLITE.split(' ').any(|each| each == word)
}
