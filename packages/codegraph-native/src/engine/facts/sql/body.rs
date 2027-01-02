//! The body of a function or of a `DO` block: SQL, or PL/pgSQL with SQL in it. It stands in a text between quotes, and each
//! piece of it is parsed where it stands.

use std::ops::Range;
use std::rc::Rc;
use std::sync::OnceLock;

use tree_sitter::{Language as Grammar, Node};

use super::query::{Env, Given, Row, Rows};
use super::tree::{all, child, first, has, leaves, words};
use super::{Key, Sql};
use crate::engine::facts::builder::parts;
use crate::engine::facts::language::grammar_for_id;
use crate::engine::facts::tokens::{kinds_of, known_kinds, Kind, Tokens};
use crate::engine::facts::{DeclId, Language, ScopeId, ScopeKind, TypePath, Usage};
use crate::engine::name::Name;
use crate::parser_pool::parse_parts;

/// A parameter, a variable, or something else that the code around a query has a name for.
#[derive(Clone)]
pub(super) struct Var {
    /// The name as a column has it, because both stand in the same places.
    pub name: Name,
    /// Nothing for what the database itself gives: `NEW`.
    pub decl: Option<DeclId>,
    /// What can stand behind a dot.
    pub row: Option<Row>,
    /// What the tables call the kind of its name.
    pub space: &'static str,
    /// Whether the name alone means it.
    pub is_bare: bool,
    /// It has the columns of whatever it was last given.
    pub is_record: bool,
}

pub(super) struct Body {
    pub range: Range<usize>,
    pub is_sql: bool,
    pub scope: ScopeId,
    pub vars: Vec<Var>,
    pub search_path: Vec<TypePath>,
    /// Names a function that triggers call.
    pub key: Option<Key>,
}

fn plpgsql() -> Option<(Grammar, &'static [Kind])> {
    static KINDS: OnceLock<Box<[Kind]>> = OnceLock::new();
    let grammar = grammar_for_id("plpgsql")?;
    let kinds = KINDS.get_or_init(|| kinds_of(&grammar, Language::Sql.rules()));
    Some((grammar, kinds))
}

impl Sql<'_, '_> {
    pub(super) fn variable(&mut self, node: Node, row: Option<Row>) -> Var {
        let decl = self.local("column", node);
        let name = self.known(self.b.facts.decls[decl].name);
        Var { name, decl: Some(decl), row, space: "column", is_bare: true, is_record: false }
    }

    /// The text that a statement gives as code, and whether it is SQL. Nothing for other languages.
    pub(super) fn text_of(&self, node: Node) -> Option<(Range<usize>, bool)> {
        let options = all(node, &["createfunc_opt_item", "dostmt_opt_item"]);
        let language = options.iter().find(|option| has(**option, "kw_language")).and_then(|option| tree_last(*option));
        let language = language.map_or("plpgsql".into(), |name| self.text(name).trim_matches('\'').to_lowercase());
        let text = options.iter().flat_map(|option| all(*option, &["dollar_quoted_string", "string_literal"]));
        let text = text.filter(|text| Some(*text) != tree_last(*text)).next()?;
        let (range, written) = (text.byte_range(), &self.b.source[text.byte_range()]);
        let mark = if written.starts_with('$') { written[1..].find('$')? + 2 } else { 1 };
        // Two quotes stand for one, so the places in such a text are not those in the file.
        let is_plain = mark > 1 || !written[1..written.len() - 1].contains(['\'', '\\']);
        let is_known = matches!(&language[..], "sql" | "plpgsql") && is_plain && written.len() >= 2 * mark;
        is_known.then(|| (range.start + mark..range.end - mark, language == "sql"))
    }

