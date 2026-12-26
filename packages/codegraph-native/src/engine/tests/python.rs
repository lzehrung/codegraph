//! Rules for as much of Python as binds names: its statements, functions, classes and imports. The rules of ECMAScript
//! for modules and classes stand in for those of the language.

use tree_sitter::Node;

use super::fit::lower_with;
use crate::engine::facts::testing::{parts, Builder, Exit, ROOT_PATH};
use crate::engine::facts::{
    Decl, DeclId, DeclKind, Exclusion, Export, ExportTarget, FileFacts, Flags, Import, ImportKind, Lexical, Literal,
    NameId, Place, ScopeId, ScopeKind, Signature, Term, TermId, TypePath, Typing, Usage,
};
use crate::engine::name::Name;

/// The facts of a module that shows all of its names.
pub(super) fn lower(source: &str) -> FileFacts {
    lower_with("python", source, |root, b| {
        b.follow_order();
        b.facts.is_module = true;
        read(root, b);
        let top = |scope| scope == Builder::module_scope();
        let imports =
            b.facts.imports.iter().filter(|(_, import)| top(import.scope)).filter_map(|(_, import)| import.local);
        let decls = b.facts.decls.iter().filter(|(_, decl)| top(decl.scope)).map(|(_, decl)| decl.name);
        let mut names: Vec<NameId> = imports.chain(decls).collect();
        names.sort_unstable_by_key(|name| name.index());
        names.dedup();
        for name in names {
            b.facts.exports.push(Export { name: Some(name), target: ExportTarget::Local(name), type_only: false });
        }
    })
}

fn field<'t>(node: Node<'t>, name: &str) -> Node<'t> {
    node.child_by_field_name(name).unwrap()
}

fn read_all(nodes: Vec<Node>, b: &mut Builder) {
    nodes.into_iter().for_each(|node| read(node, b));
}

fn clauses<'t>(node: Node<'t>, kind: &str) -> Vec<Node<'t>> {
    parts(node).into_iter().filter(|part| part.kind() == kind).collect()
}

fn read(node: Node, b: &mut Builder) {
    b.arrive(node);
    match node.kind() {
        "import_statement" | "import_from_statement" => import(node, b),
        "class_definition" => {
            let (decl, held) = b.hold(|b| declare(field(node, "name"), DeclKind::Class, b));
            let scope = b.enter(ScopeKind::Type, b.span(field(node, "body")));
            b.facts.scopes[scope].decl = Some(decl);
            b.enter_container(b.facts.decls[decl].path);
            read(field(node, "body"), b);
            b.leave_container();
            b.leave();
            b.release(held);
        }
        "function_definition" => function(node, b),
        "lambda" => {
            b.enter(ScopeKind::Function, b.span(node));
            read(field(node, "body"), b);
            b.leave();
        }
        "global_statement" => {
            for name in parts(node) {
                b.flow.globals.insert((b.scope(), Name::new(b.text(name))));
                b.add_use(name, Place::Bare, Usage::Read);
            }
        }
        "delete_statement" => {
            for name in parts(node) {
                b.add_use(name, Place::Bare, Usage::Read);
                b.flow.delete(place_of(name, b).0, Name::new(b.text(name)));
            }
        }
        "assignment" => {
            let (decl, held) = b.hold(|b| write(field(node, "left"), b));
            let typing = value(field(node, "right"), b);
            b.release(held);
            // A variable with several values has none that this knows.
            let is_first = decl.is_some_and(|decl| b.facts.decls[decl].span == b.span(field(node, "left")));
            let decl = decl.map(|decl| &mut b.facts.decls[decl]);
            decl.into_iter()
                .for_each(|decl| decl.typing = if is_first { Typing::Value(typing) } else { Typing::Unknown });
        }
        "if_statement" => {
            read(field(node, "condition"), b);
            let mut branch = b.flow.branch();
            read(field(node, "consequence"), b);
            b.flow.end_way(&mut branch);
            for part in parts(node).into_iter().filter(|part| part.kind().ends_with("_clause")) {
                read_all(parts(part), b);
                b.flow.end_way(&mut branch);
            }
            b.flow.join(branch, !clauses(node, "else_clause").is_empty());
        }
        "match_statement" => {
            read(field(node, "subject"), b);
            let mut branch = b.flow.branch();
            let cases = parts(field(node, "body"));
            for case in &cases {
                read(field(*case, "consequence"), b);
                b.flow.end_way(&mut branch);
            }
            b.flow.join(branch, cases.iter().any(|case| b.text(parts(*case)[0]) == "_"));
        }
        "while_statement" => {
            let test = field(node, "condition");
            let body = |b: &mut Builder| read_all(vec![test, field(node, "body")], b);
            b.repeat(b.text(test) == "True", body, |b| otherwise(node, b));
        }
        "for_statement" => {
            let held = b.hold(|b| write(field(node, "left"), b)).1;
            read(field(node, "right"), b);
            let body = |b: &mut Builder| {
                b.release(held);
                read(field(node, "body"), b);
            };
            b.repeat(false, body, |b| otherwise(node, b));
        }
        // It gives each value in a scope of its own, in front of the loop that makes them.
        "list_comprehension" => {
            b.enter(ScopeKind::Block, b.span(node));
            read_all(parts(node), b);
            b.leave();
        }
        "for_in_clause" => {
            write(field(node, "left"), b);
            read(field(node, "right"), b);
        }
        "try_statement" => attempt(node, b),
        "with_statement" => {
            let clause = clauses(node, "with_clause")[0];
            read(clause, b);
            if !b.text(clause).starts_with("suppress(") {
                return read(field(node, "body"), b);
            }
            let mut branch = b.flow.branch();
            read(field(node, "body"), b);
            b.flow.end_way(&mut branch);
            b.flow.stop_anywhere(&branch, false);
            b.flow.end_way(&mut branch);
            b.flow.join(branch, true);
        }
        "as_pattern" => {
            read(parts(node)[0], b);
            write(parts(parts(node)[1])[0], b);
        }
        "break_statement" => b.flow.leave(Exit::Loop),
        "continue_statement" => b.flow.leave(Exit::Round),
        "return_statement" | "raise_statement" => {
            read_all(parts(node), b);
            b.flow.leave(Exit::Function);
        }
        "call" | "attribute" | "identifier" | "string" | "integer" => drop(value(node, b)),
        _ => read_all(parts(node), b),
    }
}

