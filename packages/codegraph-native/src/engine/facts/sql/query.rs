//! Queries: the tables behind `FROM`, what `WITH` names, and the columns that an expression can mean.

use std::rc::Rc;

use tree_sitter::Node;

use super::body::Var;
use super::tree::{all, child, first, has, items, words};
use super::{schema_path, Named, Sql};
use crate::engine::facts::builder::{parts, Builder};
use crate::engine::facts::flags::sql as marks;
use crate::engine::facts::{DeclId, DeclKind, Flags, Place, Roles, Term, TermId, Usage, UseId, ROOT_PATH};
use crate::engine::name::Name;

/// The statements that give rows.
pub(super) const QUERIES: [&str; 5] = ["SelectStmt", "InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"];

/// A function that runs for the rows of more tables than this is a use of the first ones.
const MAX_EACH: usize = 64;

/// What `FROM orders (NOLOCK)` tells SQL Server to do with the table.
const HINTS: &str =
    "forcescan forceseek holdlock index nolock noexpand nowait paglock readcommitted readcommittedlock \
    readpast readuncommitted repeatableread rowlock serializable snapshot tablock tablockx updlock xlock";

/// What a row has under a name.
#[derive(Clone, Copy)]
pub(super) enum Known {
    Here(DeclId),
    /// A declaration that only counts if no other file has made the table before.
    Soft(DeclId, TermId),
    /// Whatever another use in the file means.
    Same(UseId),
    /// A value that nothing declares, such as the result of a function.
    Made,
    No,
    /// Only other files can say.
    Ask(TermId),
    Unread,
}

/// Something in a `FROM` list.
#[derive(Clone)]
pub(super) struct Row {
    /// The name in front of its columns.
    name: Option<Name>,
    alias: Option<DeclId>,
    /// The database itself gives the name: `NEW`, `excluded`.
    is_given: bool,
    of: Of,
}

#[derive(Clone)]
enum Of {
    Table(Named),
    Rows(Rc<Rows>),
    /// A function runs for the rows of each of these tables.
    Each(Rc<[Row]>),
    Unread,
}

/// The columns that a query gives.
#[derive(Clone, Default)]
pub(super) struct Rows {
    pub own: Vec<(Name, Known)>,
    /// Everything of these belongs to it as well: `*`.
    more: Vec<Row>,
    pub is_open: bool,
    /// Whether the name of the query stands for it here depends on the database.
    is_doubted: bool,
}

/// Queries that have a name.
pub(super) type Given = Vec<(Name, DeclId, Rc<Rows>)>;

/// What an expression sees, from the inside out.
#[derive(Default)]
pub(super) struct Env<'e> {
    pub rows: Vec<Row>,
    up: Option<&'e Env<'e>>,
    with: Given,
    /// The parameters and variables of the function around it, the nearest last. A column comes before them.
    vars: &'e [Var],
    /// The results of the query. Some clauses see them, if nothing else has the name.
    late: Vec<(Name, Known)>,
}

impl Row {
    pub(super) fn unknown() -> Self {
        Self { name: None, alias: None, is_given: false, of: Of::Unread }
    }

    pub(super) fn of_rows(rows: Rows) -> Self {
        Self { of: Of::Rows(Rc::new(rows)), ..Self::unknown() }
    }

    pub(super) fn of_each(rows: Vec<Row>) -> Self {
        Self { of: Of::Each(rows.into()), ..Self::unknown() }
    }

    pub(super) fn of_table(table: Named) -> Self {
        Self { name: Some(table.key.1), alias: None, is_given: false, of: Of::Table(table) }
    }

    /// The same row under the name of a variable that the database itself gives.
    pub(super) fn called(&self, name: &str) -> Self {
        Self { name: Some(Name::new(&format!("table.{name}"))), of: self.of.clone(), alias: None, is_given: true }
    }

    /// The use that names the table, for a place that names it again.
    fn table(&self) -> Option<TermId> {
        match self.of {
            Of::Table(Named { term, .. }) if term != Builder::unknown() && !self.is_given => Some(term),
            _ => None,
        }
    }
}

impl Rows {
    pub(super) fn unread() -> Self {
        Self { is_open: true, ..Self::default() }
    }

    pub(super) fn of(row: Row) -> Self {
        Self::of_rows(vec![row])
    }

    /// All columns of all of these.
    pub(super) fn of_rows(more: Vec<Row>) -> Self {
        Self { more, ..Self::default() }
    }

    pub(super) fn of_columns(own: Vec<(Name, Known)>) -> Self {
        Self { own, ..Self::default() }
    }

    fn known(&self, sql: &Sql, name: Name) -> Known {
        if let Some((_, known)) = self.own.iter().find(|(own, _)| *own == name) {
            return *known;
        }
        let found = self.more.iter().map(|row| sql.known_in(row, name)).find(|known| !matches!(known, Known::No));
        found.unwrap_or(if self.is_open { Known::Unread } else { Known::No })
    }

    /// The uses of tables that give all their columns.
    pub(super) fn tables(&self) -> Vec<TermId> {
        self.more.iter().filter_map(Row::table).collect()
    }

    /// The names of all results that the file itself gives, also behind `*`.
    pub(super) fn all_labels(&self) -> Vec<DeclId> {
        let behind =
            self.more
                .iter()
                .filter_map(|row| if let Of::Rows(rows) = &row.of { Some(rows.all_labels()) } else { None });
        self.labels().into_iter().map(|(_, decl)| decl).chain(behind.flatten()).collect()
    }