    /// The bodies run after the file, so they find what it leaves. What one of them makes is for itself.
    pub(super) fn run_bodies(&mut self) {
        let was = std::mem::replace(&mut self.is_undoing, true);
        self.is_idle = true;
        for body in std::mem::take(&mut self.bodies) {
            let Body { range, is_sql, scope, mut vars, search_path, key } = body;
            let (before, path) = (self.b.stand_in(scope), std::mem::replace(&mut self.search_path, search_path));
            let mut given = Given::new();
            if let Some(key) = key {
                let calls = self.triggers.get(&key).cloned().unwrap_or_default();
                let rows: Vec<_> = calls.iter().map(|(row, _)| row.clone()).collect();
                for (row, names) in calls {
                    let rows = Rc::new(Rows::of(row));
                    given.extend(names.into_iter().map(|(name, decl)| (name, decl, rows.clone())));
                }
                let row = if rows.is_empty() { Row::unknown() } else { Row::of_each(rows) };
                for name in ["column.new", "column.old"] {
                    let row = Some(row.clone());
                    vars.push(Var {
                        name: Name::new(name),
                        decl: None,
                        row,
                        space: "alias",
                        is_bare: false,
                        is_record: false,
                    });
                }
            }
            self.read_body(range, is_sql, &mut vars, &given);
            self.search_path = path;
            self.b.stand_in(before);
        }
        (self.is_idle, self.is_undoing) = (false, was);
    }

    /// `DO` runs at once.
    pub(super) fn run_block(&mut self, node: Node) {
        let Some((range, is_sql)) = self.text_of(node) else { return self.unread(node) };
        self.b.enter(ScopeKind::Block, self.b.byte_span(&node.byte_range()));
        self.read_body(range, is_sql, &mut Vec::new(), &Given::new());
        self.b.leave();
    }

    /// `BEGIN ATOMIC` and `RETURN`, which are no text.
    pub(super) fn walk_body(&mut self, node: Node, vars: &[Var]) {
        let env = Env::of_body(vars, Given::new());
        for statement in all(node, &["routine_body_stmt"]) {
            self.top(statement, &env);
        }
        self.walk_all(parts(node).filter(|part| part.kind() != "routine_body_stmt_list"), &env);
    }

    fn read_body(&mut self, range: Range<usize>, is_sql: bool, vars: &mut Vec<Var>, given: &Given) {
        if is_sql {
            self.piece(range, "", false, vars, given);
            return;
        }
        let Some((grammar, kinds)) = plpgsql() else { return };
        let tree = parse_parts(self.b.source, "", std::slice::from_ref(&range), "plpgsql", &grammar);
        let tree = tree.and_then(|tree| {
            let tokens = Tokens::of_tree(tree.root_node(), self.b.source, kinds, Language::Sql.rules()).ok()?;
            self.b.inner.push(tokens);
            Some(tree)
        });
        match tree {
            Some(tree) => {
                let options = all(tree.root_node(), &["comp_option"]);
                self.is_variable_first = options.iter().any(|option| has(*option, "kw_use_variable"));
                self.step(tree.root_node(), vars, given);
                self.is_variable_first = false;
            }
            None => self.b.inner.push(Tokens::of_part(self.b.source, range)),
        }
    }

    /// Reads SQL in a body, and gives the variables of `INTO` the columns of its result.
    fn piece(&mut self, range: Range<usize>, head: &str, can_give: bool, vars: &mut Vec<Var>, given: &Given) -> Rows {
        let source = self.b.source;
        let Some((id, grammar)) = Language::Sql.grammar() else { return Rows::unread() };
        let parse = |ranges: &[Range<usize>]| parse_parts(source, head, ranges, id, &grammar);
        let Some(whole) = parse(std::slice::from_ref(&range)) else { return Rows::unread() };
        let (targets, hole) = if can_give { into(whole.root_node(), source) } else { Default::default() };
        // To SQL itself `INTO` makes a table.
        let rest = hole.and_then(|hole| parse(&[range.start..hole.start, hole.end..range.end]));
        let root = rest.as_ref().unwrap_or(&whole).root_node();
        let tokens = Tokens::of_tree(root, source, known_kinds(Language::Sql, &grammar), Language::Sql.rules());
        let Ok(tokens) = tokens else {
            self.b.inner.push(Tokens::of_part(source, range));
            return Rows::unread();
        };
        self.b.inner.push(tokens);
        let env = Env::of_body(vars, given.clone());
        let mut rows = Rows::unread();
        for statement in parts(root) {
            rows = self.top(statement, &env);
        }
        for target in &targets {
            self.path(target, false, &env);
        }
        if let [target] = &targets[..] {
            self.give(target, &rows, vars);
        }
        rows
    }