fn otherwise(node: Node, b: &mut Builder) {
    clauses(node, "else_clause").into_iter().for_each(|part| read_all(parts(part), b));
}

fn attempt(node: Node, b: &mut Builder) {
    let whole = b.flow.branch();
    let mut branch = b.flow.branch();
    read(field(node, "body"), b);
    let way = b.flow.take_back(&branch);
    b.flow.stop_anywhere(&branch, false);
    let mut handlers = b.flow.branch();
    for part in clauses(node, "except_clause") {
        read_all(parts(part), b);
        // The name of the mistake is gone behind its handler.
        if let Some(alias) = clauses(part, "as_pattern").first() {
            let name = parts(*alias)[1];
            b.flow.delete(place_of(name, b).0, Name::new(b.text(name)));
        }
        b.flow.end_way(&mut handlers);
    }
    b.flow.join(handlers, true);
    let caught = b.flow.take_back(&branch);
    // The text puts it behind the handlers, but it goes on where the body has ended.
    b.flow.resume(way);
    otherwise(node, b);
    b.flow.end_way(&mut branch);
    // The first way is the one that a reader is shown.
    b.flow.resume(caught);
    b.flow.end_way(&mut branch);
    b.flow.join(branch, true);
    for part in clauses(node, "finally_clause") {
        let never_gets_here = b.flow.stop_anywhere(&whole, true);
        read_all(parts(part), b);
        if never_gets_here {
            b.flow.leave(Exit::Function);
        }
    }
}

/// The scope that a plain name belongs to, and what a declaration there says.
fn place_of(name: Node, b: &Builder) -> (ScopeId, TypePath, Flags) {
    if b.flow.globals.contains(&(b.scope(), Name::new(b.text(name)))) {
        return (Builder::module_scope(), ROOT_PATH, Flags::EXPORTED);
    }
    match b.facts.scopes[b.scope()].kind {
        ScopeKind::Type => (b.scope(), b.container(), Flags::MEMBER),
        _ => (b.scope(), b.container(), Flags::EXPORTED),
    }
}