    /// The names that the query itself gives to columns.
    pub(super) fn labels(&self) -> Vec<(Name, DeclId)> {
        let label =
            |(name, known): &(Name, Known)| if let Known::Here(decl) = known { Some((*name, *decl)) } else { None };
        self.own.iter().filter_map(label).collect()
    }
}

impl<'e> Env<'e> {
    pub(super) fn of(row: Row) -> Self {
        Self::of_rows(vec![row])
    }

    pub(super) fn of_rows(rows: Vec<Row>) -> Self {
        Self { rows, ..Self::default() }
    }

    /// What a function sees around each query in it.
    pub(super) fn of_body(vars: &'e [Var], with: Given) -> Self {
        Self { vars, with, ..Self::default() }
    }

    fn inside(up: &'e Env<'e>) -> Self {
        Self { up: Some(up), ..Self::default() }
    }

    fn outwards(&self) -> impl Iterator<Item = &Env<'e>> {
        std::iter::successors(Some(self), |env| env.up)
    }

    /// The nearest variable with the name of this column that can stand in such a place.
    fn var(&self, name: Name, can_stand: fn(&Var) -> bool) -> Option<&Var> {
        self.outwards().find_map(|env| env.vars.iter().rev().find(|var| var.name == name && can_stand(var)))
    }
}

impl Sql<'_, '_> {
    pub(super) fn known_in(&self, row: &Row, name: Name) -> Known {
        let table = match &row.of {
            Of::Rows(rows) => return rows.known(self, name),
            Of::Unread => return Known::Unread,
            Of::Each(rows) => {
                let found = rows.iter().map(|row| self.known_in(row, name)).find(|known| !matches!(known, Known::No));
                return found.unwrap_or(Known::No);
            }
            Of::Table(table) => table,
        };
        let Some(object) = table.at.map(|at| &self.objects[at]) else { return Known::Ask(table.term) };
        // A statement that makes a table has no other one in mind.
        let is_own = table.term == Builder::unknown();
        let is_soft = object.is_soft && !is_own || table.is_guess;
        match (object.parts.get(&name), &object.rows) {
            (Some(Some(decl)), _) if is_soft => Known::Soft(*decl, table.term),
            (Some(Some(decl)), _) => Known::Here(*decl),
            (Some(None), _) => Known::No,
            (None, Some(rows)) => rows.known(self, name),
            (None, None) if object.is_whole && !is_soft => Known::No,
            // Everything that a new table can have without a word about it comes from another one.
            (None, None) if object.decl.is_some() && is_own => Known::Unread,
            _ => Known::Ask(table.term),
        }
    }

    /// Takes note of the use of a member: a column, or something else that belongs to a table.
    pub(super) fn part(&mut self, space: &str, node: Node, of: &Row) {
        self.among(space, node, &[std::slice::from_ref(of)], None);
    }

    /// Takes note of a name that the rows of one of these levels have, the nearest first.
    fn among(&mut self, space: &str, node: Node, levels: &[&[Row]], late: Option<Known>) -> Option<Known> {
        let name = self.named(space, node);
        let known = self.known(name);
        let (mut asked, mut is_unread) = (Vec::new(), false);
        let mut last = late;
        let twins = self.twins(known);
        for rows in levels {
            let mut said: Vec<_> = rows.iter().map(|row| self.known_in(row, known)).collect();
            let here = said.iter().find(|one| matches!(one, Known::Here(_) | Known::Same(_) | Known::Made));
            if let Some(here) = here {
                last = Some(*here);
                break;
            }
            for (row, one) in rows.iter().zip(&mut said).filter(|(_, one)| matches!(one, Known::No)) {
                let other = twins.iter().find_map(|twin| match self.known_in(row, *twin) {
                    Known::Here(decl) | Known::Soft(decl, _) => Some(decl),
                    _ => None,
                });
                if let Some(other) = other {
                    self.open_uses([other]);
                    *one = Known::Unread;
                }
            }
            let terms = said.iter().filter_map(|one| match one {
                Known::Ask(term) | Known::Soft(_, term) => Some(*term),
                Known::Unread => Some(Builder::unknown()),
                _ => None,
            });
            let terms: Vec<_> = terms.collect();
            is_unread |= said.iter().any(|one| matches!(one, Known::Unread));
            let soft = said.iter().find(|one| matches!(one, Known::Soft(..)));
            last = soft.copied().filter(|_| late.is_none()).or(last);
            if !terms.is_empty() {
                let list = self.b.list(&terms);
                asked.push(self.b.term(Term::OneOf(list)));
            }
            if soft.is_some() {
                break;
            }
        }
        let last = last.filter(|last| !matches!(last, Known::Ask(_) | Known::Unread | Known::No));
        if asked.is_empty() {
            let term = match last {
                Some(Known::Here(decl) | Known::Soft(decl, _)) => {
                    // The alias of a function is the name of its only column as well.
                    let name = self.b.facts.decls[decl].name;
                    self.mean(node, name, decl, Usage::Read);
                    return last;
                }
                Some(Known::Same(id)) => {
                    let of = self.b.term(Term::Name(id));
                    let of = self.b.term(Term::Cast(of));
                    self.ask(node, name, of, None, Usage::Read)
                }
                _ => {
                    let nothing = self.nothing();
                    self.ask(node, name, nothing, None, Usage::Read)
                }
            };
            return last.or_else(|| self.same(term));
        }
        let hint = match last {
            Some(Known::Here(decl) | Known::Soft(decl, _)) => Some(decl),
            _ => None,
        };
        if let Some(Known::Same(id)) = last {
            asked.push(self.b.term(Term::Name(id)));
        }
        let list = self.b.list(&asked);
        let of = self.b.term(Term::Union(list));
        let term = self.ask(node, name, of, hint, Usage::Read);
        if is_unread && hint.is_none() {
            self.unsure(term);
        }
        self.same(term)
    }

