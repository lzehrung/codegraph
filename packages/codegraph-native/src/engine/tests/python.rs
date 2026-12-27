//! Rules for as much of Python as binds names: its statements, functions, classes and imports. The rules of ECMAScript
//! for modules and classes stand in for those of the language.

use tree_sitter::Node;

use super::fit::lower_with;
use crate::engine::facts::testing::{parts, Builder, Exit, Held, ROOT_PATH};
use crate::engine::facts::{
    BaseKind, Decl, DeclId, DeclKind, Exclusion, Export, ExportTarget, FileFacts, Flags, Import, ImportKind, Language,
    Lexical, List, Literal, Marks, NameId, Place, ScopeId, ScopeKind, Signature, Tag, Term, TermId, TypePath, Typing,
    Usage,
};
use crate::engine::name::Name;
use crate::engine::resolve::{Resolution, Resolver, Ty};
use crate::engine::rules::{At, Reach, Rules};
use crate::engine::tables::FileId;

/// What Python answers about calls. The other answers are those of TypeScript.
pub(super) fn table() -> Rules {
    let own = Language::TypeScript.rules();
    let others = own.reach.iter().copied().filter(|(at, _)| *at != At::Label);
    let reach: Vec<_> = others.chain([(At::Label, &[Reach::Parameter, Reach::Member][..])]).collect();
    Rules { reach: reach.leak(), constructor: Some("__init__"), member, ..*own }
}

/// A class has the members of its values.
fn member<'g>(resolver: &Resolver<'g>, of: &Ty<'g>, name: Name, usage: Usage, _: FileId) -> Resolution {
    let of = if let Ty::TypeName(ty) = of { ty } else { of };
    resolver.ecma_member(of, name, usage)
}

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
            b.facts.exports.push(Export {
                name: Some(name),
                target: ExportTarget::Local(name),
                type_only: false,
                is_kept: false,
            });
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
            let (decl, held) = held(b, |b| declare(field(node, "name"), DeclKind::Class, b));
            for base in node.child_by_field_name("superclasses").map(parts).unwrap_or_default() {
                let term = value(base, b);
                b.base(b.facts.decls[decl].path, BaseKind::Extends, term, Some(b.span(base)));
            }
            let scope = b.enter(ScopeKind::Type, b.span(field(node, "body")));
            b.facts.scopes[scope].decl = Some(decl);
            b.enter_container(b.facts.decls[decl].path);
            let first = b.facts.decls.len();
            read(field(node, "body"), b);
            // Its fields are what the constructor takes.
            if node.parent().is_some_and(|around| b.text(around).starts_with("@dataclass")) {
                let fields = b.facts.decls.iter().skip(first).filter(|(_, decl)| decl.flags.has(Flags::MEMBER));
                let tag = |(id, decl): (_, &Decl)| Tag {
                    label: Some(decl.name),
                    parameter: Some(id),
                    marks: Marks::OPTIONAL,
                };
                let params: Vec<_> = fields.map(|field| (Builder::unknown(), tag(field))).collect();
                let params = b.tagged(&params);
                b.facts.decls[decl].signature =
                    Some(b.facts.signatures.push(Signature { params, ..Signature::default() }));
            }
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
            let (decl, held) = held(b, |b| write(field(node, "left"), b));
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
            repeat(b, b.text(test) == "True", body, |b| otherwise(node, b));
        }
        "for_statement" => {
            let held = held(b, |b| write(field(node, "left"), b)).1;
            read(field(node, "right"), b);
            let body = |b: &mut Builder| {
                b.release(held);
                read(field(node, "body"), b);
            };
            repeat(b, false, body, |b| otherwise(node, b));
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

/// Keeps back what the rules bind.
fn held<T>(b: &mut Builder, rules: impl FnOnce(&mut Builder) -> T) -> (T, Held) {
    let outer = b.hold();
    let result = rules(b);
    (result, b.held(outer))
}

fn repeat(b: &mut Builder, is_endless: bool, body: impl FnOnce(&mut Builder), after: impl FnOnce(&mut Builder)) {
    b.start_loop();
    body(b);
    let branch = b.end_loop(is_endless);
    after(b);
    b.leave_loop(branch);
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
    let is_static = node.parent().is_some_and(|around| b.text(around).starts_with("@staticmethod"));
    let is_method = !is_static && b.facts.scopes[b.scope()].kind == ScopeKind::Type;
    let class = is_method.then(|| b.container());
    let decl = declare(field(node, "name"), DeclKind::Function, b);
    b.enter(ScopeKind::Function, b.span(node));
    let params = parameters(field(node, "parameters"), class, b);
    b.facts.decls[decl].signature = Some(b.facts.signatures.push(Signature { params, ..Signature::default() }));
    read(field(node, "body"), b);
    b.leave();
}

/// The parameters of a function, or of a method of `class`, with what a call has to know about each.
fn parameters(node: Node, class: Option<TypePath>, b: &mut Builder) -> List {
    let (mut params, mut only_named) = (Vec::new(), Marks::default());
    for each in parts(node) {
        let (name, mut marks) = match each.kind() {
            "positional_separator" => {
                params.iter_mut().for_each(|(_, tag): &mut (_, Tag)| *tag = Tag { marks: tag.marks, ..Tag::default() });
                continue;
            }
            "keyword_separator" => {
                only_named = Marks::ONLY_NAMED;
                continue;
            }
            "list_splat_pattern" => (parts(each)[0], Marks::MANY),
            "dictionary_splat_pattern" => (parts(each)[0], Marks::ANY_NAME),
            "default_parameter" => (field(each, "name"), Marks::OPTIONAL | only_named),
            _ => (each, only_named),
        };
        let parameter = b.declare(name, DeclKind::Variable, Flags::PARAMETER);
        if let Some(class) = class.filter(|_| params.is_empty()) {
            let this = b.term(Term::This { class, instance: true });
            b.facts.decls[parameter].typing = Typing::Value(this);
            marks = marks | Marks::RECEIVER;
        }
        let is_one = !marks.has(Marks::MANY) && !marks.has(Marks::ANY_NAME);
        if !is_one {
            only_named = Marks::ONLY_NAMED;
        }
        let (label, parameter) = (b.facts.decls[parameter].name, parameter);
        let tag = Tag { label: is_one.then_some(label), parameter: is_one.then_some(parameter), marks };
        params.push((Builder::unknown(), tag));
        each.child_by_field_name("value").map(|value| read(value, b));
    }
    b.tagged(&params)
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
            // The labels need the call before it is read to its end.
            let call = b.term(Term::Unknown);
            let args =
                parts(field(node, "arguments")).into_iter().map(|part| argument(part, call, b)).collect::<Vec<_>>();
            let args = b.tagged(&args);
            b.facts.terms[call] = Term::Call { callee, args };
            call
        }
        "identifier" => b.name_term(node, Place::Bare, Usage::Read),
        "string" | "integer" => b.term(Term::Literal(Literal::Other)),
        _ => {
            read(node, b);
            Builder::unknown()
        }
    }
}

fn argument(node: Node, call: TermId, b: &mut Builder) -> (TermId, Tag) {
    match node.kind() {
        "keyword_argument" => {
            let id = b.add_use(field(node, "name"), Place::Argument(call), Usage::Read);
            let label = Some(b.facts.uses[id].name);
            (value(field(node, "value"), b), Tag { label, ..Tag::default() })
        }
        "list_splat" | "dictionary_splat" => (value(node, b), Tag { marks: Marks::MANY, ..Tag::default() }),
        _ => (value(node, b), Tag::default()),
    }
}