fn declare(name: Node, kind: DeclKind, b: &mut Builder) -> DeclId {
    let (scope, container, flags) = place_of(name, b);
    let decl = b.declare_in(name, kind, flags, scope, container);
    if flags.has(Flags::MEMBER) {
        // The names of a class are bare names in its own body.
        b.bind(decl);
    }
    decl
}

/// A plain write. The first one declares a variable of the scope, and each later one is a use of it.
fn write(target: Node, b: &mut Builder) -> Option<DeclId> {
    if target.kind() != "identifier" {
        read(target, b);
        return None;
    }
    let (scope, name) = (place_of(target, b).0, b.spelled(target).1);
    let is_known = |decl: &Decl| (decl.kind, decl.scope, decl.name) == (DeclKind::Variable, scope, name);
    let known = b.facts.decls.iter().find(|(_, decl)| is_known(decl)).map(|(id, _)| id);
    let Some(decl) = known else { return Some(declare(target, DeclKind::Variable, b)) };
    let id = b.add_use(target, Place::Bare, Usage::Write);
    b.facts.uses[id].lexical = Lexical::Local(decl);
    b.bind_in(scope, decl);
    Some(decl)
}

fn function(node: Node, b: &mut Builder) {
    let class = (b.facts.scopes[b.scope()].kind == ScopeKind::Type).then(|| b.container());
    let decl = declare(field(node, "name"), DeclKind::Function, b);
    b.enter(ScopeKind::Function, b.span(node));
    for (index, name) in parts(field(node, "parameters")).into_iter().enumerate() {
        let parameter = b.declare(name, DeclKind::Variable, Flags::PARAMETER);
        if let Some(class) = class.filter(|_| index == 0) {
            let this = b.term(Term::This { class, instance: true });
            b.facts.decls[parameter].typing = Typing::Value(this);
        }
    }
    b.facts.decls[decl].signature = Some(b.facts.signatures.push(Signature::default()));
    read(field(node, "body"), b);
    b.leave();
}

fn import(node: Node, b: &mut Builder) {
    let module = node.child_by_field_name("module_name");
    if let Some(module) = module {
        b.add_use(parts(module)[0], Place::Excluded(Exclusion::Description), Usage::Read);
    }
    for part in parts(node).into_iter().filter(|part| Some(*part) != module) {
        let alias = part.child_by_field_name("alias");
        let name = parts(if alias.is_some() { field(part, "name") } else { part })[0];
        let taken = b.spelled(name).1;
        let (span, local) = b.spelled(alias.unwrap_or(name));
        let kind = if module.is_some() { ImportKind::Named(taken) } else { ImportKind::Namespace };
        let from = b.text(module.unwrap_or(name));
        // The one module that no project here declares.
        let from = if from == "os" { from.into() } else { format!("./{from}").into() };
        let scope = place_of(alias.unwrap_or(name), b).0;
        let import = Import { local: Some(local), local_span: Some(span), ..Import::new(from, kind, scope) };
        let id = b.import(import);
        match (module, alias) {
            (Some(_), None) => drop(b.add_use(name, Place::Import(id), Usage::Either)),
            (Some(_), Some(alias)) => {
                b.add_use(name, Place::Import(id), Usage::Either);
                b.add_use(alias, Place::ImportAlias(id), Usage::Either);
            }
            (None, alias) => {
                if alias.is_some() {
                    b.add_use(name, Place::Excluded(Exclusion::Description), Usage::Read);
                }
                b.add_use(alias.unwrap_or(name), Place::ImportAlias(id), Usage::Either);
            }
        }
    }
}

fn value(node: Node, b: &mut Builder) -> TermId {
    match node.kind() {
        "attribute" => {
            let of = value(field(node, "object"), b);
            b.name_term(field(node, "attribute"), Place::Member(of), Usage::Read)
        }
        "call" => {
            let callee = value(field(node, "function"), b);
            let args: Vec<_> = parts(field(node, "arguments")).into_iter().map(|part| value(part, b)).collect();
            let args = b.list(&args);
            b.term(Term::Call { callee, args })
        }
        "keyword_argument" => {
            b.add_use(field(node, "name"), Place::Argument(Builder::unknown()), Usage::Read);
            value(field(node, "value"), b)
        }
        "identifier" => b.name_term(node, Place::Bare, Usage::Read),
        "string" | "integer" => b.term(Term::Literal(Literal::Other)),
        _ => {
            read(node, b);
            Builder::unknown()
        }
    }
}