    fn same(&self, term: TermId) -> Option<Known> {
        match self.b.facts.terms[term] {
            Term::Name(id) => Some(Known::Same(id)),
            _ => None,
        }
    }

    /// A name without anything in front of it.
    fn bare(&mut self, node: Node, env: &Env) -> Option<Known> {
        let column = Name::new(&format!("column.{}", self.text(node)));
        self.late_twin(column, env);
        let levels: Vec<&[Row]> = env.outwards().map(|env| &env.rows[..]).filter(|rows| !rows.is_empty()).collect();
        let late =
            env.outwards().find_map(|env| env.late.iter().find(|(name, _)| *name == column)).map(|(_, known)| *known);
        let var = env.var(column, |var| var.is_bare).and_then(|var| var.decl).map(Known::Here);
        if self.is_variable_first && var.is_some() {
            return self.among("column", node, &[], var);
        }
        let late = late.or(var);
        let said: Vec<_> = levels.iter().flat_map(|rows| rows.iter()).map(|row| self.known_in(row, column)).collect();
        if late.is_some() || said.iter().any(|known| !matches!(known, Known::No | Known::Ask(_) | Known::Unread)) {
            return self.among("column", node, &levels, late);
        }
        let Some((row, space)) = self.row_named(node, env) else { return self.among("column", node, &levels, None) };
        if said.iter().all(|known| matches!(known, Known::No)) {
            self.qualifier(node, env);
            return None;
        }
        // If none of the tables has such a column, the name means the row.
        let found = self.among("column", node, &levels, None);
        if let Some(Known::Same(column)) = found {
            self.b.facts.uses[column].usage = Usage::Qualifier;
            let column = self.b.term(Term::Name(column));
            let of = self.b.term(Term::Either(column, row.table().unwrap_or(Builder::unknown())));
            let name = self.named(if row.alias.is_some() { space } else { "table" }, node);
            self.ask(node, name, of, row.alias, Usage::Read);
        }
        found
    }

    /// Whether a result of the query has the name with other capitals, so that only SQLite finds it.
    fn late_twin(&mut self, column: Name, env: &Env) -> bool {
        let twins = self.twins(column);
        let late = env.outwards().flat_map(|env| &env.late).filter(|(name, _)| twins.contains(name));
        let late: Vec<_> =
            late.filter_map(|(_, known)| if let Known::Here(decl) = known { Some(*decl) } else { None }).collect();
        self.open_uses(late.iter().copied());
        !late.is_empty()
    }

    /// The row with a name, and what the tables call the kind of that name.
    fn row_named(&mut self, node: Node, env: &Env) -> Option<(Row, &'static str)> {
        let text = self.text(node);
        let names = ["alias", "table"].map(|space| Name::new(&format!("{space}.{text}")));
        let twins: Vec<_> = names.iter().flat_map(|name| self.twins(*name)).collect();
        let named = |env: &Env, names: &[Name]| -> Vec<Row> {
            env.rows.iter().filter(|row| row.name.is_some_and(|name| names.contains(&name))).cloned().collect()
        };
        let rows = env.outwards().map(|env| (named(env, &names), named(env, &twins)));
        let (rows, others) =
            rows.into_iter().find(|(rows, others)| !rows.is_empty() || !others.is_empty()).unwrap_or_default();
        // Only SQLite takes `"O"` for `o`.
        if rows.is_empty() && !others.is_empty() {
            self.open_uses(others.iter().filter_map(|row| row.alias));
            for table in others.iter().filter(|row| row.alias.is_none()).filter_map(Row::table) {
                let (name, of) = (self.named("table", node), self.b.term(Term::Cast(table)));
                self.ask(node, name, of, None, Usage::Perhaps);
            }
            return None;
        }
        // `from one.t, two.t` has two rows of one name, and no database takes it without the schema.
        if rows.len() > 1 {
            return None;
        }
        rows.into_iter().next().map(|row| (row, "alias")).or_else(|| {
            let var = env.var(Name::new(&format!("column.{text}")), |var| var.row.is_some())?;
            let row = var.row.clone()?;
            Some((Row { name: None, alias: var.decl, is_given: var.decl.is_none(), ..row }, var.space))
        })
    }

    /// Takes note of the name in front of a column, and gives the row that it stands for.
    fn qualifier(&mut self, node: Node, env: &Env) -> Option<Row> {
        let Some((row, space)) = self.row_named(node, env) else {
            self.leave_open("alias", node);
            return None;
        };
        match (row.alias, row.table()) {
            (Some(alias), _) => {
                let name = self.named(space, node);
                self.mean(node, name, alias, Usage::Qualifier);
            }
            (None, Some(table)) => {
                let name = self.named("table", node);
                let of = self.b.term(Term::Cast(table));
                self.ask(node, name, of, None, Usage::Qualifier);
            }
            _ => self.leave_open("alias", node),
        }
        Some(row)
    }

    /// `total`, `o.total` or `o.*`.
    fn column(&mut self, node: Node, env: &Env) -> Option<Known> {
        for index in all(node, &["a_expr"]) {
            self.walk(index, env);
        }
        let is_star = self.b.source[node.byte_range()].trim_end().ends_with('*');
        self.path(&words(node), is_star, env)
    }

