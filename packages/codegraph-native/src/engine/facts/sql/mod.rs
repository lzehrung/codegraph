//! SQL syntax to facts.
//!
//! A file is a list of statements that run one after the other, and a name means what has it at that moment. So the rules go
//! through the file once and keep the objects that exist ([`Sql::world`]). What the file itself has made, they know for
//! certain. For anything else, a name asks the tables of the project what the files before this one have left.
//!
//! The tables know an object by its kind and its name: `table.orders`. Tables, views, indexes and sequences share one space.
//! A column is a member of its table, and so are constraints, triggers and policies.

mod body;
mod found;
mod query;
mod tree;
mod unread;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;
use std::rc::Rc;

use tree_sitter::Node;

use super::builder::Builder;
use super::flags::{sql as marks, Mark};
use super::*;
use crate::engine::name::hash_of;
use crate::engine::rules::DeclPresentation;
use body::{Body, Var};
use query::{Env, Row, Rows};
use tree::{all, child, has, items, words};

pub(crate) use unread::mended;

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "kw_*",
    "sql_expression",
    "MathOp",
    "bit_string_literal",
    "dollar_quoted_string",
    "empty_grouping_set",
    "escape_string_literal",
    "float_literal",
    "hex_string_literal",
    "integer_literal",
    "operator",
    "opt_equal",
    "param",
    "string_literal",
];

/// Names that do not look like one to the other languages. Most keywords can be names: a column `name`, a table `users`.
/// The parser then puts one of these nodes around the word.
pub(crate) const ODD_NAMES: &[&str] = &[
    "bare_label_keyword",
    "col_name_keyword",
    "quoted_identifier",
    "reserved_keyword",
    "type_func_name_keyword",
    "unreserved_keyword",
];

/// What a name has to be because of where it stands.
pub(crate) fn roles<'t>(_: Node<'t>, around: &mut dyn Iterator<Item = Node<'t>>, _: &str) -> Option<Roles> {
    let around = around.map(|each| each.kind()).find(|kind| !matches!(*kind, "ColId" | "name" | "name_list"));
    match around {
        // The name of a language or a role is none of the project.
        Some("NonReservedWord") => None,
        // `USING (id)` names a column on both sides: one of a table, or one that the statement itself has made.
        Some("join_qual") => Some(Roles::ANY | Roles::VALUE | Roles::KEY),
        _ => Some(Roles::ANY),
    }
}

/// The parser nests a list to the left, and the rules go through it in a loop.
pub(crate) const LISTS: &[&str] = &["*_list", "*List", "*_cmds", "*_params", "values_clause", "stmtmulti"];

/// A place for objects, and the name there.
type Key = (TypePath, Name);

/// Something that statements make, as it is at one moment.
struct Object {
    /// The declaration that gave it its name. Nothing if another file did.
    decl: Option<DeclId>,
    /// The path of its members.
    path: TypePath,
    /// What the file has said about its members, by their names. Nothing for one that is gone.
    parts: HashMap<Name, Option<DeclId>>,
    /// No member is left that the file has not said.
    is_whole: bool,
    /// Another file can have made it before, and then this one did not.
    is_soft: bool,
    is_doubted: bool,
    /// The table that an index goes with.
    on: Option<usize>,
    /// What the query behind a view gives.
    rows: Option<Rc<Rows>>,
}

/// An object as a statement names it.
#[derive(Clone, Copy)]
struct Named {
    key: Key,
    /// Its place among the objects of the file, if the file has said something about it.
    at: Option<usize>,
    /// Stands for the use.
    term: TermId,
    /// Nobody writes its schema, and the connection can look in another one.
    is_guess: bool,
}

/// How a statement makes something.
#[derive(Clone, Copy, Default)]
struct Making {
    is_soft: bool,
    is_whole: bool,
    /// Takes the place of what has the name: `OR REPLACE`.
    is_replacing: bool,
    /// `CREATE TEMP TABLE`
    is_temporary: bool,
}

pub(super) struct Sql<'b, 's> {
    b: &'b mut Builder<'s>,
    /// What the file has made or changed, also if it is gone. A view still has the columns of a table that is no more.
    objects: Vec<Object>,
    /// The object that has a name now. Nothing if the file has ended the last one.
    world: HashMap<Key, Option<usize>>,
    /// The places that have an object of a name, also if it is gone.
    homes: HashMap<Name, Vec<TypePath>>,
    /// The parameters of a function, by their names.
    parameters: HashMap<DeclId, Vec<(Name, DeclId)>>,
    /// The names that the file has written with capitals between quotes, each with the one in lower case, and back.
    lower: HashMap<Name, (Name, NameId)>,
    cased: HashMap<Name, Vec<Name>>,
    /// The places of the usual schemas ([`USUAL`]), and whether the file writes one of them.
    usual: [TypePath; 2],
    writes_usual: bool,
    /// What the file makes or changes in the usual place without a schema in front of the name.
    bare: HashSet<Key>,
    /// What a statement with a mistake declares. Nobody knows what the rest of it says.
    torn: HashSet<DeclId>,
    /// Terms that stand for the types of a function's parameters.
    types: HashMap<Name, TermId>,
    /// The schemas where a name without one is looked for.
    search_path: Vec<TypePath>,
    /// Whether the file has said so, only up to the end of the transaction, and whether nobody knows it any more.
    has_path: bool,
    is_path_local: bool,
    is_path_open: bool,
    /// Names that something else can have by now: a `ROLLBACK` has taken back what the file did with them.
    open: HashSet<Key>,
    /// What the transaction has changed so far, with what had the name before. Nothing outside of one.
    since_begin: Option<BTreeMap<Key, Option<DeclId>>>,
    /// Schemas that got another name, and the new names. Nobody follows what is in them.
    moved: HashSet<TypePath>,
    /// `#variable_conflict use_variable`
    is_variable_first: bool,
    /// The tables that a key refers to and nothing has made so far, each with the term of that use.
    awaited: Vec<(TermId, Key)>,
    /// The statements from here on take back what the file has done, and no other file sees their work.
    is_undoing: bool,
    /// The bodies of functions, which run when the file has.
    bodies: Vec<Body>,
    /// The tables whose triggers call a function, and the names that they give to the changed rows.
    triggers: HashMap<Key, Vec<(Row, Vec<(Name, DeclId)>)>>,
    /// Nothing that stands here runs with the file: the body of a function.
    is_idle: bool,
    /// Whether a statement runs is worked out in a `DO` block.
    is_guarded: bool,
    /// The statement has a mistake. So it ends nothing: the parser takes `DROP INDEX i ON a` of MySQL for one that drops `a`.
    is_broken: bool,
    /// Where the words end that the parser has passed over in the statement.
    passed_over: Vec<usize>,
    /// Another program makes the SQL out of this text, and can name everything in it.
    is_template: bool,
    /// The query in `WITH` that is being read. Behind its first `UNION` it can name itself. Without `RECURSIVE`, that
    /// depends on the database.
    itself: Option<(Name, DeclId, bool)>,
}

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let builder_source = builder.source;
    let mut found = found::Found::new(std::mem::take(&mut builder.given));
    let mut sql = Sql {
        b: builder,
        types: HashMap::new(),
        lower: HashMap::new(),
        cased: HashMap::new(),
        usual: usual_places(),
        writes_usual: false,
        bare: HashSet::new(),
        torn: HashSet::new(),
        objects: Vec::new(),
        world: HashMap::new(),
        homes: HashMap::new(),
        parameters: HashMap::new(),
        search_path: vec![ROOT_PATH],
        has_path: false,
        is_path_local: false,
        is_path_open: false,
        open: HashSet::new(),
        since_begin: None,
        moved: HashSet::new(),
        is_variable_first: false,
        awaited: Vec::new(),
        is_undoing: false,
        bodies: Vec::new(),
        triggers: HashMap::new(),
        is_idle: false,
        is_guarded: false,
        is_broken: false,
        passed_over: Vec::new(),
        itself: None,
        is_template: ["{{", "{%"].iter().any(|mark| builder_source.contains(mark)),
    };
    let mut cursor = root.walk();
    let all: Vec<_> = root.children(&mut cursor).collect();
    // If the parser gives up on the whole text, the words that it could not place stand between the statements.
    let is_stray = |node: &Node| root.is_error() && !matches!(node.kind(), "toplevel_stmt" | "comment");
    let is_bad = |node: &Node| node.has_error() || is_stray(node);
    for between in all.split(|node| node.kind() == ";") {
        let before = (sql.b.facts.uses.len(), sql.b.facts.decls.len());
        for (at, statement) in between.iter().copied().enumerate().filter(|(_, node)| node.is_named()) {
            if !sql.is_undoing && unread::is_start_of_down(statement, sql.b.source) {
                sql.end();
                sql.run_bodies();
                sql.is_undoing = true;
            }
            let first = (sql.b.facts.uses.len(), sql.b.facts.decls.len());
            let rows = sql.top(statement, &Env::default());
            sql.hand_out(&rows, false);
            // `CREATE TABLE a (id int) ENGINE=InnoDB`
            let is_torn =
                is_bad(&statement) || between.get(at + 1).is_some_and(|next| next.is_error() || is_stray(next));
            if is_torn {
                sql.tear(first.1);
            }
            // These parts run in the opposite order of the files, when the later ones are through.
            if sql.is_undoing || is_torn {
                sql.doubt_since(first);
            }
        }
        for stray in between.chunk_by(|one, other| is_stray(one) == is_stray(other)).filter(|part| is_stray(&part[0])) {
            sql.unread_at(stray[0].start_byte()..stray[stray.len() - 1].end_byte());
        }
        let is_broken = between.iter().any(is_bad);
        if is_broken {
            sql.declare_found(&mut found, between, before.0);
        }
        // Of `RENAME TABLE a TO b` the parser only takes `TABLE a` for a statement.
        if is_broken && sql.unread_between(between) {
            sql.doubt_since(before);
        }
    }
    if !sql.is_undoing {
        sql.end();
    }
    sql.run_bodies();
    sql.name_found(found);
    in_text_order(&mut builder.facts);
}