    /// A record has the columns of what it was given last.
    fn give(&mut self, target: &[Node], rows: &Rows, vars: &mut [Var]) {
        let [name] = target else { return };
        let name = Name::new(&format!("column.{}", self.text(*name)));
        if let Some(var) = vars.iter_mut().rev().find(|var| var.name == name).filter(|var| var.is_record) {
            var.row = Some(Row::of_rows(rows.clone()));
        }
    }

    /// Reads a part of PL/pgSQL.
    fn step(&mut self, node: Node, vars: &mut Vec<Var>, given: &Given) {
        let (known, was_guarded) = (vars.len(), self.is_guarded);
        match node.kind() {
            "pl_block" => {
                self.b.enter(ScopeKind::Block, self.b.byte_span(&node.byte_range()));
                self.is_guarded |= !all(node, &["exception_sect"]).is_empty();
                self.steps(node, vars, given);
                self.b.leave();
                vars.truncate(known);
            }
            "decl_statement" => self.declared_variable(node, vars, given),
            "stmt_for" => {
                self.b.enter(ScopeKind::Block, self.b.byte_span(&node.byte_range()));
                self.is_guarded = true;
                self.for_each(node, vars, given);
                self.b.leave();
                vars.truncate(known);
            }
            "stmt_if" | "stmt_case" | "stmt_loop" | "stmt_while" | "stmt_foreach_a" => {
                self.is_guarded = true;
                // A loop over an array fills variables that are there already.
                for name in
                    child(node, &["for_variable"]).map(|names| all(names, &["any_identifier"])).unwrap_or_default()
                {
                    self.path(&[name], false, &Env::of_body(vars, Given::new()));
                }
                drop(self.steps(node, vars, given));
            }
            "ERROR" => self.unread(node),
            "stmt_dynexecute" => {
                self.unread(node);
                drop(self.steps(node, vars, given));
            }
            _ => drop(self.steps(node, vars, given)),
        }
        self.is_guarded = was_guarded;
    }

    fn steps(&mut self, node: Node, vars: &mut Vec<Var>, given: &Given) -> Rows {
        let (mut before, mut rows) = ("", Rows::unread());
        for part in parts(node) {
            match part.kind() {
                "sql_expression" => {
                    let is_query =
                        matches!(node.kind(), "stmt_execsql" | "for_query") || matches!(before, "kw_for" | "kw_query");
                    // The name of a cursor stands there too.
                    let is_name = self.b.source[part.byte_range()]
                        .trim()
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
                    let is_query = is_query && !is_name;
                    let found =
                        self.piece(part.byte_range(), if is_query { "" } else { "select " }, is_query, vars, given);
                    if is_name && node.kind() == "for_query" {
                        rows = self.rows_of(part, vars);
                    } else if before.is_empty() || is_query {
                        rows = found;
                    }
                }
                "any_identifier" => {
                    self.path(&[part], false, &Env::of_body(vars, Given::new()));
                }
                // Whoever declares a variable reads these.
                "decl_datatype" | "decl_varname" | "decl_cursor_args" | "for_variable" => {}
                _ => self.step(part, vars, given),
            }
            before = part.kind();
        }
        rows
    }

    /// What a cursor gives.
    fn rows_of(&self, name: Node, vars: &[Var]) -> Rows {
        let name = Name::new(&format!("column.{}", self.b.source[name.byte_range()].trim().to_lowercase()));
        let row = vars.iter().rev().find(|var| var.name == name).and_then(|var| var.row.clone());
        row.map_or(Rows::unread(), Rows::of)
    }