    /// The words of a column with what stands in front of it.
    pub(super) fn path(&mut self, path: &[Node], is_star: bool, env: &Env) -> Option<Known> {
        let (last, before) = path.split_last()?;
        if is_star {
            let row = self.qualifier(*last, env);
            self.schema_of(before, &row);
            return None;
        }
        let Some((of, schema)) = before.split_last() else { return self.bare(*last, env) };
        let row = self.qualifier(*of, env);
        self.schema_of(schema, &row);
        let Some(row) = row else {
            self.leave_open("column", *last);
            return None;
        };
        let Of::Each(rows) = &row.of else { return self.among("column", *last, &[std::slice::from_ref(&row)], None) };
        // The name means the column of each table, so it is a use of all of them.
        let name = Name::new(&format!("column.{}", self.text(*last)));
        let having: Vec<_> =
            rows.iter().filter(|row| !matches!(self.known_in(row, name), Known::No)).take(MAX_EACH).cloned().collect();
        if having.is_empty() {
            self.leave_open("column", *last);
        }
        having.iter().filter_map(|row| self.among("column", *last, &[std::slice::from_ref(row)], None)).last()
    }

    /// The schema in `app.orders.total`.
    fn schema_of(&mut self, before: &[Node], row: &Option<Row>) {
        if let (Some(schema), Some(_)) = (before.last(), row) {
            self.object("schema", &[*schema], Usage::Qualifier);
        }
    }