/// `KEY by_name (name)` of MySQL looks like a column with the type `by_name(name)`.
fn is_key_list(column: Node) -> bool {
    let is_key = child(column, &["ColId"]).and_then(|name| tree::leaves(name).pop());
    is_key.is_some_and(|word| matches!(word.kind(), "kw_key" | "kw_index"))
        && all(column, &["opt_type_modifiers"]).into_iter().any(|list| !all(list, &["ColId"]).is_empty())
}

/// A query is read from its tables outwards, so its names come in another order than in the text.
fn in_text_order(facts: &mut FileFacts) {
    let place = |each: &Use| (each.span.start, each.span.end);
    let uses = facts.uses.as_slice();
    let mut order: Vec<_> = (0..uses.len()).collect();
    order.sort_by_key(|at| place(&uses[*at]));
    let mut moved = vec![0; order.len()];
    order.iter().enumerate().for_each(|(to, from)| moved[*from] = to);
    let details = &mut *facts.details;
    details.uses.as_mut_slice().sort_by_key(place);
    for term in details.terms.as_mut_slice() {
        if let Term::Name(id) = term {
            *id = UseId::new(moved[id.index()]);
        }
    }
}

/// How a word is known that no rule reads: without its quotes and in lower case, as nobody says what it stands for.
pub(crate) fn normal(name: std::borrow::Cow<'_, str>) -> std::borrow::Cow<'_, str> {
    let plain = name.trim_matches(['"', '`', '[', ']']);
    if plain.len() == name.len() && !name.chars().any(char::is_uppercase) {
        name
    } else {
        plain.to_lowercase().into()
    }
}

/// What stands before the name of each kind of thing, so that things of two kinds never have one name.
const SPACES: [&str; 9] = ["column", "alias", "table", "function", "type", "constraint", "trigger", "policy", "schema"];

/// The name that a declaration has with another text.
pub(crate) fn known_as(facts: &FileFacts, id: DeclId, text: &str) -> Option<String> {
    let (name, own) = (facts.name(facts.decls[id].name), facts.text(facts.decls[id].name));
    let lower = own.to_lowercase();
    let is_it = |space: &str| [own, &lower].iter().any(|own| Name::new(&format!("{space}.{own}")) == name);
    SPACES.iter().find(|space| is_it(space)).map(|space| format!("{space}.{}", text.to_lowercase()))
}

/// The database has several words for some types.
fn usual_type(written: &str) -> String {
    let words: Vec<_> = written.split_whitespace().collect();
    let text = words.join(" ");
    let text = text.split('(').next().unwrap_or_default().trim();
    let usual = match text {
        "integer" | "int4" => "int",
        "bigint" => "int8",
        "smallint" => "int2",
        "character varying" => "varchar",
        "boolean" => "bool",
        "timestamp with time zone" => "timestamptz",
        "double precision" => "float8",
        other => other,
    };
    usual.to_string()
}

/// The text between the quotes of a name.
fn quoted(node: Node, source: &str) -> Option<Range<usize>> {
    let (range, text) = (node.byte_range(), &source[node.byte_range()]);
    let is_quoted = text.len() > 1 && matches!(text.as_bytes()[0], b'"' | b'`' | b'[');
    is_quoted.then(|| range.start + 1..range.end - 1)
}

/// The usual schemas of SQL Server and SQLite. That of PostgreSQL shares the place of the names without a schema, which can
/// stand for something in any of the three.
const USUAL: [&str; 2] = ["dbo", "main"];

pub(crate) fn usual_places() -> [TypePath; 2] {
    USUAL.map(schema_path)
}

/// Tells other files that this one writes one of these schemas. Most projects have none, and need not look there.
pub(crate) const WRITES_USUAL: &str = "schema.*usual";

/// The place where the objects of a schema stand.
fn schema_path(name: &str) -> TypePath {
    match name {
        "public" => ROOT_PATH,
        "temp" => temporary(),
        _ => of_values(path_of(ROOT_PATH, Name::new(&format!("schema.{name}")))),
    }
}

/// The schema of `CREATE TEMP TABLE`. Nobody knows how long something stands there.
pub(crate) fn temporary() -> TypePath {
    schema_path("pg_temp")
}

/// Stands for every name of a schema that got another one.
pub(crate) const ANY: &str = "schema.*";

/// The path of what has a name in a place.
pub(crate) fn object_path((place, name): Key) -> TypePath {
    DeclKind::Variable.side(path_of(place, name))
}

/// What the index calls a declaration, by its number in `BLOCK_KINDS` of the TypeScript side.
pub(crate) fn shown(decl: &Decl) -> DeclPresentation {
    let of = decl.flags;
    let own = match of {
        _ if marks::table(of) => 5,
        _ if marks::view(of) => 6,
        _ if marks::index(of) => 7,
        _ if marks::constraint(of) => 8,
        _ if marks::trigger(of) || decl.kind == DeclKind::Function => 9,
        _ if of.has(Flags::MEMBER) => 10,
        _ => 0,
    };
    let kind = if marks::of_type(of) { DeclKind::Type } else { decl.kind };
    DeclPresentation { kind, ending: "", expression_local: of.has(Flags::LOCAL), own }
}

impl<'s> Sql<'_, 's> {
    /// Every name without quotes is in lower case to the database.
    fn text(&self, node: Node) -> String {
        match quoted(node, self.b.source) {
            Some(text) => self.b.source[text].to_string(),
            None => self.b.source[node.byte_range()].to_lowercase(),
        }
    }

    fn named(&mut self, space: &str, node: Node) -> NameId {
        let text = self.text(node);
        let known = format!("{space}.{text}");
        let between = quoted(node, self.b.source);
        let range = between.clone().unwrap_or(node.byte_range());
        let name = self.b.name_as(&known, &self.b.source[range]);
        let lower = text.to_lowercase();
        if between.is_some() && lower != text && !self.lower.contains_key(&Name::new(&known)) {
            let other = self.b.name_as(&format!("{space}.{lower}"), &lower);
            self.lower.insert(Name::new(&known), (self.known(other), other));
            self.cased.entry(self.known(other)).or_default().push(Name::new(&known));
            self.b.facts.use_names.push((name, other));
        }
        // A new name with capitals is another one there than without quotes.
        if let Some(range) = between {
            let span = self.b.byte_span(&range);
            self.b.facts.quotes.push((name, span));
        }
        name
    }

    /// The name under which lists show an object: as it is written, with its schema and without quotes.
    fn title(&mut self, space: &str, path: &[Node]) -> NameId {
        let text = |node: &Node| &self.b.source[quoted(*node, self.b.source).unwrap_or(node.byte_range())];
        let title = path.iter().map(text).collect::<Vec<_>>().join(".");
        let known = path.last().map(|last| format!("{space}.{}", self.text(*last))).unwrap_or_default();
        self.b.name_as(&known, &title)
    }

    fn known(&self, name: NameId) -> Name {
        self.b.facts.name(name)
    }

    /// The names of the file that only differ from this one in capitals. SQLite takes them for the same.
    fn twins(&self, known: Name) -> Vec<Name> {
        let lower = self.lower.get(&known).map_or(known, |(lower, _)| *lower);
        let cased = self.cased.get(&lower).into_iter().flatten().copied();
        cased.chain([lower]).filter(|each| *each != known).collect()
    }

    /// Says that a declaration can have uses that the file does not explain.
    fn open_uses(&mut self, decls: impl IntoIterator<Item = DeclId>) {
        for decl in decls {
            self.b.facts.decls[decl].flags |= Flags::OPEN_USES;
        }
    }

    /// Takes note of a use that the file itself explains.
    fn mean(&mut self, node: Node, name: NameId, decl: DeclId, usage: Usage) -> TermId {
        let usage = if self.torn.contains(&decl) { Usage::Perhaps } else { usage };
        let id = self.b.add_use_as(node, name, Place::Bare, usage);
        self.b.facts.uses[id].lexical = Lexical::Local(decl);
        self.b.term(Term::Name(id))
    }

    /// Takes note of a use that asks what stands behind `of`, and means `hint` if nothing does.
    fn ask(&mut self, node: Node, name: NameId, of: TermId, hint: Option<DeclId>, usage: Usage) -> TermId {
        let id = self.b.add_use_as(node, name, Place::Key(of), usage);
        if let Some(decl) = hint {
            self.b.facts.uses[id].lexical = Lexical::Local(decl);
            self.b.facts.uses[id].place = Place::KeyOrName(of);
        }
        self.b.term(Term::Name(id))
    }

    /// What a use asks that certainly means nothing of the project.
    fn nothing(&mut self) -> TermId {
        let none = self.b.list(&[]);
        self.b.term(Term::Union(none))
    }

    /// Whether the parser has taken the next best word for a name: `VARCHAR` in `CREATE TABLE \`user\` (id VARCHAR(25))`.
    fn is_misnamed(&self, path: &[Node]) -> bool {
        let start = path.first().map_or(0, Node::start_byte);
        let is_behind = |end: &usize| self.b.source.get(*end..start).is_some_and(|between| between.trim().is_empty());
        self.passed_over.iter().any(is_behind)
    }

    /// A name of which nobody knows what it means.
    fn leave_open(&mut self, space: &str, node: Node) {
        let name = self.named(space, node);
        // It can be in any table, but it is no parameter that a call names.
        let any = self.b.list(&[Builder::unknown()]);
        let any = self.b.term(Term::OneOf(any));
        let any = self.b.list(&[any]);
        let any = self.b.term(Term::Union(any));
        let term = self.ask(node, name, any, None, Usage::Read);
        self.unsure(term);
    }

    /// Says that a use can also mean something that only its statement or its function knows.
    fn unsure(&mut self, term: TermId) {
        if let Term::Name(id) = self.b.facts.terms[term] {
            self.b.facts.uses[id].lexical = Lexical::Unsure;
        }
    }

    /// Where a name is looked for, and the term that says so to other files.
    fn places(&mut self, schema: Option<Node>) -> (Vec<TypePath>, TermId) {
        if let Some(schema) = schema {
            let place = schema_path(&self.text(schema));
            self.object("schema", &[schema], Usage::Qualifier);
            let mut places = vec![place];
            if self.usual.contains(&place) {
                self.writes_usual = true;
                places.push(ROOT_PATH);
            }
            return (places, self.b.term(Term::Space(place)));
        }
        let mut places = if self.is_path_open { Vec::new() } else { self.search_path.clone() };
        let each: Vec<_> = places.iter().map(|place| self.b.term(Term::Space(*place))).collect();
        let list = self.b.list(&each);
        if places.contains(&ROOT_PATH) {
            places.extend(self.usual);
        }
        (places, self.b.term(Term::OneOf(list)))
    }

    /// The object of the file that a name stands for in one of these places. One that is there comes before one that is gone.
    fn standing(&self, places: &[TypePath], known: Name) -> Option<Key> {
        let is_other = |key: &Key| places.first() != Some(&key.0) && self.is_public(*key);
        let is_written = places.first().is_some_and(|place| self.usual.contains(place));
        let all = places.iter().map(|place| (*place, known)).filter(|key| self.world.contains_key(key));
        let all: Vec<_> = all.filter(|key| !(is_written && is_other(key))).collect();
        all.iter().find(|key| self.now(**key).is_some()).or(all.first()).copied()
    }

    /// Whether the file only speaks of it with `public` in front.
    fn is_public(&self, key: Key) -> bool {
        key.0 == ROOT_PATH && !self.bare.contains(&key)
    }

    fn public_mark(&self, key: Key) -> Mark {
        if self.is_public(key) {
            marks::PUBLIC
        } else {
            marks::NONE
        }
    }

    /// Whether nobody can say which object of the file has a name by now.
    fn is_open(&self, known: Name, places: &[TypePath], is_bare: bool) -> bool {
        let homes = self.homes.get(&known).filter(|_| is_bare).map_or(&[][..], |homes| &homes[..]);
        let found = places.iter().find(|place| self.world.contains_key(&(**place, known)));
        // `public.a` and `dbo.a` are two tables, and `a` is another one of them in each database.
        let is_usual = |home: &&TypePath| **home == ROOT_PATH || self.usual.contains(home);
        let usual = homes.iter().filter(is_usual).filter(|home| self.now((**home, known)).is_some()).count();
        let is_unclear = usual > 1 || homes.len() > 1 && (self.is_path_open || homes.contains(&temporary()));
        let is_moved = found.is_none() && places.iter().any(|place| self.moved.contains(place));
        let only = if let [only] = homes { Some(only) } else { None };
        is_unclear || is_moved || found.or(only).is_some_and(|place| self.open.contains(&(*place, known)))
    }

    /// Takes note of the use of an object.
    fn object(&mut self, space: &str, path: &[Node], usage: Usage) -> Option<Named> {
        // Nobody knows what `{{ ref('orders') }}` leads to.
        let (last, before) = tree::whole(path).filter(|(last, _)| !self.text(**last).starts_with("{{"))?;
        let name = self.named(space, *last);
        let (places, of) = if space == "schema" {
            (vec![ROOT_PATH], self.b.term(Term::Space(ROOT_PATH)))
        } else {
            self.places(before.last().copied())
        };
        let known = self.known(name);
        let found = self.standing(&places, known);
        // If the file has made it under a name with other capitals, only SQLite finds it.
        let twins = if found.is_none() { self.twins(known) } else { Vec::new() };
        let twins =
            twins.iter().filter_map(|twin| self.standing(&places, *twin)).filter(|key| self.now(*key).is_some());
        let twins: Vec<_> = twins.collect();
        if !twins.is_empty() || self.is_open(known, &places, before.is_empty() && space != "schema") {
            // What had the name last in the file is likely.
            let homes = self.homes.get(&known).into_iter().flatten();
            let keys = places.iter().chain(homes).map(|place| (*place, known)).chain(twins);
            let all: Vec<_> = keys.filter_map(|key| self.now(key)).filter_map(|at| self.objects[at].decl).collect();
            self.open_uses(all.iter().copied());
            let of = self.b.term(Term::Either(of, Builder::unknown()));
            self.ask(*last, name, of, all.first().copied(), Usage::Perhaps);
            return None;
        }
        // Nobody writes the schema if the connection says where names are looked for.
        let home =
            self.homes.get(&known).and_then(|homes| if let [only] = homes[..] { Some((only, known)) } else { None });
        let home = home.filter(|_| found.is_none() && before.is_empty() && space != "schema");
        let key = found.or(home).unwrap_or((places.first().copied().unwrap_or(self.search_path[0]), known));
        let at = self.world.get(&key).copied();
        if at.is_none() && before.is_empty() {
            self.bare.insert(key);
        }
        let term = match at {
            Some(None) => {
                let nothing = self.nothing();
                self.ask(*last, name, nothing, None, usage)
            }
            Some(Some(at)) => {
                let object = &self.objects[at];
                let usage = if object.is_doubted { Usage::Perhaps } else { usage };
                match object.decl {
                    Some(decl) if !object.is_soft && home.is_none() => self.mean(*last, name, decl, usage),
                    // If no other file has it, a text that nobody reads can have made it.
                    None if object.is_doubted => {
                        let of = self.b.term(Term::Either(of, Builder::unknown()));
                        self.ask(*last, name, of, None, usage)
                    }
                    hint => self.ask(*last, name, of, hint, usage),
                }
            }
            None => self.ask(*last, name, of, None, usage),
        };
        Some(Named { key, at: at.flatten(), term, is_guess: home.is_some() })
    }

    /// Declares something at the top of the file, or a member of it.
    fn declare(
        &mut self,
        node: Node,
        name: NameId,
        kind: DeclKind,
        mark: Mark,
        flags: Flags,
        container: TypePath,
    ) -> DeclId {
        let flags = flags | if self.is_undoing { Flags::REPLACED } else { Flags::default() };
        let flags = flags | if self.is_template { Flags::OPEN_USES } else { Flags::default() };
        let decl = self.b.declare_at(node, name, kind, flags | mark, Builder::module_scope(), container);
        // A file gives tables and routines to others. A column belongs to its table, and a schema or a type holds them.
        let each = &mut self.b.facts.decls[decl];
        let is_given =
            [marks::table, marks::view, marks::index, marks::trigger].iter().any(|is_one| is_one(each.flags));
        if !is_given && kind != DeclKind::Function {
            each.flags |= Flags::IMPLICIT_PRIVATE;
        }
        let word = self.text(node).to_lowercase();
        self.also_known(decl, &word);
        self.also_lower(decl);
        decl
    }

    /// What is written with capitals between quotes can be used without them in SQLite.
    fn also_lower(&mut self, decl: DeclId) {
        let lower = self.lower.get(&self.known(self.b.facts.decls[decl].name)).map(|(_, lower)| *lower);
        self.b.facts.also.extend(lower.map(|lower| (decl, lower)));
    }

    /// Counts uses under another name for a declaration: one of another kind, or a word that no rule reads.
    fn also_known(&mut self, decl: DeclId, known: &str) {
        let text = self.b.facts.text(self.b.facts.decls[decl].name).to_string();
        let word = self.b.name_as(known, &text);
        self.b.facts.also.push((decl, word));
    }

    /// Makes an object, unless it is there already. Says whether it was.
    fn make(&mut self, space: &str, mark: Mark, path: &[Node], making: Making) -> Option<(Key, bool)> {
        let (last, before) = tree::whole(path).filter(|_| !self.is_misnamed(path))?;
        let name = self.named(space, *last);
        let place = match before.last() {
            Some(schema) => self.places(Some(*schema)).0[0],
            None if making.is_temporary => temporary(),
            None => self.search_path[0],
        };
        let key = (place, self.known(name));
        if before.is_empty() {
            self.bare.insert(key);
        } else {
            self.bare.remove(&key);
        }
        if !making.is_soft {
            self.open.remove(&key);
        }
        if making.is_soft && self.now(key).is_some() {
            self.object(space, path, Usage::Read);
            return Some((key, true));
        }
        let is_gone = self.world.contains_key(&key);
        let is_soft = making.is_soft && !is_gone;
        let old = self.now(key).and_then(|at| self.objects[at].decl).filter(|_| making.is_replacing);
        let is_ended = self.world.get(&key) == Some(&None);
        self.take(key);
        let title = self.title(space, path);
        let decl = self.declare(*last, title, DeclKind::Variable, mark, Flags::EXPORTED, place);
        let public = self.public_mark(key);
        self.b.facts.decls[decl].flags |= public;
        // Every table is a type as well.
        if space == "table" {
            let known = format!("type.{}", self.text(*last));
            self.also_known(decl, &known);
        }
        let flags = &mut self.b.facts.decls[decl].flags;
        // A statement that finds the name taken fails, so what was there before stays.
        if !making.is_replacing && !is_gone {
            *flags |= marks::SOFT;
        }
        if making.is_whole {
            *flags |= marks::WHOLE;
        }
        // `bit` and `json` are types of the language as well.
        if tree::leaves(*last).iter().any(|leaf| leaf.kind().starts_with("kw_")) {
            *flags |= Flags::OPEN_USES;
        }
        if making.is_replacing && !is_ended && !marks::index(self.b.facts.decls[decl].flags) {
            self.goes_on(decl, old);
        }
        let path = object_path(key);
        self.put(key, Object { decl: Some(decl), is_whole: making.is_whole, is_soft, ..Object::at(path) });
        Some((key, false))
    }

    /// Says that a declaration replaces what has the name, also in this file.
    fn goes_on(&mut self, decl: DeclId, old: Option<DeclId>) {
        let decls = &mut self.b.facts.decls;
        decls[decl].flags |= marks::REPLACING;
        if let Some(old) = old {
            decls[decl].flags |= marks::CONTINUES;
            // Later uses name the same thing, and its list stops at this statement.
            decls[old].flags |= Flags::OPEN_USES;
        }
    }

    /// Whoever runs a query knows the names of its results, and so does everybody who uses a view.
    fn hand_out(&mut self, rows: &Rows, is_view: bool) {
        for decl in rows.all_labels() {
            let flags = &mut self.b.facts.decls[decl].flags;
            if flags.has(Flags::LOCAL) {
                *flags |= marks::PASSED;
                if is_view {
                    flags.remove(Flags::LOCAL | Flags::OUTLINE_HIDDEN);
                }
            }
        }
    }

    fn now(&self, key: Key) -> Option<usize> {
        self.world.get(&key).copied().flatten()
    }

    fn put(&mut self, key: Key, object: Object) -> usize {
        self.objects.push(object);
        let at = self.objects.len() - 1;
        self.world.insert(key, Some(at));
        let homes = self.homes.entry(key.1).or_default();
        if !homes.contains(&key.0) {
            homes.push(key.0);
        }
        at
    }

    /// Nothing outside of the file finds these any more, unless it only takes them back.
    fn hide(&mut self, decls: impl IntoIterator<Item = DeclId>) {
        if self.is_undoing {
            return;
        }
        for decl in decls {
            self.b.facts.decls[decl].flags |= Flags::REPLACED;
        }
    }

    /// Ends what has a name, with everything that belongs to it.
    fn take(&mut self, key: Key) {
        self.note_change(key);
        let Some(at) = self.world.insert(key, None).flatten() else { return };
        let object = &self.objects[at];
        let decls: Vec<_> = object.decl.into_iter().chain(object.parts.values().copied().flatten()).collect();
        self.hide(decls);
        let goes_with = |(each, now): (&Key, &Option<usize>)| {
            now.is_some_and(|now| self.objects[now].on == Some(at)).then_some(*each)
        };
        let others: Vec<_> = self.world.iter().filter_map(goes_with).collect();
        others.into_iter().for_each(|other| self.take(other));
    }

    /// Remembers what had a name before the transaction.
    fn note_change(&mut self, key: Key) {
        let was = self.now(key).and_then(|at| self.objects[at].decl);
        self.since_begin.iter_mut().for_each(|keys| {
            keys.entry(key).or_insert(was);
        });
    }

    /// An object that a statement changes, also if another file has made it.
    fn changed(&mut self, key: Key) -> &mut Object {
        self.note_change(key);
        let at = self.now(key).unwrap_or_else(|| self.put(key, Object::at(object_path(key))));
        &mut self.objects[at]
    }

    /// Gives an object another name, under which it goes on with all that it has.
    fn rename(&mut self, space: &str, mark: Mark, path: &[Node], to: Node) {
        let Some(named) = self.object(space, path, Usage::Read) else { return };
        let (_, places) = self.places(None);
        let name = self.named(space, to);
        let key = (named.key.0, self.known(name));
        self.changed(named.key);
        if self.is_guarded || self.is_broken {
            self.changed(named.key).is_doubted = true;
            self.changed(key).is_doubted = true;
            return self.leave_open(space, to);
        }
        let Some(at) = self.world.insert(named.key, None).flatten() else { return };
        self.hide(self.objects[at].decl);
        self.take(key);
        if !self.is_public(named.key) {
            self.bare.insert(key);
        }
        let decl = self.declare(to, name, DeclKind::Variable, mark, Flags::EXPORTED, key.0);
        let public = self.public_mark(key);
        self.b.facts.decls[decl].flags |= public;
        // Another file finds the members that it had before under the old name.
        let was = self.b.term(Term::Either(named.term, places));
        self.b.facts.decls[decl].typing = Typing::Value(was);
        let new = object_path(key);
        let object = &mut self.objects[at];
        (object.decl, object.path) = (Some(decl), new);
        for part in object.parts.values().flatten().filter(|_| !self.is_undoing) {
            self.b.facts.decls[*part].container = new;
        }
        self.world.insert(key, Some(at));
    }

    /// Gives an object a member, unless it has one of the name.
    fn add_part(&mut self, space: &str, mark: Mark, node: Node, to: Key, making: Making) {
        let name = self.named(space, node);
        let known = self.known(name);
        let object = self.changed(to);
        let (path, is_whole, table) = (object.path, object.is_whole, object.decl);
        let old = object.parts.get(&known).copied();
        if let (true, Some(Some(decl))) = (making.is_soft, old) {
            self.mean(node, name, decl, Usage::Read);
            return;
        }
        self.hide(old.flatten());
        let decl = self.declare(node, name, DeclKind::Variable, mark, Flags::MEMBER, path);
        let public = self.public_mark(to);
        self.b.facts.decls[decl].flags |= public;
        // `ADD COLUMN` fails if the table has one of the name.
        match old {
            Some(None) => {}
            _ if making.is_replacing => self.goes_on(decl, old.flatten()),
            Some(_) => {}
            None if !is_whole => self.b.facts.decls[decl].flags |= marks::SOFT,
            None if table.is_some_and(|table| marks::soft(self.b.facts.decls[table].flags)) => {
                self.b.facts.decls[decl].flags |= marks::REPEATED
            }
            None => {}
        }
        self.changed(to).parts.insert(known, Some(decl));
    }

    fn take_part(&mut self, space: &str, node: Node, of: Key) {
        let name = self.named(space, node);
        let known = self.known(name);
        if !self.is_guarded && !self.is_broken {
            let old = self.changed(of).parts.insert(known, None);
            self.hide(old.flatten());
        }
    }

    /// Says at the end of the file which names it has ended, and what nobody can know about the others.
    fn end(&mut self) {
        self.meet_awaited();
        let mut said = Vec::new();
        for ((place, name), now) in &self.world {
            let public = self.public_mark((*place, *name));
            let (own, member) = (Flags::UNLISTED | public, Flags::UNLISTED | Flags::MEMBER | public);
            match now.map(|at| &self.objects[at]) {
                None => said.push((*place, *name, own | marks::GONE, None)),
                Some(object) => {
                    if object.is_doubted || object.path != object_path((*place, *name)) {
                        said.push((*place, *name, own | marks::DOUBTED, None));
                    }
                    let ended = object.parts.iter().filter(|(_, part)| part.is_none() && !object.is_whole);
                    said.extend(ended.map(|(part, _)| (object.path, *part, member | marks::GONE, None)));
                    if let (Some((lower, _)), Some(decl)) = (self.lower.get(name), object.decl) {
                        said.push((*place, *lower, own | marks::CASED, Some(query::Known::Here(decl))));
                    }
                    let cased =
                        object.parts.iter().filter_map(|(part, decl)| Some((self.lower.get(part)?.0, (*decl)?)));
                    said.extend(cased.map(|(lower, decl)| {
                        (object.path, lower, member | marks::CASED, Some(query::Known::Here(decl)))
                    }));
                    let rows = object.rows.as_ref().filter(|_| object.decl.is_some());
                    // The list of names behind `AS` and `DROP COLUMN` say something else.
                    let is_passed = |name: &Name| match object.parts.get(name) {
                        Some(Some(decl)) => self.b.facts.decls[*decl].container != object.path,
                        known => known.is_none(),
                    };
                    let passed = rows.iter().flat_map(|rows| &rows.own).filter(|(name, _)| is_passed(name));
                    said.extend(passed.map(|(name, known)| (object.path, *name, member | marks::PASSED, Some(*known))));
                }
            }
        }
        if !self.moved.is_empty() {
            let any = self.b.name_as(ANY, "*");
            let any = self.known(any);
            said.extend(self.moved.iter().map(|place| (*place, any, Flags::UNLISTED | marks::DOUBTED, None)));
        }
        if self.writes_usual {
            let usual = self.b.name_as(WRITES_USUAL, "*");
            said.push((ROOT_PATH, self.known(usual), Flags::UNLISTED | marks::DOUBTED, None));
        }
        said.sort_unstable_by_key(|(place, name, ..)| (*place, *name));
        let names: HashMap<Name, NameId> = self.b.facts.names.iter().map(|(id, name)| (name, id)).collect();
        for (container, known, flags, passed) in said {
            // Every name of the world has a word in the text, unless only a text without rules spells it.
            let Some(&known) = names.get(&known) else { continue };
            let typing = match passed.map(|passed| self.passed(passed)) {
                None => Typing::Unknown,
                Some(Some(from)) => Typing::Value(from),
                Some(None) => continue,
            };
            self.note(known, container, flags, typing);
        }
    }

    /// Where a column comes from, as another file can follow it: the declaration itself, or the tables that can have it.
    fn passed(&mut self, known: query::Known) -> Option<TermId> {
        let mut id = match known {
            query::Known::Here(decl) => return Some(self.b.term(Term::Space(self.b.facts.decls[decl].stable))),
            query::Known::Same(id) => id,
            _ => return None,
        };
        let levels = loop {
            let Use { place: Place::Key(of) | Place::KeyOrName(of), lexical, .. } = self.b.facts.uses[id] else {
                return None;
            };
            match self.b.facts.terms[of] {
                _ if matches!(lexical, Lexical::Local(_)) => return None,
                Term::Cast(same) => {
                    id = if let Term::Name(same) = self.b.facts.terms[same] { same } else { return None }
                }
                Term::Union(levels) => break levels,
                _ => return None,
            }
        };
        let mut tables = Vec::new();
        for level in self.b.facts.list(levels).to_vec() {
            let Term::OneOf(level) = self.b.facts.terms[level] else { return None };
            tables.extend_from_slice(self.b.facts.list(level));
        }
        let tables: Vec<_> = tables.into_iter().map(|table| self.located(table)).collect();
        let tables = self.b.list(&tables);
        Some(self.b.term(Term::OneOf(tables)))
    }

    /// A use of a table with the places where it is looked for, which no other file knows from its name.
    fn located(&mut self, table: TermId) -> TermId {
        let places = match self.b.facts.terms[table] {
            Term::Name(id) => {
                if let Place::Key(of) | Place::KeyOrName(of) = self.b.facts.uses[id].place {
                    of
                } else {
                    Builder::unknown()
                }
            }
            _ => Builder::unknown(),
        };
        self.b.term(Term::Either(table, places))
    }

    /// Tells other files what holds for a name when this one has run.
    fn note(&mut self, name: NameId, container: TypePath, flags: Properties, typing: Typing) {
        let key = (container, self.known(name));
        let path = object_path(key);
        self.b.facts.decls.push(Decl {
            name,
            span: Span { start: 0, end: 0 },
            doc: None,
            kind: DeclKind::Variable,
            meaning: Meaning::VALUE,
            flags,
            scope: Builder::module_scope(),
            container,
            path,
            stable: hash_of((path, "state", marks::gone(flags), marks::cased(flags))),
            visible_from: 0,
            typing,
            signature: None,
            narrows: None,
            implementation: None,
        });
    }

    /// Reads a statement, and gives the columns of its result.
    fn top(&mut self, node: Node, env: &Env) -> Rows {
        if node.is_error() {
            self.broken(node);
            return Rows::unread();
        }
        let Some(mut statement) = tree::first(node) else { return Rows::unread() };
        while matches!(statement.kind(), "stmt" | "PreparableStmt") {
            let Some(inner) = tree::first(statement) else { return Rows::unread() };
            statement = inner;
        }
        self.b.arrive(statement);
        let first = (self.b.facts.uses.len(), self.b.facts.decls.len());
        let was_broken = std::mem::replace(&mut self.is_broken, node.has_error());
        let errors = if self.is_broken { tree::errors(statement) } else { Vec::new() };
        let has_word = |error: &&Node| self.b.source[error.byte_range()].contains(char::is_alphabetic);
        let passed_over = errors.iter().filter(has_word).map(Node::end_byte).collect();
        let was_passed_over = std::mem::replace(&mut self.passed_over, passed_over);
        let rows = if query::QUERIES.contains(&statement.kind()) {
            self.result(statement, env)
        } else {
            self.statement(statement, env);
            Rows::unread()
        };
        // What the parser could not place can hold a statement of its own.
        for broken in errors {
            self.broken(broken);
        }
        self.passed_over = was_passed_over;
        if std::mem::replace(&mut self.is_broken, was_broken) {
            self.doubt_since(first);
        }
        rows
    }

    /// Makes everything likely that a statement with a mistake has declared.
    fn tear(&mut self, first: usize) {
        let is_new = |decl: &DeclId| decl.index() >= first;
        self.objects.iter_mut().rev().take_while(|object| object.decl.as_ref().is_none_or(is_new)).for_each(|object| {
            object.is_doubted |= object.decl.is_some();
        });
        self.torn.extend(self.b.facts.decls.ids().skip(first));
    }

    /// Nothing is certain in a statement with a mistake, and nothing in it can get another name. T-SQL needs no `;`, and
    /// then the parser takes two for one.
    fn doubt_since(&mut self, (first, first_decl): (usize, usize)) {
        for each in &mut self.b.facts.decls.as_mut_slice()[first_decl..] {
            each.flags |= Flags::OPEN_USES;
        }
        for each in &mut self.b.facts.uses.as_mut_slice()[first..] {
            // Only the word for a schema is the same wherever the statement ends.
            let is_found = match each.place {
                Place::Bare => true,
                Place::Key(_) | Place::KeyOrName(_) => each.usage != Usage::Qualifier,
                _ => false,
            };
            if is_found {
                each.usage = Usage::Perhaps;
            }
        }
    }

    fn making(&self, node: Node) -> Making {
        let is_replacing = has(node, "opt_or_replace") || has(node, "kw_replace");
        let is_temporary = has(node, "OptTemp");
        Making { is_soft: has(node, "kw_exists") || self.is_guarded, is_whole: false, is_replacing, is_temporary }
    }

    fn row(&self, of: Option<Named>) -> Row {
        of.map_or(Row::unknown(), Row::of_table)
    }

    fn relation(&mut self, node: Option<Node>) -> Option<Named> {
        self.object("table", &words(node?), Usage::Read)
    }

    fn relations(&mut self, node: Node) {
        for name in all(node, &["qualified_name"]) {
            self.relation(Some(name));
        }
    }

    /// Reads a statement that is no query.
    fn define(&mut self, node: Node, env: &Env) {
        let making = self.making(node);
        match node.kind() {
            "CreateSchemaStmt" => {
                if let Some(name) = child(node, &["ColId"]).or_else(|| all(node, &["ColId"]).first().copied()) {
                    self.make("schema", marks::NONE, &[name], making);
                }
                for inner in all(node, &["schema_stmt"]).into_iter().filter_map(tree::first) {
                    self.statement(inner, env);
                }
            }
            "CreateStmt" | "CreateForeignTableStmt" => self.create_table(node, making),
            "CreateAsStmt" | "ViewStmt" | "CreateMatViewStmt" => self.create_view(node, making),
            "IndexStmt" => self.create_index(node, making),
            "CreateSeqStmt" | "AlterSeqStmt" => {
                let name = child(node, &["qualified_name"]);
                match name.filter(|_| node.kind() == "CreateSeqStmt") {
                    Some(name) => drop(self.make("table", marks::NONE, &words(name), making)),
                    None => drop(self.relation(name)),
                }
                self.owners(node);
            }
            "CreateDomainStmt" => {
                let name = child(node, &["any_name"]).map(words).unwrap_or_default();
                self.make("type", marks::TYPE, &name, making);
                self.walk_all(parts(node).filter(|part| part.kind() != "any_name"), env);
            }
            "DefineStmt" => self.create_type(node),
            "CreateFunctionStmt" => self.create_function(node),
            "CreateTrigStmt" => self.create_trigger(node),
            "CreatePolicyStmt" | "AlterPolicyStmt" => {
                let table = self.relation(child(node, &["qualified_name"]));
                let name = child(node, &["name"]);
                if let (Some(table), Some(name)) = (table, name) {
                    if node.kind() == "CreatePolicyStmt" {
                        self.add_part("policy", marks::CONSTRAINT, name, table.key, Making::default());
                    } else {
                        self.part("policy", name, &self.row(Some(table)));
                    }
                }
                let env = Env::of(self.row(table));
                self.walk_all(parts(node).filter(|part| part.kind().contains("Optional")), &env);
            }
            "RenameStmt" => self.rename_any(node),
            "AlterTableStmt" => self.alter_table(node),
            "DropStmt" => self.drop_any(node),
            "RemoveFuncStmt" | "RemoveAggrStmt" => {
                for function in all(node, &["function_with_argtypes", "aggregate_with_argtypes"]) {
                    self.drop_function(function);
                }
            }
            "DoStmt" => self.run_block(node),
            "VariableSetStmt" => self.set_search_path(node),
            "VariableResetStmt" | "DiscardStmt" => {
                let text = self.b.source[node.byte_range()].to_lowercase();
                if self.has_path && (text.contains("search_path") || text.contains("all")) {
                    (self.is_path_open, self.search_path) = (true, vec![ROOT_PATH]);
                }
            }
            "TransactionStmt" | "TransactionStmtLegacy" => self.transaction(node),
            "CopyStmt" => {
                let table = self.relation(child(node, &["qualified_name"]));
                let row = self.row(table);
                self.columns(node, &row);
                self.walk_all(parts(node).filter(|part| part.kind() == "PreparableStmt"), env);
            }
            "CreateExtensionStmt" | "CreateRoleStmt" => {}
            _ => self.mention(node, env),
        }
    }

    /// `ROLLBACK` takes back what has happened since `BEGIN`, and a part of it behind a `SAVEPOINT`.
    fn transaction(&mut self, node: Node) {
        let has_one = |words: &[&str]| words.iter().any(|word| has(node, word));
        if has_one(&["kw_rollback", "kw_abort"]) {
            self.is_path_open |= self.has_path;
            for (key, was) in self.since_begin.take().unwrap_or_default() {
                self.take(key);
                if let Some(decl) = was {
                    self.b.facts.decls[decl].flags.remove(Flags::REPLACED);
                    self.put(key, Object { decl: Some(decl), ..Object::at(object_path(key)) });
                }
                self.changed(key).is_doubted = true;
                self.open.insert(key);
            }
            self.since_begin = has_one(&["kw_to"]).then(BTreeMap::new);
        } else if has_one(&["kw_begin", "kw_start"]) {
            self.since_begin = Some(BTreeMap::new());
        } else if has_one(&["kw_commit", "kw_end"]) {
            self.since_begin = None;
            if self.is_path_local {
                (self.is_path_open, self.search_path) = (true, vec![ROOT_PATH]);
            }
        }
    }

    fn set_search_path(&mut self, node: Node) {
        if !self.b.source[node.byte_range()].to_lowercase().contains("search_path") {
            return;
        }
        self.is_path_open |= self.has_path;
        (self.has_path, self.is_path_local) = (true, self.is_path_local || has(node, "kw_local"));
        let values = all(node, &["var_value"]);
        let name = |value: &Node| self.b.source[value.byte_range()].trim_matches(['\'', '"']).to_lowercase();
        let places: Vec<_> = values.iter().map(name).filter(|name| !name.is_empty() && name != "pg_catalog").collect();
        self.search_path = places.iter().map(|name| schema_path(name)).collect();
        if self.search_path.is_empty() {
            self.search_path.push(ROOT_PATH);
        }
    }

    /// `OWNED BY orders.id`
    fn owners(&mut self, node: Node) {
        for name in all(node, &["SeqOptElem"]).into_iter().filter_map(|option| child(option, &["any_name"])) {
            self.column_path(&words(name));
        }
    }

    /// `orders.id`, outside of any query.
    fn column_path(&mut self, path: &[Node]) {
        let Some((column, table)) = path.split_last().filter(|(_, table)| !table.is_empty()) else { return };
        let table = self.object("table", table, Usage::Read);
        let row = self.row(table);
        self.part("column", *column, &row);
    }

    /// The columns that a form lists.
    fn columns(&mut self, node: Node, of: &Row) {
        for name in all(node, &["columnElem"]).into_iter().filter_map(tree::first) {
            self.part("column", name, of);
        }
    }

    fn create_table(&mut self, node: Node, making: Making) {
        let mut names = parts(node).filter(|part| part.kind() == "qualified_name");
        let (Some(name), whole) = (names.next(), names.next()) else { return };
        let elements = all(node, &["TableElement", "TypedTableElement"]);
        let others = all(node, &["OptInherit", "TableLikeClause"]);
        let is_whole = whole.is_none() && others.is_empty() && !has(node, "kw_of");
        let Some((key, is_old)) = self.make("table", marks::TABLE, &words(name), Making { is_whole, ..making }) else {
            return;
        };
        // It has the columns of these as well.
        let others = others.into_iter().flat_map(|other| all(other, &["qualified_name"])).chain(whole);
        let others: Vec<_> = others.filter_map(|other| self.relation(Some(other))).map(Row::of_table).collect();
        if !others.is_empty() {
            self.pass_on(key, Rows::of_rows(others));
        }
        fn defined<'t>(element: &Node<'t>) -> Option<Node<'t>> {
            child(*element, &["columnDef", "columnOptions"]).filter(|column| !is_key_list(*column))
        }
        for name in elements.iter().filter_map(defined).filter_map(|column| child(column, &["ColId"])) {
            self.add_part("column", marks::NONE, name, key, Making { is_soft: is_old, ..Making::default() });
        }
        let row = self.own_row(key);
        for element in &elements {
            match defined(element) {
                Some(column) => self.column_rest(column, key, &row),
                None => self.constraints(*element, key, &row),
            }
        }
        for part in all(node, &["part_elem"]) {
            self.indexed(part, &row);
        }
    }

    /// A table that the file knows, without a use of its name.
    fn own_row(&self, key: Key) -> Row {
        Row::of_table(Named { key, at: self.now(key), term: Builder::unknown(), is_guess: false })
    }

    /// The type and the constraints behind the name of a column.
    fn column_rest(&mut self, column: Node, key: Key, row: &Row) {
        let env = Env::of(row.clone());
        for part in parts(column) {
            match part.kind() {
                "Typename" => self.walk(part, &env),
                "ColQualList" => items(part).into_iter().for_each(|each| self.constraint(each, key, row)),
                _ => {}
            }
        }
    }

    fn constraints(&mut self, element: Node, key: Key, row: &Row) {
        for constraint in all(element, &["TableConstraint"]) {
            self.constraint(constraint, key, row);
        }
    }

    fn constraint(&mut self, node: Node, key: Key, row: &Row) {
        // Around a mistake the parser takes some other word for the name.
        if let Some(name) = child(node, &["name"]).filter(|_| !node.has_error()) {
            self.add_part("constraint", marks::CONSTRAINT, name, key, Making::default());
        }
        let Some(rule) = child(node, &["ConstraintElem", "ColConstraintElem"]) else { return };
        let env = Env::of(row.clone());
        let mut other = None;
        for part in parts(rule) {
            match part.kind() {
                "columnList" => self.columns(part, row),
                "qualified_name" => {
                    let table = self.relation(Some(part));
                    if let Some(Named { key, at: None, term, .. }) = table {
                        self.awaited.push((term, key));
                    }
                    other = Some(self.row(table));
                }
                "opt_column_list" | "opt_column_and_period_list" => {
                    if let Some(other) = &other {
                        self.columns(part, other);
                    }
                }
                "ExclusionConstraintList" => {
                    all(part, &["index_elem"]).into_iter().for_each(|each| self.indexed(each, row));
                }
                _ => self.walk(part, &env),
            }
        }
    }

    /// SQLite and MySQL let a key refer to a table that a later statement makes. PostgreSQL refuses that.
    fn meet_awaited(&mut self) {
        for (term, key) in std::mem::take(&mut self.awaited) {
            let Some(decl) = self.now(key).and_then(|at| self.objects[at].decl) else { continue };
            let Term::Name(id) = self.b.facts.terms[term] else { continue };
            let each = &mut self.b.facts.uses[id];
            if let Place::Key(of) = each.place {
                (each.place, each.lexical, each.usage) = (Place::KeyOrName(of), Lexical::Local(decl), Usage::Perhaps);
            }
        }
    }

    /// What an index or a partition is made of: a column, or an expression.
    fn indexed(&mut self, node: Node, row: &Row) {
        match child(node, &["ColId"]) {
            Some(name) => self.part("column", name, row),
            None => self.walk_all(parts(node), &Env::of(row.clone())),
        }
    }

    fn create_index(&mut self, node: Node, making: Making) {
        let table = self.relation(child(node, &["relation_expr"]));
        let row = self.row(table);
        if let Some(name) = child(node, &["name", "opt_single_name"]) {
            // An index stands in the schema of its table.
            let before = child(node, &["relation_expr"]).map(words).unwrap_or_default();
            let place = before.len().checked_sub(2).map(|at| schema_path(&self.text(before[at])));
            let place = vec![place.unwrap_or(self.search_path[0])];
            let path = std::mem::replace(&mut self.search_path, place);
            // The indexes of an older table are gone with it.
            let on = table.and_then(|table| table.at);
            let is_new = on.is_some_and(|at| self.objects[at].decl.is_some() && !self.objects[at].is_soft);
            let making = Making { is_soft: making.is_soft && !is_new, is_whole: true, is_replacing: is_new, ..making };
            if let Some((key, false)) = self.make("table", marks::INDEX, &words(name), making) {
                let object = self.changed(key);
                object.on = on;
                if let (Some(decl), Some(table)) = (object.decl, table) {
                    self.b.facts.decls[decl].typing =
                        Typing::Value(self.b.term(Term::Either(table.term, Builder::unknown())));
                }
            }
            self.search_path = path;
        }
        for part in all(node, &["index_elem"]) {
            self.indexed(part, &row);
        }
        self.walk_all(parts(node).filter(|part| part.kind() == "where_clause"), &Env::of(row));
    }

    fn create_view(&mut self, node: Node, making: Making) {
        let target = child(node, &["create_as_target", "create_mv_target"]).unwrap_or(node);
        let Some(name) = child(target, &["qualified_name"]) else { return };
        let scope = self.b.enter(ScopeKind::Block, self.b.byte_span(&node.byte_range()));
        let rows = child(node, &["SelectStmt"]).map(|query| self.query(query, &Env::default()));
        self.b.leave();
        let mark = if node.kind() == "CreateAsStmt" { marks::TABLE } else { marks::VIEW };
        let Some((key, false)) = self.make("table", mark, &words(name), making) else { return };
        let mut rows = rows.unwrap_or(Rows::unread());
        let list = child(target, &["opt_column_list", "columnList"]);
        let names = list.into_iter().flat_map(|list| all(list, &["columnElem"])).filter_map(tree::first);
        let mut own = Vec::new();
        for column in names {
            self.add_part("column", marks::NONE, column, key, Making::default());
            own.push(column);
        }
        rows.own.drain(..own.len().min(rows.own.len()));
        // Other files find the columns that the query itself names.
        let (path, public) = (self.changed(key).path, self.public_mark(key));
        for (known, decl) in rows.labels() {
            let decl = &mut self.b.facts.decls[decl];
            if decl.scope == scope {
                decl.flags |= Flags::MEMBER;
                decl.flags.remove(Flags::LOCAL | Flags::OUTLINE_HIDDEN);
                decl.flags |= public;
                decl.container = path;
                if self.is_undoing {
                    decl.flags |= Flags::REPLACED;
                }
            }
            let object = self.changed(key);
            object.parts.entry(known).or_insert(None);
        }
        for (known, decl) in rows.labels() {
            self.changed(key).parts.insert(known, Some(decl));
        }
        self.hand_out(&rows, true);
        self.pass_on(key, rows);
    }

    /// Gives an object the columns of a query. `SELECT *` passes on whatever its tables have.
    fn pass_on(&mut self, key: Key, rows: Rows) {
        let tables: Vec<_> = rows.tables().into_iter().map(|table| self.located(table)).collect();
        if let (Some(decl), false) = (self.changed(key).decl, tables.is_empty()) {
            let tables = self.b.list(&tables);
            self.b.facts.decls[decl].typing = Typing::Value(self.b.term(Term::OneOf(tables)));
        }
        self.changed(key).rows = Some(Rc::new(rows));
    }

    fn create_type(&mut self, node: Node) {
        if has(node, "kw_type") {
            let name = child(node, &["any_name"]).map(words).unwrap_or_default();
            let Some((key, _)) = self.make("type", marks::TYPE, &name, Making { is_whole: true, ..Making::default() })
            else {
                return;
            };
            for field in all(node, &["TableFuncElement"]) {
                if let Some(name) = child(field, &["ColId"]) {
                    self.add_part("column", marks::NONE, name, key, Making::default());
                }
                self.walk_all(parts(field).filter(|part| part.kind() == "Typename"), &Env::default());
            }
        } else if has(node, "kw_aggregate") {
            let Some(name) = child(node, &["func_name"]) else { return };
            let given = child(node, &["aggr_args"]);
            let types = given.map_or(String::new(), |given| self.types(given));
            self.make_function(&words(name), types, 0, None, has(node, "opt_or_replace"));
            let given = given.map_or(Vec::new(), |given| all(given, &["Typename"]));
            let count = given.len() as u16;
            self.walk_all(given.into_iter(), &Env::default());
            for part in all(node, &["def_elem"]) {
                let Some(what) = child(part, &["ColLabel"]).map(|what| self.text(what)) else { continue };
                let path = all(part, &["GenericType"]).first().map(|name| words(*name)).unwrap_or_default();
                match &what[..] {
                    _ if path.is_empty() => {}
                    // It takes what the aggregate has so far, and then the arguments.
                    "sfunc" => drop(self.called(&path, count + 1)),
                    "combinefunc" => drop(self.called(&path, 2)),
                    "finalfunc" => drop(self.called(&path, 1)),
                    "stype" => drop(self.type_path(&path)),
                    _ => {}
                }
            }
        }
    }

    fn create_trigger(&mut self, node: Node) {
        let table = self.relation(child(node, &["qualified_name"]));
        let row = self.row(table);
        if let (Some(table), Some(name)) = (table, child(node, &["name"])) {
            self.add_part("trigger", marks::TRIGGER, name, table.key, self.making(node));
        }
        let given: Vec<_> = all(node, &["TransitionRelName"]).into_iter().filter_map(tree::first).collect();
        let given = given.into_iter().map(|name| self.local("alias", name)).collect::<Vec<_>>();
        let given = given.into_iter().map(|decl| (self.known(self.b.facts.decls[decl].name), decl)).collect::<Vec<_>>();
        self.columns(node, &row);
        let env = Env::of_rows(vec![row.called("new"), row.called("old")]);
        self.walk_all(parts(node).filter(|part| part.kind() == "TriggerWhen"), &env);
        if let Some(function) = child(node, &["func_name"]) {
            let path = words(function);
            self.called(&path, 0);
            if let Some(key) = self.function_key(&path) {
                self.triggers.entry(key).or_default().push((row, given));
            }
        }
    }

    fn rename_any(&mut self, node: Node) {
        if has(node, "kw_schema") {
            let names: Vec<_> = parts(node).filter(|part| part.kind() == "name").map(|name| self.text(name)).collect();
            return self.moved.extend(names.iter().map(|name| schema_path(name)));
        }
        let Some(of) = child(node, &["relation_expr", "qualified_name", "any_name", "function_with_argtypes"]) else {
            return;
        };
        let names: Vec<_> = parts(node).filter(|part| part.kind() == "name").collect();
        let (Some(to), from) = (names.last().copied(), names.first().copied().filter(|_| names.len() > 1)) else {
            return;
        };
        if of.kind() == "function_with_argtypes" {
            return self.rename_function(of, to);
        }
        let Some(from) = from else {
            let kinds = [
                ("kw_type", "type", marks::TYPE),
                ("kw_domain", "type", marks::TYPE),
                ("kw_view", "table", marks::VIEW),
                ("kw_index", "table", marks::INDEX),
                ("kw_sequence", "table", marks::NONE),
            ];
            let kind = kinds.iter().find(|(word, ..)| has(node, word) && !has(node, "kw_table"));
            let (space, mark) = kind.map_or(("table", marks::TABLE), |(_, space, mark)| (space, *mark));
            return self.rename(space, mark, &words(of), to);
        };
        let Some(table) = self.relation(Some(of)) else { return };
        let (space, mark) = match () {
            () if has(node, "kw_constraint") => ("constraint", marks::CONSTRAINT),
            () if has(node, "kw_trigger") => ("trigger", marks::TRIGGER),
            () if has(node, "kw_policy") => ("policy", marks::CONSTRAINT),
            () => ("column", marks::NONE),
        };
        self.part(space, from, &self.row(Some(table)));
        self.take_part(space, from, table.key);
        self.add_part(space, mark, to, table.key, Making::default());
    }

    fn alter_table(&mut self, node: Node) {
        let table = self.relation(child(node, &["relation_expr", "qualified_name", "extended_relation_expr"]));
        let Some(Named { key, term, is_guess, .. }) = table else { return };
        // What it adds belongs to the table for the rest of the statement.
        self.changed(key);
        let row = Row::of_table(Named { key, at: self.now(key), term, is_guess });
        if let Some(partition) = child(node, &["partition_cmd"]) {
            self.relations(partition);
            self.changed(key).is_whole = false;
        }
        for command in all(node, &["alter_table_cmd"]) {
            if let Some(column) = child(command, &["columnDef"]) {
                if let Some(name) = child(column, &["ColId"]) {
                    self.add_part(
                        "column",
                        marks::NONE,
                        name,
                        key,
                        Making { is_soft: has(command, "kw_exists"), ..Making::default() },
                    );
                }
                self.column_rest(column, key, &row);
                continue;
            }
            if has(command, "TableConstraint") {
                self.constraints(command, key, &row);
                continue;
            }
            let words = ["kw_owner", "kw_schema", "kw_cluster", "kw_inherit", "kw_tablespace"];
            let Some(name) =
                child(command, &["ColId", "name"]).filter(|_| !words.iter().any(|word| has(command, word)))
            else {
                self.relations(command);
                continue;
            };
            let space = match () {
                () if has(command, "kw_constraint") => "constraint",
                () if has(command, "kw_trigger") => "trigger",
                () if has(command, "kw_rule") || has(command, "kw_identity") && name.kind() == "name" => continue,
                () => "column",
            };
            self.part(space, name, &row);
            if has(command, "kw_drop") && !has(command, "kw_default") && !has(command, "kw_not") {
                self.take_part(space, name, key);
            }
            self.walk_all(parts(command).filter(|part| *part != name), &Env::of(row.clone()));
        }
    }

    fn drop_any(&mut self, node: Node) {
        let what = ["object_type_any_name", "drop_type_name", "object_type_name", "object_type_name_on_any_name"];
        let what = child(node, &what).map(|what| self.b.source[what.byte_range()].to_lowercase());
        let what =
            what.as_deref().unwrap_or(if has(node, "kw_type") || has(node, "kw_domain") { "type" } else { "index" });
        match what {
            "trigger" | "policy" | "rule" => {
                let table = self.relation(child(node, &["any_name"]));
                if let (Some(table), Some(name)) = (table, child(node, &["name"]).filter(|_| what != "rule")) {
                    self.part(what, name, &self.row(Some(table)));
                    self.take_part(what, name, table.key);
                }
            }
            "schema" => {
                for name in all(node, &["name"]) {
                    self.drop_object("schema", &[name]);
                }
            }
            "type" | "domain" => {
                for name in all(node, &["type_name_list"]).into_iter().flat_map(|list| all(list, &["Typename"])) {
                    self.drop_object("type", &words(name));
                }
            }
            "extension" | "access method" | "event trigger" | "foreign data wrapper" | "publication" | "server" => {}
            _ => {
                for name in all(node, &["any_name"]) {
                    self.drop_object("table", &words(name));
                }
            }
        }
    }

    fn drop_object(&mut self, space: &str, path: &[Node]) {
        match self.object(space, path, Usage::Read) {
            Some(_) if self.is_broken => {}
            // Nobody knows whether it is there afterwards.
            Some(named) if self.is_guarded => self.changed(named.key).is_doubted = true,
            Some(named) => self.take(named.key),
            None => {}
        }
    }

    // --- functions

    /// The types of the parameters as a caller can tell them apart.
    fn types(&self, node: Node) -> String {
        let written = |of: Node| self.b.source[of.byte_range()].to_lowercase();
        let given = all(node, &["func_arg"]).into_iter().filter(|each| !self.is_result(*each));
        let types = given.filter_map(|each| child(each, &["func_type"])).map(|each| usual_type(&written(each)));
        types.collect::<Vec<_>>().join(",")
    }

    /// Whether a parameter only gives something back, so that no caller says it.
    fn is_result(&self, parameter: Node) -> bool {
        child(parameter, &["arg_class"]).is_some_and(|class| self.text(class) == "out")
    }

    fn make_function(
        &mut self,
        path: &[Node],
        types: String,
        least: u16,
        most: Option<u16>,
        is_replacing: bool,
    ) -> Option<DeclId> {
        let (last, before) = tree::whole(path).filter(|_| !self.is_misnamed(path))?;
        let name = self.named("function", *last);
        let place = before.last().map_or(self.search_path[0], |schema| self.places(Some(*schema)).0[0]);
        let known = self.known(name);
        self.open.remove(&(place, known));
        if before.is_empty() {
            self.bare.insert((place, known));
        } else {
            self.bare.remove(&(place, known));
        }
        let title = self.title("function", path);
        let decl = self.declare(*last, title, DeclKind::Function, marks::NONE, Flags::EXPORTED, place);
        let public = self.public_mark((place, known));
        self.b.facts.decls[decl].flags |= public;
        self.sign(decl, &types, least, most);
        let version = Name::new(&types);
        let old = self.changed((place, self.known(name))).parts.insert(version, Some(decl));
        self.hide(old.flatten());
        // After a `DROP` it is another function.
        if is_replacing && old != Some(None) {
            self.goes_on(decl, old.flatten());
        }
        Some(decl)
    }

    /// Stands for a version of a function, which the types of its parameters tell from the others.
    fn version(&mut self, types: &str) -> TermId {
        let name = self.b.name_as(types, types);
        let term = self.b.term(Term::BuiltIn(name));
        *self.types.entry(Name::new(types)).or_insert(term)
    }

    /// Keeps what tells a function from others of its name.
    fn sign(&mut self, decl: DeclId, types: &str, least: u16, most: Option<u16>) {
        let none = self.b.list(&[]);
        let signature = Signature {
            receiver: None,
            params: none,
            results: none,
            min_args: least,
            construct_only: false,
            max_args: most,
        };
        let typing = Typing::Value(self.version(types));
        let signature = self.b.facts.signatures.push(signature);
        let decl = &mut self.b.facts.decls[decl];
        (decl.signature, decl.typing) = (Some(signature), typing);
    }

    fn create_function(&mut self, node: Node) {
        let Some(name) = child(node, &["func_name"]) else { return };
        let (mut least, mut most, mut is_endless) = (0, 0, false);
        for argument in all(node, &["func_arg_with_default"]) {
            let Some(inner) = child(argument, &["func_arg"]) else { continue };
            if self.is_result(inner) {
                continue;
            }
            is_endless |= child(inner, &["arg_class"]).is_some_and(|class| self.text(class) == "variadic");
            most += 1;
            least += u16::from(parts(argument).count() == 1);
        }
        let types = self.types(node);
        let path = words(name);
        let decl = self.make_function(&path, types, least, (!is_endless).then_some(most), has(node, "opt_or_replace"));
        let scope = self.b.enter(ScopeKind::Block, self.b.byte_span(&node.byte_range()));
        let mut vars = Vec::new();
        for argument in all(node, &["func_arg", "table_func_column"]) {
            let row = child(argument, &["func_type"])
                .and_then(|ty| all(ty, &["Typename"]).first().copied())
                .and_then(|ty| self.type_name(ty));
            if let Some(name) = child(argument, &["param_name"]) {
                vars.push(self.variable(name, row));
            }
        }
        self.label_parameters(decl, &vars);
        if let Some(decl) = decl {
            self.parameters.insert(decl, vars.iter().filter_map(|var: &Var| Some((var.name, var.decl?))).collect());
        }
        for default in all(node, &["func_arg_with_default"]) {
            self.walk_all(parts(default).skip(1), &Env::default());
        }
        let result = child(node, &["func_return"]);
        result.into_iter().for_each(|result| self.walk(result, &Env::default()));
        // `name.parameter` is the parameter as well.
        let own = vars.iter().filter_map(|var: &Var| Some((var.name, query::Known::Here(var.decl?)))).collect();
        let whole = Row::of_rows(Rows::of_columns(own));
        let name = path.last().map(|last| Name::new(&format!("column.{}", self.text(*last))));
        vars.extend(name.map(|name| Var {
            name,
            decl,
            row: Some(whole),
            space: "function",
            is_bare: false,
            is_record: false,
        }));
        if let Some(routine) = child(node, &["opt_routine_body"]) {
            self.walk_body(routine, &vars);
        }
        self.b.leave();
        let is_trigger = result.is_some_and(|result| self.text(result).trim() == "trigger");
        let key = self.function_key(&path).filter(|_| is_trigger);
        if let Some((range, is_sql)) = self.text_of(node) {
            self.bodies.push(Body { range, is_sql, scope, vars, search_path: self.search_path.clone(), key });
        }
    }

    /// Lets a call name the parameters: `f(wanted => 1)`.
    fn label_parameters(&mut self, function: Option<DeclId>, vars: &[Var]) {
        let Some(signature) = function.and_then(|decl| self.b.facts.decls[decl].signature) else { return };
        let mut named = Vec::new();
        for decl in vars.iter().filter_map(|var| var.decl) {
            self.b.facts.decls[decl].flags |= Flags::PARAMETER;
            let label = Some(self.b.facts.decls[decl].name);
            named.push((Builder::unknown(), Tag { label, parameter: Some(decl), ..Tag::default() }));
        }
        self.b.facts.signatures[signature].params = self.b.tagged(&named);
    }

    fn function_key(&self, path: &[Node]) -> Option<Key> {
        let (last, before) = path.split_last()?;
        let place = before.last().map_or(self.search_path[0], |schema| schema_path(&self.text(*schema)));
        let known = Name::new(&format!("function.{}", self.text(*last)));
        let usual = self.usual.into_iter().filter(|_| place == ROOT_PATH && before.is_empty());
        let places: Vec<_> = [place].into_iter().chain(usual).collect();
        Some(self.standing(&places, known).unwrap_or((place, known)))
    }

    /// `f(int, text)`, as a statement names a function without calling it.
    fn function(&mut self, node: Node) -> Option<(Named, Name)> {
        // `DROP FUNCTION f` writes neither the types nor the brackets around them.
        let path = child(node, &["func_name"]).map_or_else(|| words(node), words);
        let types = child(node, &["func_args", "aggr_args"]).map(|list| self.types(list));
        for each in all(node, &["Typename"]) {
            self.walk(each, &Env::default());
        }
        let name = self.named("function", *path.last()?);
        let (places, of) = self.places(path.len().checked_sub(2).map(|at| path[at]));
        let known = self.known(name);
        let key = self.standing(&places, known).unwrap_or((*places.first().unwrap_or(&self.search_path[0]), known));
        let at = self.now(key);
        let own = at.map_or(HashMap::new(), |at| self.objects[at].parts.clone());
        let mut live = own.iter().filter_map(|(version, decl)| Some((*version, (*decl)?)));
        let version = types.as_deref().map(Name::new);
        let found = match version {
            Some(version) => live.find(|(each, _)| *each == version),
            None => live.next().filter(|_| own.len() == 1),
        };
        let last = *path.last()?;
        let term = match found {
            Some((_, decl)) => self.mean(last, name, decl, Usage::Read),
            None => {
                let types = types.map_or(Builder::unknown(), |types| self.version(&types));
                let of = self.b.term(Term::Either(of, types));
                self.ask(last, name, of, None, Usage::Read)
            }
        };
        let own = found.and_then(|(_, decl)| self.parameters.get(&decl)).cloned().unwrap_or_default();
        for parameter in all(node, &["param_name"]) {
            let name = self.named("column", parameter);
            match own.iter().find(|(own, _)| *own == self.known(name)) {
                Some((_, decl)) => drop(self.mean(parameter, name, *decl, Usage::Read)),
                None => {
                    let args = self.b.list(&[]);
                    let of = self.b.term(Term::Call { callee: term, args });
                    self.ask(parameter, name, of, None, Usage::Read);
                }
            }
        }
        Some((Named { key, at, term, is_guess: false }, found.map_or(version, |(each, _)| Some(each))?))
    }

    fn drop_function(&mut self, node: Node) {
        if let Some((named, version)) = self.function(node).filter(|_| !self.is_guarded && !self.is_broken) {
            let old = self.changed(named.key).parts.insert(version, None);
            self.hide(old.flatten());
        }
    }

    fn rename_function(&mut self, node: Node, to: Node) {
        let Some((named, version)) = self.function(node) else { return };
        let old = self.changed(named.key).parts.insert(version, None).flatten();
        let signature = old.and_then(|old| self.b.facts.decls[old].signature);
        self.hide(old);
        let (least, most) = signature
            .map_or((0, None), |id| (self.b.facts.signatures[id].min_args, self.b.facts.signatures[id].max_args));
        let name = self.named("function", to);
        let decl = self.declare(to, name, DeclKind::Function, marks::NONE, Flags::EXPORTED, named.key.0);
        let types = self
            .b
            .facts
            .names
            .iter()
            .find(|(id, _)| self.b.facts.name(*id) == version)
            .map(|(id, _)| self.b.facts.text(id).to_string());
        self.sign(decl, &types.unwrap_or_default(), least, most);
        self.changed((named.key.0, self.known(name))).parts.insert(version, Some(decl));
    }

    /// Statements that name what is there, and change nothing that a name can mean.
    fn mention(&mut self, node: Node, env: &Env) {
        for function in all(node, &["function_with_argtypes", "aggregate_with_argtypes"]) {
            self.function(function);
        }
        let on = child(node, &["object_type_name_on_any_name"]).map(|on| self.b.source[on.byte_range()].to_lowercase());
        if has(node, "kw_column") {
            return child(node, &["any_name"]).into_iter().for_each(|name| self.column_path(&words(name)));
        }
        if on.is_some() || has(node, "kw_constraint") {
            let table = self.relation(child(node, &["any_name", "qualified_name"]));
            let space = on.as_deref().unwrap_or("constraint");
            if let Some(name) = child(node, &["name"]).filter(|_| matches!(space, "constraint" | "trigger" | "policy"))
            {
                self.part(space, name, &self.row(table));
            }
            return;
        }
        let what = self.b.source[node.byte_range()].chars().take(40).collect::<String>().to_lowercase();
        let is_type = has(node, "kw_type")
            || has(node, "kw_domain")
            || what.starts_with("comment on type")
            || what.starts_with("comment on domain");
        let is_moved = node.kind() == "AlterObjectSchemaStmt";
        for name in all(node, &["qualified_name", "any_name"]) {
            let named = self.object(if is_type { "type" } else { "table" }, &words(name), Usage::Read);
            if let (true, Some(named), Some(schema)) = (is_moved, named, child(node, &["name"])) {
                let to = (schema_path(&self.text(schema)), named.key.1);
                self.object("schema", &[schema], Usage::Read);
                // The file itself can follow it, and others only find that something has the name there.
                let own = named.at.filter(|at| self.objects[*at].decl.is_some());
                self.changed(named.key).is_doubted = true;
                self.changed(to).is_doubted = true;
                if let Some(at) = own {
                    (self.objects[at].is_doubted, _) = (false, self.world.insert(named.key, None));
                    self.world.insert(to, Some(at));
                }
            }
        }
        // `COMMENT ON SCHEMA a` and `GRANT .. ON ALL TABLES IN SCHEMA a, b`
        if !is_moved && !all(node, &["kw_schema"]).is_empty() {
            for name in all(node, &["name"]) {
                self.object("schema", &[name], Usage::Read);
            }
        }
        self.walk_all(
            parts(node).filter(|part| part.kind().contains("expr") || part.kind() == "func_application"),
            env,
        );
    }
}

impl Object {
    fn at(path: TypePath) -> Self {
        let (decl, on, rows) = (None, None, None);
        Self { decl, path, parts: HashMap::new(), is_whole: false, is_soft: false, is_doubted: false, on, rows }
    }
}