    fn declared_variable(&mut self, node: Node, vars: &mut Vec<Var>, given: &Given) {
        let Some(name) = child(node, &["decl_varname"]).and_then(first) else { return };
        let known = vars.len();
        for argument in all(node, &["decl_cursor_arg"]) {
            if let Some(name) = child(argument, &["decl_varname"]).and_then(first) {
                let var = self.variable(name, None);
                vars.push(var);
            }
        }
        let rows = self.steps(node, vars, given);
        vars.truncate(known);
        let (mut row, mut is_record) = (has(node, "kw_cursor").then(|| Row::of_rows(rows)), false);
        if let Some(ty) = child(node, &["decl_datatype"]) {
            let path = all(ty, &["dotted_name"]).first().map(|name| words(*name)).unwrap_or_default();
            let is_like = |word: &str| !all(ty, &[word]).is_empty();
            match &path[..] {
                [only] if self.text(*only) == "record" => (row, is_record) = (Some(Row::unknown()), true),
                [_] if is_like("kw_type") => {
                    self.path(&path, false, &Env::of_body(vars, Given::new()));
                }
                [table @ .., column] if is_like("kw_type") => {
                    let table = self.object("table", table, Usage::Read);
                    self.part("column", *column, &self.row(table));
                }
                _ if is_like("kw_rowtype") => row = self.object("table", &path, Usage::Read).map(Row::of_table),
                _ => row = self.type_path(&path),
            }
        }
        let var = self.variable(name, row);
        vars.push(Var { is_record, ..var });
    }

    fn for_each(&mut self, node: Node, vars: &mut Vec<Var>, given: &Given) {
        let names = child(node, &["for_variable"]).map(|names| all(names, &["any_identifier"])).unwrap_or_default();
        let source = child(node, &["for_query", "for_integer_range", "for_dynamic"]);
        let rows = source.map_or(Rows::unread(), |source| self.steps(source, vars, given));
        if source.is_some_and(|source| source.kind() == "for_integer_range") {
            for name in names {
                let var = self.variable(name, None);
                vars.push(var);
            }
        } else {
            for name in &names {
                self.path(&[*name], false, &Env::of_body(vars, Given::new()));
            }
            self.give(&names, &rows, vars);
        }
        for body in parts(node).filter(|part| part.kind() == "loop_body") {
            self.step(body, vars, given);
        }
    }
}

fn tree_last(node: Node) -> Option<Node> {
    parts(node).last()
}

/// The names behind `INTO`, and the range that SQL has to do without.
fn into<'t>(root: Node<'t>, source: &str) -> (Vec<Vec<Node<'t>>>, Option<Range<usize>>) {
    let leaves = leaves(root);
    let text = |at: usize| leaves.get(at).map_or("", |leaf| &source[leaf.byte_range()]);
    // Where SQL has no `INTO`, its parser takes the word for a name.
    let is_one = |at: &usize| {
        text(*at).eq_ignore_ascii_case("into") && *at > 0 && !matches!(leaves[*at - 1].kind(), "kw_insert" | "kw_merge")
    };
    let Some(start) = (0..leaves.len()).find(is_one) else { return Default::default() };
    let is_name = |at: usize| text(at).starts_with(|first: char| first.is_alphabetic() || matches!(first, '_' | '"'));
    let mut at = start + 1 + usize::from(text(start + 1).eq_ignore_ascii_case("strict"));
    let mut targets = Vec::new();
    while is_name(at) {
        let mut target = vec![leaves[at]];
        while text(at + 1) == "." && is_name(at + 2) {
            at += 2;
            target.push(leaves[at]);
        }
        targets.push(target);
        if text(at + 1) != "," {
            break;
        }
        at += 2;
    }
    let end = leaves.get(at).filter(|_| !targets.is_empty()).map(|last| last.end_byte());
    (targets, end.map(|end| leaves[start].start_byte()..end))
}