    pub(super) fn walk_all<'t>(&mut self, nodes: impl Iterator<Item = Node<'t>>, env: &Env) {
        nodes.for_each(|node| self.walk(node, env));
    }

    /// Reads an expression, and whatever stands around one.
    pub(super) fn walk(&mut self, node: Node, env: &Env) {
        match node.kind() {
            "columnref" => drop(self.column(node, env)),
            "select_with_parens" | "SelectStmt" | "select_no_parens" => drop(self.query(node, env)),
            "Typename" => drop(self.type_name(node)),
            "func_application" => self.call(node, env),
            "param_name" | "ColLabel" | "BareColLabel" | "ERROR" => {}
            _ => {
                // A list, and a chain of operators, nests to the left.
                let (mut chain, mut inner) = (vec![node], node);
                while let Some(next) = first(inner).filter(|next| next.kind() == node.kind()) {
                    chain.push(next);
                    inner = next;
                }
                let innermost = chain.len() - 1;
                for (at, each) in chain.iter().enumerate().rev() {
                    self.walk_all(parts(*each).skip(usize::from(at != innermost)), env);
                }
            }
        }
    }

    /// Takes note of the name of a type, and gives the row that a value of it is.
    pub(super) fn type_name(&mut self, node: Node) -> Option<Row> {
        for modifier in all(node, &["a_expr"]) {
            self.walk(modifier, &Env::default());
        }
        // A type of the language has a node of its own.
        let named = all(node, &["GenericType"]).first().copied()?;
        self.type_path(&words(named))
    }

    /// Every table is a type as well.
    pub(super) fn type_path(&mut self, path: &[Node]) -> Option<Row> {
        let (last, before) = path.split_last()?;
        let mut places =
            before.last().map_or(self.search_path.clone(), |schema| vec![schema_path(&self.text(*schema))]);
        if places.contains(&ROOT_PATH) && before.is_empty() {
            places.extend(self.usual);
        }
        let text = self.text(*last);
        let has = |space: &str| {
            let found = self.standing(&places, Name::new(&format!("{space}.{text}")));
            found.is_some_and(|key| self.now(key).is_some())
        };
        let space = if !has("type") && has("table") { "table" } else { "type" };
        self.object(space, path, Usage::Read).map(Row::of_table)
    }

    fn call(&mut self, node: Node, env: &Env) {
        let mut given = child(node, &["func_arg_list"]).map_or(Vec::new(), items);
        given.extend(child(node, &["func_arg_expr"]));
        if let Some(name) = child(node, &["func_name"]) {
            let path = words(name);
            let callee = self.called(&path, given.len() as u16);
            let args = self.b.list(&[]);
            let call = self.b.term(Term::Call { callee, args });
            for name in given.into_iter().filter_map(|each| child(each, &["param_name"])) {
                let known = self.named("column", name);
                self.ask(name, known, call, None, Usage::Read);
            }
        }
        self.walk_all(parts(node).filter(|part| part.kind() != "func_name"), env);
    }

    /// Takes note of the call of a function. The versions of it that take as many arguments can be meant.
    pub(super) fn called(&mut self, path: &[Node], count: u16) -> TermId {
        let Some((last, before)) = path.split_last() else { return Builder::unknown() };
        let name = self.named("function", *last);
        let (places, of) = self.places(before.last().copied());
        let known = self.known(name);
        if self.is_open(known, &places, before.is_empty()) {
            self.leave_open("function", *last);
            return Builder::unknown();
        }
        let found = self.standing(&places, known);
        // Nobody writes the schema if the connection says where names are looked for.
        let home = self.homes.get(&known).filter(|homes| before.is_empty() && homes.len() == 1);
        let key = found.or(home.map(|homes| (homes[0], known)));
        let at = key.and_then(|key| self.now(key));
        let own: Vec<DeclId> = at.map_or(Vec::new(), |at| self.objects[at].parts.values().flatten().copied().collect());
        let facts = &self.b.facts;
        let takes = |decl: &DeclId| facts.decls[*decl].signature.is_none_or(|id| facts.signatures[id].takes(count));
        let mut fitting: Vec<_> = own.into_iter().filter(takes).collect();
        fitting.sort_unstable_by_key(|decl| decl.index());
        // Of several, only the types of the arguments say which one it is.
        if fitting.len() > 1 {
            self.leave_open("function", *last);
            return Builder::unknown();
        }
        // What the file has said about a version counts more than what another file has.
        let said = at.map_or(Vec::new(), |at| {
            self.objects[at].parts.keys().filter_map(|version| self.types.get(version)).copied().collect()
        });
        let mut said: Vec<TermId> = said;
        said.sort_unstable_by_key(|term| term.index());
        let said = self.b.list(&said);
        let said = self.b.term(Term::OneOf(said));
        let of = self.b.term(Term::Map(of, said));
        self.ask(*last, name, of, fitting.last().copied(), Usage::Call(Some(count)))
    }

    // --- queries

    fn with(&mut self, node: Node, env: &mut Env) {
        let is_recursive = has(node, "kw_recursive");
        let around = self.itself.take();
        let mut queries = Vec::new();
        for each in child(node, &["cte_list"]).map(items).unwrap_or_default() {
            let (Some(name), Some(body)) = (child(each, &["name"]), child(each, &["PreparableStmt"])) else { continue };
            let known = self.named("alias", name);
            let decl = self.local("alias", name);
            let list = child(each, &["opt_name_list"]).map(|list| all(list, &["name"])).unwrap_or_default();
            let own: Vec<_> = list.into_iter().map(|column| self.label(column)).collect();
            queries.push((self.known(known), decl, own, body));
        }
        // With `RECURSIVE` each query sees all others, also the later ones. Without it, SQLite does that and PostgreSQL not.
        let ahead = |(known, decl, own, _): &(Name, DeclId, Vec<(Name, Known)>, Node)| {
            let rows = Rows { is_open: own.is_empty(), is_doubted: !is_recursive, own: own.clone(), ..Rows::default() };
            (*known, *decl, Rc::new(rows))
        };
        let first = env.with.len();
        for (at, (known, decl, own, body)) in queries.iter().enumerate() {
            env.with.extend(queries[at + usize::from(!is_recursive)..].iter().map(ahead));
            self.itself = (!is_recursive || own.is_empty()).then_some((*known, *decl, is_recursive));
            let found = self.run(*body, env);
            env.with.truncate(first + at);
            env.with.push((*known, *decl, Rc::new(renamed(found, own.clone()))));
        }
        self.itself = around;
    }

    /// Declares something that only the statement around it can name.
    pub(super) fn local(&mut self, space: &str, node: Node) -> DeclId {
        let name = self.named(space, node);
        let (scope, container) = (self.b.scope(), self.b.container());
        let is_open = if self.is_template { Flags::OPEN_USES } else { Flags::default() };
        let decl = self.b.declare_at(
            node,
            name,
            DeclKind::Variable,
            Flags::OUTLINE_HIDDEN | Flags::IMPLICIT_PRIVATE | is_open | marks::NONE,
            scope,
            container,
        );
        let word = self.text(node).to_lowercase();
        self.also_known(decl, &word);
        self.also_lower(decl);
        decl
    }

    fn label(&mut self, node: Node) -> (Name, Known) {
        let decl = self.local("column", node);
        (self.known(self.b.facts.decls[decl].name), Known::Here(decl))
    }

    pub(super) fn query(&mut self, node: Node, env: &Env) -> Rows {
        let mut node = node;
        while matches!(
            node.kind(),
            "SelectStmt" | "select_with_parens" | "PreparableStmt" | "select_clause" | "create_query"
        ) {
            let Some(inner) = first(node) else { return Rows::unread() };
            node = inner;
        }
        match node.kind() {
            "select_no_parens" => {
                let mut env = Env::inside(env);
                if let Some(with) = child(node, &["with_clause"]) {
                    self.with(with, &mut env);
                }
                let main = ["select_clause", "simple_select", "values_clause"];
                let Some(main) = child(node, &main) else { return Rows::unread() };
                let rest: Vec<_> = parts(node).filter(|part| *part != main && part.kind() != "with_clause").collect();
                self.select(main, &env, &rest)
            }
            "simple_select" | "values_clause" => self.select(node, env, &[]),
            _ => {
                self.walk(node, env);
                Rows::unread()
            }
        }
    }

    /// Reads a query with the clauses behind it, which see its tables and its results.
    fn select(&mut self, node: Node, up: &Env, behind: &[Node]) -> Rows {
        let mut node = node;
        while node.kind() == "select_clause" {
            let Some(inner) = first(node) else { return Rows::unread() };
            node = inner;
        }
        if node.kind() != "simple_select" {
            let rows = if node.kind() == "values_clause" { self.values(node, up) } else { self.query(node, up) };
            return self.behind(behind, Env::inside(up), rows);
        }
        if let Some(values) = child(node, &["values_clause"]) {
            let rows = self.values(values, up);
            return self.behind(behind, Env::inside(up), rows);
        }
        if let Some(whole) = child(node, &["relation_expr"]) {
            let named = self.relation(Some(whole));
            return Rows { more: vec![self.row(named)], ..Rows::default() };
        }
        // `UNION` gives the columns of its first query.
        let mut sides =
            parts(node).filter(|part| matches!(part.kind(), "simple_select" | "select_clause" | "select_with_parens"));
        if let Some(first) = sides.next() {
            let itself = self.itself;
            let rows = self.select(first, up, &[]);
            self.itself = None;
            let mut around = Env::inside(up);
            let given = |(name, decl, is_sure): (Name, DeclId, bool)| {
                (name, decl, Rc::new(Rows { is_doubted: !is_sure, ..rows.clone() }))
            };
            around.with.extend(itself.map(given));
            sides.for_each(|side| drop(self.select(side, &around, &[])));
            return self.behind(behind, Env::inside(up), rows);
        }
        let mut env = Env::inside(up);
        if let Some(from) = child(node, &["from_clause"]) {
            self.from(from, &mut env);
        }
        let list = child(node, &["opt_target_list", "target_list"]);
        let rows = list.map_or(Rows::default(), |list| self.results(list, &env));
        env.late = rows.own.clone();
        for part in parts(node).filter(|part| !matches!(part.kind(), "from_clause" | "opt_target_list" | "target_list"))
        {
            // `DISTINCT ON (total)`
            match child(part, &["expr_list"]).filter(|_| part.kind() == "distinct_clause") {
                Some(list) => items(list).into_iter().for_each(|by| self.result_first(by, Some(by), &env)),
                None => self.walk(part, &env),
            }
        }
        self.behind(behind, env, rows)
    }

    fn values(&mut self, node: Node, env: &Env) -> Rows {
        self.walk_lists(node, env);
        let made = |at: usize| (Name::new(&format!("column.column{}", at + 1)), Known::Made);
        let first = all(node, &["expr_list"]).first().map_or(0, |list| items(*list).len());
        Rows { own: (0..first).map(made).collect(), ..Rows::default() }
    }

    fn walk_lists(&mut self, node: Node, env: &Env) {
        for list in all(node, &["expr_list"]) {
            self.walk(list, env);
        }
    }

    /// `ORDER BY` and `DISTINCT ON` take a result before a column of the tables.
    fn result_first(&mut self, by: Node, value: Option<Node>, env: &Env) {
        let plain = value.and_then(whole_column).map(words).filter(|path| path.len() == 1);
        let result = plain.and_then(|path| {
            let name = Name::new(&format!("column.{}", self.text(path[0])));
            let late = env.late.iter().find(|(own, _)| *own == name).map(|(_, known)| *known);
            let is_twin = late.is_none() && self.late_twin(name, env);
            late.or(is_twin.then_some(Known::Unread)).map(|known| (path[0], known))
        });
        match result {
            Some((name, Known::Unread)) => self.leave_open("column", name),
            Some((name, known)) => drop(self.among("column", name, &[], Some(known))),
            None => self.walk(by, env),
        }
    }

    /// The clauses behind a query.
    fn behind(&mut self, parts_behind: &[Node], mut env: Env, rows: Rows) -> Rows {
        env.late = rows.own.clone();
        for part in parts_behind {
            if !matches!(part.kind(), "opt_sort_clause" | "sort_clause") {
                self.walk(*part, &env);
                continue;
            }
            for by in all(*part, &["sortby"]) {
                self.result_first(by, first(by), &env);
            }
        }
        rows
    }

    /// The results that a query lists.
    fn results(&mut self, list: Node, env: &Env) -> Rows {
        let mut rows = Rows::default();
        for each in all(list, &["target_el"]) {
            if self.b.source[each.byte_range()].trim() == "*" {
                rows.more.extend(env.rows.iter().cloned());
                rows.is_open |= env.rows.is_empty();
                continue;
            }
            let Some(value) = first(each) else { continue };
            let plain = whole_column(value);
            let known = match plain {
                Some(column) => self.column(column, env),
                None => {
                    self.walk(value, env);
                    None
                }
            };
            let label = child(each, &["ColLabel", "BareColLabel"]);
            // Without `AS` it can be the start of whatever the parser did not understand.
            if let Some(label) = label.filter(|label| list.has_error() && label.kind() == "BareColLabel") {
                self.leave_open("column", label);
                rows.is_open = true;
                continue;
            }
            if let Some(label) = label {
                let label = self.label(label);
                rows.own.push(label);
                continue;
            }
            let Some(column) = plain else {
                let name =
                    all(value, &["func_name", "columnref"]).first().and_then(|name| words(*name).last().copied());
                let name = name.map_or(Name::new("column.?"), |name| Name::new(&format!("column.{}", self.text(name))));
                rows.own.push((name, Known::Made));
                continue;
            };
            let Some(last) = words(column).last().copied() else { continue };
            if self.b.source[column.byte_range()].trim_end().ends_with('*') {
                let row = self.row_named(last, env).map(|(row, _)| row);
                rows.is_open |= row.is_none();
                rows.more.extend(row);
            } else {
                // `SELECT o FROM orders o` gives the name of the row to a column, which others can read.
                let is_column = matches!(known, Some(Known::Here(_) | Known::Soft(..)));
                let row = if is_column || words(column).len() > 1 { None } else { self.row_named(last, env) };
                if let Some(alias) = row.and_then(|(row, _)| row.alias) {
                    self.b.facts.decls[alias].flags |= marks::PASSED;
                }
                rows.own.push((Name::new(&format!("column.{}", self.text(last))), known.unwrap_or(Known::Made)));
            }
        }
        rows
    }

    pub(super) fn from(&mut self, node: Node, env: &mut Env) {
        for part in parts(node) {
            match part.kind() {
                "table_ref" => self.table(part, env),
                "from_list" | "joined_table" => self.from(part, env),
                "join_qual" if has(part, "kw_using") => {
                    // The column of each side.
                    let (left, right) = env.rows.split_at(env.rows.len().saturating_sub(1));
                    for name in all(part, &["name"]) {
                        let before = self.b.facts.uses.len();
                        self.among("column", name, &[left], None);
                        self.among("column", name, &[right], None);
                        self.excuse(name, before);
                    }
                }
                "join_qual" => self.walk(part, env),
                _ => {}
            }
        }
    }

    /// Both sides of `USING` can name a table's column, or both one of the statement. Then no other kind is missing.
    fn excuse(&mut self, name: Node, before: usize) {
        let own = &self.b.facts.uses.as_slice()[before..];
        let has_value = own.iter().any(|each| matches!(each.place, Place::Bare | Place::KeyOrName(_)));
        let has_key = own.iter().any(|each| matches!(each.place, Place::Key(_) | Place::KeyOrName(_)));
        let value = if has_value { Roles::default() } else { Roles::VALUE };
        let key = if has_key { Roles::default() } else { Roles::KEY };
        self.b.lacks(name, value | key);
    }

    fn table(&mut self, node: Node, env: &mut Env) {
        if let Some(joined) = child(node, &["joined_table"]) {
            return self.from(joined, env);
        }
        let mut row = Row::unknown();
        if let Some(name) = child(node, &["relation_expr"]) {
            row = self.source(&words(name), env);
        } else if let Some(query) = child(node, &["select_with_parens"]) {
            let none = Env::default();
            let around = if has(node, "kw_lateral") { &*env } else { env.up.unwrap_or(&none) };
            let rows = self.query(query, around);
            row.of = Of::Rows(Rc::new(rows));
        } else if let Some(table) = child(node, &["func_table"]).and_then(|function| self.hinted(function)) {
            // To PostgreSQL that is the call of a function, so the table is only likely.
            let table = self.object("table", &table, Usage::Perhaps);
            row = self.row(table);
        } else if let Some(function) = child(node, &["func_table"]) {
            self.walk(function, env);
            let name = all(function, &["func_name"]).first().and_then(|name| words(*name).last().copied());
            row.name = name.map(|name| Name::new(&format!("alias.{}", self.text(name))));
        }
        let alias = child(node, &["alias_clause", "func_alias_clause", "opt_alias_clause"]);
        // `FROM orders FORCE INDEX (total_idx)`
        if let Some(alias) = alias.filter(|alias| !self.is_misnamed(&[*alias])) {
            self.alias(alias, &mut row);
        }
        // `unnest(ids) AS id` has one column with that name.
        if let (Of::Unread, Some(alias), None, true) = (&row.of, row.alias, row.table(), has(node, "func_table")) {
            let known = format!("column.{}", self.b.facts.text(self.b.facts.decls[alias].name).to_lowercase());
            self.also_known(alias, &known);
            let name = Name::new(&known);
            row.of = Of::Rows(Rc::new(Rows { own: vec![(name, Known::Here(alias))], ..Rows::unread() }));
        }
        env.rows.push(row);
    }

    /// The name of the table in `orders (NOLOCK)`.
    fn hinted<'t>(&self, function: Node<'t>) -> Option<Vec<Node<'t>>> {
        let call = all(function, &["func_application"]).first().copied()?;
        let given = items(child(call, &["func_arg_list"])?);
        given.iter().all(|each| self.is_hint(*each)).then(|| child(call, &["func_name"]).map(words))?
    }

    fn is_hint(&self, node: Node) -> bool {
        let text = self.text(node);
        HINTS.split_whitespace().any(|hint| hint == text.trim())
    }

    /// The table that a name behind `FROM` stands for.
    fn source(&mut self, path: &[Node], env: &Env) -> Row {
        if let [name] = path {
            let known = self.named("alias", *name);
            let wanted = self.known(known);
            let twins = self.twins(wanted);
            let with = env.outwards().find_map(|env| {
                let like = |names: &[Name]| env.with.iter().rev().find(|(name, ..)| names.contains(name)).cloned();
                like(&[wanted]).or_else(|| like(&twins))
            });
            if let Some((_, decl, _)) = with.as_ref().filter(|(name, _, rows)| *name != wanted || rows.is_doubted) {
                self.open_uses([*decl]);
                self.leave_open("alias", *name);
                self.object("table", path, Usage::Perhaps);
                return Row { name: Some(wanted), ..Row::unknown() };
            }
            if let Some((_, decl, rows)) = with {
                self.mean(*name, known, decl, Usage::Read);
                return Row { name: Some(wanted), alias: Some(decl), is_given: false, of: Of::Rows(rows) };
            }
        }
        let named = self.object("table", path, Usage::Read);
        self.row(named)
    }

    /// `AS o (id, total)`
    fn alias(&mut self, node: Node, row: &mut Row) {
        let mut names = all(node, &["ColId", "TableFuncElement", "name"]).into_iter().peekable();
        if let Some(name) = names.next_if(|name| name.kind() != "TableFuncElement") {
            let decl = self.local("alias", name);
            (row.name, row.alias) = (Some(self.known(self.b.facts.decls[decl].name)), Some(decl));
        }
        let names: Vec<_> = names.collect();
        // `FROM orders o (NOLOCK)`
        if names.iter().all(|name| self.is_hint(*name)) {
            return;
        }
        let mut own = Vec::new();
        for column in names {
            match child(column, &["ColId"]).filter(|_| column.kind() == "TableFuncElement") {
                Some(name) => {
                    own.push(self.label(name));
                    self.walk_all(parts(column).filter(|part| part.kind() == "Typename"), &Env::default());
                }
                None => own.push(self.label(column)),
            }
        }
        if !own.is_empty() {
            let is_open = matches!(row.of, Of::Table(_));
            let found = Rows { more: vec![Row { of: row.of.clone(), ..Row::unknown() }], ..Rows::default() };
            row.of = Of::Rows(Rc::new(if is_open { renamed(found, own) } else { Rows { own, ..Rows::default() } }));
        }
    }

    // --- statements

    pub(super) fn statement(&mut self, node: Node, env: &Env) {
        match node.kind() {
            kind if QUERIES.contains(&kind) => drop(self.result(node, env)),
            "ExplainStmt" | "PrepareStmt" | "DeclareCursorStmt" => {
                for inner in all(node, &QUERIES) {
                    self.statement(inner, env);
                }
            }
            _ => self.define(node, env),
        }
    }

    /// Reads a query that stands by itself, and gives the columns of its result.
    pub(super) fn result(&mut self, node: Node, env: &Env) -> Rows {
        let span = self.b.byte_span(&node.byte_range());
        self.b.enter(crate::engine::facts::ScopeKind::Block, span);
        let rows = self.run(node, env);
        self.b.leave();
        rows
    }

    /// Reads a statement that can stand in `WITH`, and gives the columns of its result.
    fn run(&mut self, node: Node, up: &Env) -> Rows {
        let mut node = node;
        while node.kind() == "PreparableStmt" {
            let Some(inner) = first(node) else { return Rows::unread() };
            node = inner;
        }
        let mut with = Env::inside(up);
        if let Some(clause) = child(node, &["opt_with_clause"]).and_then(first) {
            self.with(clause, &mut with);
        }
        let mut env = Env::inside(&with);
        match node.kind() {
            "InsertStmt" => return self.insert(node, &with),
            "UpdateStmt" | "DeleteStmt" | "MergeStmt" => {}
            _ => return self.query(node, &with),
        }
        let Some(target) = child(node, &["relation_expr_opt_alias"]) else { return Rows::unread() };
        let row = self.target(target, "relation_expr");
        env.rows.push(row.clone());
        for part in parts(node).filter(|part| matches!(part.kind(), "from_clause" | "using_clause")) {
            self.from(part, &mut env);
        }
        if node.kind() == "MergeStmt" {
            self.from(node, &mut env);
        }
        self.sets(node, &row, &env);
        for part in parts(node) {
            match part.kind() {
                "where_or_current_clause" | "a_expr" => self.walk(part, &env),
                "merge_when_list" => {
                    for when in all(part, &["merge_when_clause"]) {
                        self.sets(when, &row, &env);
                        all(when, &["insert_column_item"])
                            .into_iter()
                            .filter_map(first)
                            .for_each(|name| self.part("column", name, &row));
                        self.walk_lists(when, &env);
                    }
                }
                _ => {}
            }
        }
        self.returning(node, &env)
    }

    /// The table that a statement changes, under the name that it has there. It is never a query of `WITH`.
    fn target(&mut self, node: Node, table: &str) -> Row {
        let path = child(node, &[table]).map(words).unwrap_or_default();
        let mut row = self.source(&path, &Env::default());
        if let Some(alias) = child(node, &["ColId"]) {
            let decl = self.local("alias", alias);
            (row.name, row.alias) = (Some(self.known(self.b.facts.decls[decl].name)), Some(decl));
        }
        row
    }

    fn insert(&mut self, node: Node, with: &Env) -> Rows {
        let Some(target) = child(node, &["insert_target"]) else { return Rows::unread() };
        let row = self.target(target, "qualified_name");
        if let Some(rest) = child(node, &["insert_rest"]) {
            all(rest, &["insert_column_list"])
                .into_iter()
                .flat_map(items)
                .filter_map(first)
                .for_each(|name| self.part("column", name, &row));
            if let Some(query) = child(rest, &["SelectStmt"]) {
                self.query(query, with);
            }
        }
        let mut env = Env::inside(with);
        env.rows.push(row.clone());
        if let Some(conflict) = child(node, &["opt_on_conflict"]) {
            all(conflict, &["index_elem"]).into_iter().for_each(|each| self.indexed(each, &row));
            if let Some(name) = child(conflict, &["opt_conf_expr"]).and_then(|target| child(target, &["name"])) {
                self.part("constraint", name, &row);
            }
            // A bare name is a column of the table, and never of the row that was left out.
            let excluded = Env { rows: vec![row.called("excluded")], up: Some(&env), ..Env::default() };
            let both = Env { rows: vec![row.clone()], up: Some(&excluded), ..Env::default() };
            self.sets(conflict, &row, &both);
            self.walk_all(parts(conflict).filter(|part| part.kind() == "where_clause"), &both);
        }
        self.returning(node, &env)
    }

    fn sets(&mut self, node: Node, row: &Row, env: &Env) {
        for set in all(node, &["set_clause"]) {
            for target in all(set, &["set_target"]) {
                if let Some(name) = child(target, &["ColId"]) {
                    self.part("column", name, row);
                }
            }
            self.walk_all(parts(set).filter(|part| !part.kind().starts_with("set_target")), env);
        }
    }

    fn returning(&mut self, node: Node, env: &Env) -> Rows {
        let list = child(node, &["returning_clause"]).and_then(|clause| child(clause, &["target_list"]));
        list.map_or(Rows::default(), |list| self.results(list, env))
    }
}

/// The result of a query whose first columns get other names.
fn renamed(mut rows: Rows, own: Vec<(Name, Known)>) -> Rows {
    rows.own.drain(..own.len().min(rows.own.len()));
    rows.own.splice(0..0, own);
    rows
}

/// The column that an expression is as a whole.
fn whole_column(node: Node) -> Option<Node> {
    let mut inner = node;
    while inner.kind() != "columnref" {
        inner = first(inner).filter(|next| next.byte_range() == node.byte_range())?;
    }
    Some(inner)
}
