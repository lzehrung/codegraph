//! SQL syntax to facts.
//!
//! A file is a list of statements that run one after the other, and a name means what has it at that moment. So the rules go
//! through the file once and keep the objects that exist ([`Sql::world`]). What the file itself has made, they know for
//! certain. For anything else, a name asks the tables of the project what the files before this one have left.
//!
//! The tables know an object by its kind and its name: `table.orders`. Tables, views, indexes and sequences share one space.
//! A column is a member of its table, and so are constraints, triggers and policies.

mod query;
mod tree;
mod unread;

use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

use tree_sitter::Node;

use super::builder::Builder;
use super::flags::{sql as marks, Mark};
use super::*;
use crate::engine::name::hash_of;
use crate::engine::rules::DeclPresentation;
use query::{Env, Row, Rows};
use tree::{all, child, has, items, words};

pub(crate) use unread::mended;

/// Tokens with a kind of their own that spell no name.
pub(crate) const NOT_NAMES: &[&str] = &[
    "kw_*", "MathOp", "bit_string_literal", "dollar_quoted_string", "empty_grouping_set", "escape_string_literal",
    "float_literal", "hex_string_literal", "integer_literal", "operator", "opt_equal", "param", "string_literal",
];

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
}

/// How a statement makes something.
#[derive(Clone, Copy, Default)]
struct Making {
    is_soft: bool,
    is_whole: bool,
    /// Takes the place of what has the name: `OR REPLACE`.
    is_replacing: bool,
}

pub(super) struct Sql<'b, 's> {
    b: &'b mut Builder<'s>,
    /// What the file has made or changed, also if it is gone. A view still has the columns of a table that is no more.
    objects: Vec<Object>,
    /// The object that has a name now. Nothing if the file has ended the last one.
    world: HashMap<Key, Option<usize>>,
    /// Terms that stand for the types of a function's parameters.
    types: HashMap<Name, TermId>,
    /// The schemas where a name without one is looked for.
    search_path: Vec<TypePath>,
    /// The statements from here on take back what the file has done, and no other file sees their work.
    is_undoing: bool,
}

pub(crate) fn lower(root: Node, builder: &mut Builder) {
    let mut sql = Sql { b: builder, types: HashMap::new(), objects: Vec::new(), world: HashMap::new(), search_path: vec![ROOT_PATH], is_undoing: false };
    let mut cursor = root.walk();
    let statements: Vec<_> = root.named_children(&mut cursor).collect();
    for statement in statements {
        if !sql.is_undoing && unread::is_start_of_down(statement, sql.b.source) {
            sql.end();
            sql.is_undoing = true;
        }
        sql.top(statement);
    }
    if !sql.is_undoing {
        sql.end();
    }
    in_text_order(&mut builder.facts);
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

/// The place where the objects of a schema stand. The usual one of each database is no schema of its own.
fn schema_path(name: &str) -> TypePath {
    match name {
        "public" | "main" | "dbo" => ROOT_PATH,
        _ => of_values(path_of(ROOT_PATH, Name::new(&format!("schema.{name}")))),
    }
}

/// The path of what has a name in a place.
fn object_path((place, name): Key) -> TypePath {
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
        _ => 0,
    };
    let kind = if marks::of_type(of) { DeclKind::Type } else { decl.kind };
    DeclPresentation { kind, ending: "", expression_local: false, own }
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
        let known = format!("{space}.{}", self.text(node));
        let range = quoted(node, self.b.source).unwrap_or(node.byte_range());
        self.b.name_as(&known, &self.b.source[range])
    }

    fn known(&self, name: NameId) -> Name {
        self.b.facts.name(name)
    }

    /// Takes note of a use that the file itself explains.
    fn mean(&mut self, node: Node, name: NameId, decl: DeclId, usage: Usage) -> TermId {
        let id = self.b.add_use_as(node, name, Place::Bare, usage);
        self.b.facts.uses[id].lexical = Lexical::Local(decl);
        self.b.term(Term::Name(id))
    }

    /// Takes note of a use that asks what stands behind `of`, and means `hint` if nothing does.
    fn ask(&mut self, node: Node, name: NameId, of: TermId, hint: Option<DeclId>, usage: Usage) -> TermId {
        let id = self.b.add_use_as(node, name, Place::Key(of), usage);
        if let Some(decl) = hint {
            self.b.facts.uses[id].lexical = Lexical::Local(decl);
        }
        self.b.term(Term::Name(id))
    }

    /// A name that stands for nothing of the project, or for something that no rule finds.
    fn leave_open(&mut self, space: &str, node: Node) {
        let name = self.named(space, node);
        self.ask(node, name, Builder::unknown(), None, Usage::Read);
    }

    /// Where a name is looked for, and the term that says so to other files.
    fn places(&mut self, schema: Option<Node>) -> (Vec<TypePath>, TermId) {
        if let Some(schema) = schema {
            let place = schema_path(&self.text(schema));
            self.object("schema", &[schema], Usage::Qualifier);
            return (vec![place], self.b.term(Term::Space(place)));
        }
        let places = self.search_path.clone();
        let each: Vec<_> = places.iter().map(|place| self.b.term(Term::Space(*place))).collect();
        let list = self.b.list(&each);
        (places, self.b.term(Term::OneOf(list)))
    }

    /// Takes note of the use of an object.
    fn object(&mut self, space: &str, path: &[Node], usage: Usage) -> Option<Named> {
        let (last, before) = path.split_last()?;
        let name = self.named(space, *last);
        let (places, of) = if space == "schema" {
            (vec![ROOT_PATH], self.b.term(Term::Space(ROOT_PATH)))
        } else {
            self.places(before.last().copied())
        };
        let known = self.known(name);
        let found = places.iter().map(|place| (*place, known)).find(|key| self.world.contains_key(key));
        let key = found.unwrap_or((places[0], known));
        let at = self.world.get(&key).copied();
        let term = match at {
            Some(None) => self.ask(*last, name, Builder::unknown(), None, usage),
            Some(Some(at)) => {
                let object = &self.objects[at];
                let usage = if object.is_doubted { Usage::Perhaps } else { usage };
                match object.decl {
                    Some(decl) if !object.is_soft => self.mean(*last, name, decl, usage),
                    hint => self.ask(*last, name, of, hint, usage),
                }
            }
            None => self.ask(*last, name, of, None, usage),
        };
        Some(Named { key, at: at.flatten(), term })
    }

    /// Declares something at the top of the file, or a member of it.
    fn declare(&mut self, node: Node, name: NameId, kind: DeclKind, mark: Mark, flags: Flags, container: TypePath) -> DeclId {
        // Not every form that can name something has a rule yet.
        let flags = flags | Flags::OPEN_USES | if self.is_undoing { Flags::REPLACED } else { Flags::default() };
        self.b.declare_at(node, name, kind, flags | mark, Builder::module_scope(), container)
    }

    /// Makes an object, unless it is there already. Says whether it was.
    fn make(&mut self, space: &str, mark: Mark, path: &[Node], making: Making) -> Option<(Key, bool)> {
        let (last, before) = path.split_last()?;
        let name = self.named(space, *last);
        let place = match before.last() {
            Some(schema) => self.places(Some(*schema)).0[0],
            None => self.search_path[0],
        };
        let key = (place, self.known(name));
        if making.is_soft && self.now(key).is_some() {
            self.object(space, path, Usage::Read);
            return Some((key, true));
        }
        let is_gone = self.world.contains_key(&key);
        let is_soft = making.is_soft && !is_gone;
        self.take(key);
        let decl = self.declare(*last, name, DeclKind::Variable, mark, Flags::EXPORTED, place);
        let flags = &mut self.b.facts.decls[decl].flags;
        // A statement that finds the name taken fails, so what was there before stays.
        if !making.is_replacing && !is_gone {
            *flags |= marks::SOFT;
        }
        if making.is_whole {
            *flags |= marks::WHOLE;
        }
        let path = object_path(key);
        self.put(key, Object { decl: Some(decl), is_whole: making.is_whole, is_soft, ..Object::at(path) });
        Some((key, false))
    }

    fn now(&self, key: Key) -> Option<usize> {
        self.world.get(&key).copied().flatten()
    }

    fn put(&mut self, key: Key, object: Object) -> usize {
        self.objects.push(object);
        let at = self.objects.len() - 1;
        self.world.insert(key, Some(at));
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
        let Some(at) = self.world.insert(key, None).flatten() else { return };
        let object = &self.objects[at];
        let decls: Vec<_> = object.decl.into_iter().chain(object.parts.values().copied().flatten()).collect();
        self.hide(decls);
        let goes_with = |(each, now): (&Key, &Option<usize>)| now.is_some_and(|now| self.objects[now].on == Some(at)).then_some(*each);
        let others: Vec<_> = self.world.iter().filter_map(goes_with).collect();
        others.into_iter().for_each(|other| self.take(other));
    }

    /// An object that a statement changes, also if another file has made it.
    fn changed(&mut self, key: Key) -> &mut Object {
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
        let Some(at) = self.world.insert(named.key, None).flatten() else { return };
        self.hide(self.objects[at].decl);
        self.take(key);
        let decl = self.declare(to, name, DeclKind::Variable, mark, Flags::EXPORTED, key.0);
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
    fn add_part(&mut self, space: &str, mark: Mark, node: Node, to: Key, is_soft: bool) {
        let name = self.named(space, node);
        let known = self.known(name);
        let object = self.changed(to);
        let (path, is_whole) = (object.path, object.is_whole);
        let old = object.parts.get(&known).copied();
        if let (true, Some(Some(decl))) = (is_soft, old) {
            self.mean(node, name, decl, Usage::Read);
            return;
        }
        self.hide(old.flatten());
        let decl = self.declare(node, name, DeclKind::Variable, mark, Flags::MEMBER, path);
        // `ADD COLUMN` fails if the table has one of the name.
        if !is_whole && old.is_none() {
            self.b.facts.decls[decl].flags |= marks::SOFT;
        }
        self.changed(to).parts.insert(known, Some(decl));
    }

    fn take_part(&mut self, space: &str, node: Node, of: Key) {
        let name = self.named(space, node);
        let known = self.known(name);
        let old = self.changed(of).parts.insert(known, None);
        self.hide(old.flatten());
    }

    /// Says at the end of the file which names it has ended, and what nobody can know about the others.
    fn end(&mut self) {
        let mut said = Vec::new();
        for ((place, name), now) in &self.world {
            match now.map(|at| &self.objects[at]) {
                None => said.push((*place, *name, marks::GONE, Flags::UNLISTED)),
                Some(object) => {
                    if object.is_doubted {
                        said.push((*place, *name, marks::DOUBTED, Flags::UNLISTED));
                    }
                    let ended = object.parts.iter().filter(|(_, part)| part.is_none() && !object.is_whole);
                    said.extend(ended.map(|(part, _)| (object.path, *part, marks::GONE, Flags::UNLISTED | Flags::MEMBER)));
                }
            }
        }
        said.sort_unstable_by_key(|(place, name, ..)| (*place, *name));
        let names: HashMap<Name, NameId> = self.b.facts.names.iter().map(|(id, name)| (name, id)).collect();
        for (container, known, mark, flags) in said {
            // Every name of the world has a word in the text, unless only a text without rules spells it.
            let Some(&known) = names.get(&known) else { continue };
            self.note(known, container, flags | mark);
        }
    }

    /// Tells other files what holds for a name when this one has run.
    fn note(&mut self, name: NameId, container: TypePath, flags: Properties) {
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
            stable: hash_of((path, "state", marks::gone(flags))),
            visible_from: 0,
            typing: Typing::Unknown,
            signature: None,
            narrows: None,
            implementation: None,
        });
    }

    fn top(&mut self, node: Node) {
        if node.is_error() {
            self.unread(node);
            return;
        }
        let Some(mut statement) = tree::first(node) else { return };
        while matches!(statement.kind(), "stmt" | "PreparableStmt") {
            let Some(inner) = tree::first(statement) else { return };
            statement = inner;
        }
        self.b.arrive(statement);
        self.statement(statement, &Env::default());
        // What the parser could not place can hold a statement of its own.
        for broken in all(statement, &["ERROR"]) {
            self.unread(broken);
        }
    }

    fn making(&self, node: Node) -> Making {
        let is_replacing = has(node, "opt_or_replace") || has(node, "kw_replace");
        Making { is_soft: has(node, "kw_exists"), is_whole: false, is_replacing }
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
                    self.make("schema", marks::SCHEMA, &[name], making);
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
                    Some(name) => drop(self.make("table", marks::SEQUENCE, &words(name), making)),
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
                        self.add_part("policy", marks::CONSTRAINT, name, table.key, false);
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
            "DoStmt" => self.unread(node),
            "VariableSetStmt" => self.set_search_path(node),
            "CopyStmt" => {
                let table = self.relation(child(node, &["qualified_name"]));
                let row = self.row(table);
                self.columns(node, &row);
                self.walk_all(parts(node).filter(|part| part.kind() == "PreparableStmt"), env);
            }
            "CreateExtensionStmt" | "CreateRoleStmt" | "TransactionStmt" => {}
            _ => self.mention(node, env),
        }
    }

    fn set_search_path(&mut self, node: Node) {
        if !self.b.source[node.byte_range()].to_lowercase().contains("search_path") {
            return;
        }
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
        let Some((key, is_old)) = self.make("table", marks::TABLE, &words(name), Making { is_whole, ..making }) else { return };
        self.relation(whole);
        for other in others.into_iter().flat_map(|other| all(other, &["qualified_name"])) {
            self.relation(Some(other));
        }
        fn defined<'t>(element: &Node<'t>) -> Option<Node<'t>> {
            child(*element, &["columnDef", "columnOptions"])
        }
        for name in elements.iter().filter_map(defined).filter_map(|column| child(column, &["ColId"])) {
            self.add_part("column", marks::NONE, name, key, is_old);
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
        Row::of_table(Named { key, at: self.now(key), term: Builder::unknown() })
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
        if let Some(name) = child(node, &["name"]) {
            self.add_part("constraint", marks::CONSTRAINT, name, key, false);
        }
        let Some(rule) = child(node, &["ConstraintElem", "ColConstraintElem"]) else { return };
        let env = Env::of(row.clone());
        let mut other = None;
        for part in parts(rule) {
            match part.kind() {
                "columnList" => self.columns(part, row),
                "qualified_name" => {
                    let table = self.relation(Some(part));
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
            let making = Making { is_soft: making.is_soft && !is_new, is_whole: true, is_replacing: is_new };
            if let Some((key, false)) = self.make("table", marks::INDEX, &words(name), making) {
                let object = self.changed(key);
                object.on = on;
                if let (Some(decl), Some(table)) = (object.decl, table) {
                    self.b.facts.decls[decl].typing = Typing::Value(self.b.term(Term::Either(table.term, Builder::unknown())));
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
            self.add_part("column", marks::NONE, column, key, false);
            own.push(column);
        }
        rows.own.drain(..own.len().min(rows.own.len()));
        // Other files find the columns that the query itself names.
        let path = self.changed(key).path;
        for (known, decl) in rows.labels() {
            let decl = &mut self.b.facts.decls[decl];
            if decl.scope == scope {
                decl.flags |= Flags::MEMBER;
                decl.flags.remove(Flags::LOCAL);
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
        self.changed(key).rows = Some(Rc::new(rows));
    }

    fn create_type(&mut self, node: Node) {
        if has(node, "kw_type") {
            let name = child(node, &["any_name"]).map(words).unwrap_or_default();
            let Some((key, _)) = self.make("type", marks::TYPE, &name, Making { is_whole: true, ..Making::default() }) else { return };
            for field in all(node, &["TableFuncElement"]) {
                if let Some(name) = child(field, &["ColId"]) {
                    self.add_part("column", marks::NONE, name, key, false);
                }
                self.walk_all(parts(field).filter(|part| part.kind() == "Typename"), &Env::default());
            }
        } else if has(node, "kw_aggregate") {
            let Some(name) = child(node, &["func_name"]) else { return };
            self.make_function(&words(name), String::from("?"), 0, None);
        }
    }

    fn create_trigger(&mut self, node: Node) {
        let table = self.relation(child(node, &["qualified_name"]));
        let row = self.row(table);
        if let (Some(table), Some(name)) = (table, child(node, &["name"])) {
            self.add_part("trigger", marks::TRIGGER, name, table.key, false);
        }
        self.columns(node, &row);
        let env = Env::of_rows(vec![row.called("new"), row.called("old")]);
        self.walk_all(parts(node).filter(|part| part.kind() == "TriggerWhen"), &env);
        if let Some(function) = child(node, &["func_name"]) {
            self.called(&words(function), 0);
        }
    }

    fn rename_any(&mut self, node: Node) {
        let Some(of) = child(node, &["relation_expr", "qualified_name", "any_name", "function_with_argtypes"]) else { return };
        let names: Vec<_> = parts(node).filter(|part| part.kind() == "name").collect();
        let (Some(to), from) = (names.last().copied(), names.first().copied().filter(|_| names.len() > 1)) else { return };
        if of.kind() == "function_with_argtypes" {
            return self.rename_function(of, to);
        }
        let Some(from) = from else {
            let kinds = [
                ("kw_type", "type", marks::TYPE), ("kw_domain", "type", marks::TYPE), ("kw_view", "table", marks::VIEW),
                ("kw_index", "table", marks::INDEX), ("kw_sequence", "table", marks::SEQUENCE),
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
        self.add_part(space, mark, to, table.key, false);
    }

    fn alter_table(&mut self, node: Node) {
        let table = self.relation(child(node, &["relation_expr", "qualified_name", "extended_relation_expr"]));
        let Some(Named { key, term, .. }) = table else { return };
        // What it adds belongs to the table for the rest of the statement.
        self.changed(key);
        let row = Row::of_table(Named { key, at: self.now(key), term });
        if let Some(partition) = child(node, &["partition_cmd"]) {
            self.relations(partition);
            self.changed(key).is_whole = false;
        }
        for command in all(node, &["alter_table_cmd"]) {
            if let Some(column) = child(command, &["columnDef"]) {
                if let Some(name) = child(column, &["ColId"]) {
                    self.add_part("column", marks::NONE, name, key, has(command, "kw_exists"));
                }
                self.column_rest(column, key, &row);
                continue;
            }
            if has(command, "TableConstraint") {
                self.constraints(command, key, &row);
                continue;
            }
            let words = ["kw_owner", "kw_schema", "kw_cluster", "kw_inherit", "kw_tablespace"];
            let Some(name) = child(command, &["ColId", "name"]).filter(|_| !words.iter().any(|word| has(command, word))) else {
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
        let what = what.as_deref().unwrap_or(if has(node, "kw_type") || has(node, "kw_domain") { "type" } else { "index" });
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
        if let Some(named) = self.object(space, path, Usage::Read) {
            self.take(named.key);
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

    fn make_function(&mut self, path: &[Node], types: String, least: u16, most: Option<u16>) -> Option<DeclId> {
        let (last, before) = path.split_last()?;
        let name = self.named("function", *last);
        let place = before.last().map_or(self.search_path[0], |schema| self.places(Some(*schema)).0[0]);
        let decl = self.declare(*last, name, DeclKind::Function, marks::NONE, Flags::EXPORTED, place);
        self.sign(decl, &types, least, most);
        let version = Name::new(&types);
        let old = self.changed((place, self.known(name))).parts.insert(version, Some(decl));
        self.hide(old.flatten());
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
        let signature = Signature { receiver: None, params: none, results: none, min_args: least, construct_only: false, max_args: most };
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
        self.make_function(&words(name), types, least, (!is_endless).then_some(most));
        for part in parts(node).filter(|part| !matches!(part.kind(), "func_name" | "createfunc_opt_list")) {
            self.walk(part, &Env::default());
        }
    }

    /// `f(int, text)`, as a statement names a function without calling it.
    fn function(&mut self, node: Node) -> Option<(Named, Name)> {
        let path = words(child(node, &["func_name"])?);
        let types = child(node, &["func_args", "aggr_args"]).map(|list| self.types(list));
        for each in all(node, &["Typename"]) {
            self.walk(each, &Env::default());
        }
        let name = self.named("function", *path.last()?);
        let (_, of) = self.places(path.len().checked_sub(2).map(|at| path[at]));
        let schema = path.len().checked_sub(2).map(|at| schema_path(&self.text(path[at])));
        let key = (schema.unwrap_or(self.search_path[0]), self.known(name));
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
        Some((Named { key, at, term }, found.map_or(version, |(each, _)| Some(each))?))
    }

    fn drop_function(&mut self, node: Node) {
        if let Some((named, version)) = self.function(node) {
            let old = self.changed(named.key).parts.insert(version, None);
            self.hide(old.flatten());
        }
    }

    fn rename_function(&mut self, node: Node, to: Node) {
        let Some((named, version)) = self.function(node) else { return };
        let old = self.changed(named.key).parts.insert(version, None).flatten();
        let signature = old.and_then(|old| self.b.facts.decls[old].signature);
        self.hide(old);
        let (least, most) = signature.map_or((0, None), |id| (self.b.facts.signatures[id].min_args, self.b.facts.signatures[id].max_args));
        let name = self.named("function", to);
        let decl = self.declare(to, name, DeclKind::Function, marks::NONE, Flags::EXPORTED, named.key.0);
        let types = self.b.facts.names.iter().find(|(id, _)| self.b.facts.name(*id) == version).map(|(id, _)| self.b.facts.text(id).to_string());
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
            if let Some(name) = child(node, &["name"]).filter(|_| matches!(space, "constraint" | "trigger" | "policy")) {
                self.part(space, name, &self.row(table));
            }
            return;
        }
        let what = self.b.source[node.byte_range()].get(..40).unwrap_or_default().to_lowercase();
        let is_type = has(node, "kw_type") || has(node, "kw_domain") || what.starts_with("comment on type") || what.starts_with("comment on domain");
        let is_moved = node.kind() == "AlterObjectSchemaStmt";
        for name in all(node, &["qualified_name", "any_name"]) {
            let named = self.object(if is_type { "type" } else { "table" }, &words(name), Usage::Read);
            if let (true, Some(named), Some(schema)) = (is_moved, named, child(node, &["name"])) {
                // Nobody follows it there yet.
                self.changed(named.key).is_doubted = true;
                self.object("schema", &[schema], Usage::Read);
            }
        }
        if has(node, "kw_schema") && !is_moved || what.contains("on schema") {
            for name in all(node, &["name"]) {
                self.object("schema", &[name], Usage::Read);
            }
        }
        self.walk_all(parts(node).filter(|part| part.kind().contains("expr") || part.kind() == "func_application"), env);
    }
}

impl Object {
    fn at(path: TypePath) -> Self {
        let (decl, on, rows) = (None, None, None);
        Self { decl, path, parts: HashMap::new(), is_whole: false, is_soft: false, is_doubted: false, on, rows }
    }
}
