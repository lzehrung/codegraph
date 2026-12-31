//! Whether the search for names carries C++ and Ruby, which the engine does not read yet. Clang and Ruby say what the names
//! of these programs mean. The rules are in `trial_rules.rs`.

use tree_sitter::Node;

use super::fit::{child, lower_with};
use super::support::{ask, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::facts::testing::{parts, with_rules, with_table, Builder, ROOT_PATH};
use crate::engine::facts::{
    path_of, BaseKind, DeclKind, FileFacts, Flags, Language, Opening, Place, ScopeKind, Term, TermId, TypePath, Typing,
    Usage,
};
use crate::engine::generation::Generation;
use crate::engine::resolve::trial::{cpp_has, cpp_picked, ruby_has, CPP_BEYOND, RUBY_BEYOND};
use crate::engine::rules::{Rules, Sharing};

fn field<'t>(node: Node<'t>, name: &str) -> Node<'t> {
    node.child_by_field_name(name).unwrap()
}

/// Reads the body of something whose names stand open in it.
fn inside(
    b: &mut Builder,
    node: Node,
    (kind, whole, path): (ScopeKind, Term, TypePath),
    read: impl FnOnce(&mut Builder),
) {
    let scope = b.enter(kind, b.span(node));
    b.enter_container(path);
    let whole = b.term(whole);
    b.facts.scopes[scope].opening = Some(Opening::MembersOf(whole));
    read(b);
    b.leave_container();
    b.leave();
}

fn cpp(node: Node, b: &mut Builder) {
    match node.kind() {
        "namespace_definition" => {
            let decl = b.declare(field(node, "name"), DeclKind::Namespace, Flags::default());
            let path = b.facts.decls[decl].path;
            inside(b, node, (ScopeKind::Namespace, Term::Space(path), path), |b| cpp(field(node, "body"), b));
        }
        "struct_specifier" | "class_specifier" => {
            let decl = b.declare(field(node, "name"), DeclKind::Class, Flags::default());
            let path = b.facts.decls[decl].path;
            let bases = child(node, "base_class_clause").map(parts).unwrap_or_default();
            for base in bases.into_iter().filter(|base| base.kind() != "access_specifier") {
                let term = cpp_value(base, b, Usage::Type);
                b.base(path, BaseKind::Extends, term, None);
            }
            let whole = Term::This { class: path, instance: false };
            inside(b, node, (ScopeKind::Type, whole, path), |b| cpp(field(node, "body"), b));
        }
        "template_declaration" => {
            b.enter(ScopeKind::Head, b.span(node));
            for each in parts(field(node, "parameters")) {
                b.declare(each.named_child(0).unwrap(), DeclKind::Type, Flags::TYPE_PARAMETER);
            }
            cpp(parts(node).pop().unwrap(), b);
            b.leave();
        }
        "using_declaration" => {
            let space = cpp_value(node.named_child(0).unwrap(), b, Usage::Qualifier);
            b.base(b.container(), BaseKind::Embeds, space, None);
        }
        "declaration" | "field_declaration" => {
            let flags = if node.kind() == "declaration" { Flags::default() } else { Flags::MEMBER };
            let name = field(node, "declarator");
            if name.kind() != "function_declarator" {
                b.declare(name, DeclKind::Variable, flags);
                return;
            }
            b.declare(field(name, "declarator"), DeclKind::Function, flags);
            for each in parts(field(name, "parameters")) {
                cpp_type(field(each, "type"), b);
            }
        }
        "function_definition" => cpp_function(node, b),
        "call_expression" | "identifier" | "field_expression" => {
            cpp_value(node, b, Usage::Read);
        }
        _ => parts(node).into_iter().for_each(|part| cpp(part, b)),
    }
}

/// `int kit::Box::fill(int by) {}` stands in `kit` and in `Box`, wherever it is written.
fn cpp_function(node: Node, b: &mut Builder) {
    let head = field(node, "declarator");
    let (mut name, mut around) = (field(head, "declarator"), Vec::new());
    while name.kind() == "qualified_identifier" {
        let place = around.last().map_or(Place::Bare, |of| Place::Member(*of));
        let term = b.name_term(field(name, "scope"), place, Usage::Qualifier);
        around.push(term);
        // Nobody knows yet whether it is a namespace or a class, so the scope has whatever is there.
        let scope = b.enter(ScopeKind::Function, b.span(node));
        b.facts.scopes[scope].opening = Some(Opening::MembersOf(term));
        name = field(name, "name");
    }
    match around.last() {
        Some(of) => {
            b.name_term(name, Place::Member(*of), Usage::Read);
        }
        None => {
            let is_member = node.parent().unwrap().kind() == "field_declaration_list";
            let flags = if is_member { Flags::MEMBER } else { Flags::default() };
            b.declare(name, DeclKind::Function, flags);
        }
    }
    let scope = b.enter(ScopeKind::Function, b.span(node));
    b.facts.scopes[scope].opening = None;
    for each in parts(field(head, "parameters")) {
        let ty = cpp_type(field(each, "type"), b);
        let decl = b.declare(field(each, "declarator"), DeclKind::Variable, Flags::PARAMETER);
        b.facts.decls[decl].typing = Typing::Written(ty);
    }
    cpp(field(node, "body"), b);
    (0..=around.len()).for_each(|_| b.leave());
}

fn cpp_type(node: Node, b: &mut Builder) -> TermId {
    if node.kind() == "primitive_type" {
        return Builder::unknown();
    }
    cpp_value(node, b, Usage::Type)
}

fn cpp_value(node: Node, b: &mut Builder, usage: Usage) -> TermId {
    match node.kind() {
        "call_expression" => {
            let callee = cpp_value(field(node, "function"), b, Usage::Call(None));
            let args: Vec<_> =
                parts(field(node, "arguments")).into_iter().map(|arg| cpp_value(arg, b, Usage::Read)).collect();
            let args = b.list(&args);
            b.term(Term::Call { callee, args })
        }
        "qualified_identifier" => {
            // `::size` asks the top of the program.
            let of = match node.child_by_field_name("scope") {
                Some(scope) => b.name_term(scope, Place::Bare, Usage::Qualifier),
                None => b.term(Term::Space(ROOT_PATH)),
            };
            b.name_term(field(node, "name"), Place::Member(of), usage)
        }
        "field_expression" => {
            let of = cpp_value(field(node, "argument"), b, Usage::Read);
            b.name_term(field(node, "field"), Place::Member(of), usage)
        }
        "this" => {
            let around = b.facts.scopes_from(b.scope()).find_map(|(_, scope)| match scope.opening {
                Some(Opening::MembersOf(term)) => Some(term),
                _ => None,
            });
            b.term(Term::Cast(around.unwrap()))
        }
        "identifier" | "type_identifier" | "namespace_identifier" => b.name_term(node, Place::Bare, usage),
        _ => Builder::unknown(),
    }
}

fn ruby(node: Node, b: &mut Builder) {
    ruby_value(node, b);
}

fn ruby_value(node: Node, b: &mut Builder) -> TermId {
    let is_inside = b.container() != ROOT_PATH;
    let member = if is_inside { Flags::MEMBER } else { Flags::default() };
    match node.kind() {
        "module" | "class" => {
            let (mut name, mut container) = (field(node, "name"), b.container());
            if name.kind() == "scope_resolution" {
                // `class Kit::Lid` belongs to `Kit` and sees nothing of it.
                let of = b.name_term(field(name, "scope"), Place::Bare, Usage::Type);
                let Term::Name(of) = b.facts.terms[of] else { unreachable!() };
                container = path_of(container, b.facts.name(b.facts.uses[of].name));
                name = field(name, "name");
            }
            let decl = b.declare_in(name, DeclKind::Class, Flags::default(), b.scope(), container);
            let path = b.facts.decls[decl].path;
            if let Some(base) = child(node, "superclass") {
                let term = ruby_value(base.named_child(0).unwrap(), b);
                b.base(path, BaseKind::Extends, term, None);
            }
            let whole = Term::This { class: path, instance: false };
            inside(b, node, (ScopeKind::Type, whole, path), |b| {
                child(node, "body_statement").into_iter().for_each(|body| ruby(body, b));
            });
        }
        "method" => {
            b.declare(field(node, "name"), DeclKind::Function, member);
            let scope = b.enter(ScopeKind::Function, b.span(node));
            b.facts.scopes[scope].opening = None;
            for each in node.child_by_field_name("parameters").map(parts).unwrap_or_default() {
                b.declare(each, DeclKind::Variable, Flags::PARAMETER);
            }
            node.child_by_field_name("body").into_iter().for_each(|body| ruby(body, b));
            b.leave();
        }
        "assignment" => {
            b.declare(field(node, "left"), DeclKind::Type, member);
        }
        "call" => {
            let of = node.child_by_field_name("receiver").map(|of| ruby_value(of, b));
            let callee = b.name_term(field(node, "method"), of.map_or(Place::Bare, Place::Member), Usage::Call(None));
            let args = node.child_by_field_name("arguments").map(parts).unwrap_or_default();
            let args: Vec<_> = args.into_iter().map(|arg| ruby_value(arg, b)).collect();
            if of.is_none() && b.text(field(node, "method")) == "include" {
                b.base(b.container(), BaseKind::Embeds, args[0], None);
            }
            let args = b.list(&args);
            return b.term(Term::Call { callee, args });
        }
        "identifier" => return b.name_term(node, Place::Bare, Usage::Call(None)),
        "constant" => return b.name_term(node, Place::Bare, Usage::Type),
        "self" => return b.term(Term::This { class: b.container(), instance: true }),
        _ => parts(node).into_iter().for_each(|part| ruby(part, b)),
    }
    Builder::unknown()
}

/// Asks for names of the second file, each quoted with a `|` in front of it.
fn check(now: &Generation, [kit, main]: [&str; 2], expected: &[(&str, &str)]) {
    for (quote, declared) in expected {
        let place = |(file, text): (&str, &str), quote: &str| {
            let start = text.find(&quote.replacen('|', "", 1))? + quote.find('|')?;
            let line = text[..start].matches('\n').count() + 1;
            let column = start - text[..start].rfind('\n').map_or(0, |at| at + 1) + 1;
            let name: String =
                text[start..].chars().take_while(|each| each.is_alphanumeric() || *each == '_').collect();
            Some(format!("{file}:{line}:{column} {name}"))
        };
        let shown = |part: &str| {
            let is_quote = part.contains('|');
            let at = || place(("kit.ts", kit), part).or_else(|| place(("main.ts", main), part));
            if is_quote {
                at().unwrap_or_else(|| panic!("nobody declares {part}"))
            } else {
                part.to_string()
            }
        };
        let (several, each) = declared.strip_prefix("one of ").map_or(("", *declared), |each| ("one of ", each));
        let wanted: Vec<_> = each.split(" + ").map(shown).collect();
        assert_eq!(
            ask(now, "main.ts", main, quote).join(" and "),
            format!("{several}{}", wanted.join(" + ")),
            "{quote}"
        );
    }
}

const KIT_CPP: &str = "namespace base { struct Base { int deep; int wide; }; }
namespace far { int other(); int twice(); }
namespace near { int twice(); }
namespace kit { int size(); class Box : public base::Base { public: int fill(int by); int wide; }; }
namespace geo { struct Point { int norm(); }; int draw(Point at); }
int draw(int by);
int size();
";
const MAIN_CPP: &str = "namespace kit { using namespace far; int late(); }
int kit::Box::fill(int by) { size(); late(); other(); return wide + deep + this->deep; }
template <class T> struct Shelf : T { void go() { draw(1); this->draw(2); } };
void run(geo::Point at) { draw(at); kit::late(); at.norm(); kit::other(); ::size(); }
namespace both { using namespace far; using namespace near; int late() { return other() + twice(); } }
";

#[test]
fn a_cpp_name_is_found_without_a_walk_of_its_own() {
    let read = |source: &str| -> FileFacts { lower_with("cpp", source, cpp) };
    let table = Rules {
        sharing: Sharing::Program,
        reach: &[],
        has: |r, ask, of| cpp_has(r, ask, of),
        beyond: CPP_BEYOND,
        picks: Some(cpp_picked),
        ..*Language::TypeScript.rules()
    };
    with_table(table, || {
        with_rules(read, || {
            let now = Fixture::new(&[("kit.ts", KIT_CPP), ("main.ts", MAIN_CPP)]).now();
            let expected = [
                // A body out of line sees the class, what is above it, and each part of the namespace.
                ("{ |size()", "kit { int |size"),
                ("|late(); other", "far; int |late"),
                ("|other(); return", "int |other"),
                ("|wide + deep", "by); int |wide"),
                ("|deep + this", "int |deep"),
                ("this->|deep", "int |deep"),
                ("Box::|fill", "int |fill"),
                // The parameter of the template can have it, but only `this->` asks for that.
                ("|draw(1)", "int |draw(int"),
                ("|draw(2)", "Unresolved(UnknownReceiver)"),
                ("kit::|late", "far; int |late"),
                ("at.|norm", "int |norm"),
                ("kit::|other", "int |other"),
                // The namespace of an argument stands beside the scopes, and nobody chooses here.
                ("|draw(at)", "one of int |draw(int + int |draw(Point"),
                ("|other() + twice", "int |other"),
                ("|twice()", "one of other(); int |twice + near { int |twice"),
            ];
            check(&now, [KIT_CPP, MAIN_CPP], &expected);
            let list = |quote: &str| uses_of(&now, "kit.ts", KIT_CPP, quote, Purpose::Read);
            assert_eq!(list("kit { int |size"), ["main.ts:2:30 size"]);
        })
    });
}

const KIT_RUBY: &str = "module Tools
  LIMIT = 3
  def pour(by); end
end
class Base
  DEEP = 4
  SIZE = 5
  def close; end
end
def helper; end
SIZE = 0
";
const MAIN_RUBY: &str = "WIDE = 7
module Kit
  SIZE = 1
  class Box < Base
    include Tools
    def fill(by)
      [SIZE, LIMIT, DEEP, WIDE]
      pour(by)
      self.pour(1)
      close
      helper
      outer
    end
  end
  def outer; end
end
class Kit::Lid
  def go; SIZE; end
end
class Tall < Base
  def go; [SIZE, helper]; end
end
class Ghost
  def method_missing(name); end
  def go; [helper, gone]; end
end
class Kit::Box
  def more; [close, pour(2)]; end
end
";

#[test]
fn a_ruby_name_is_found_without_a_walk_of_its_own() {
    let read = |source: &str| -> FileFacts { lower_with("ruby", source, ruby) };
    let table = Rules {
        sharing: Sharing::Program,
        reach: &[],
        has: |r, ask, of| ruby_has(r, ask, of),
        beyond: RUBY_BEYOND,
        ..*Language::TypeScript.rules()
    };
    with_table(table, || {
        with_rules(read, || {
            let now = Fixture::new(&[("kit.ts", KIT_RUBY), ("main.ts", MAIN_RUBY)]).now();
            let expected = [
                // The types around a constant, then those above the innermost one, then the top of the program.
                ("[|SIZE, LIMIT", "Kit\n  |SIZE"),
                ("|LIMIT", "|LIMIT = 3"),
                ("|DEEP", "|DEEP = 4"),
                ("|WIDE]", "|WIDE = 7"),
                ("|pour(by)", "def |pour"),
                ("self.|pour", "def |pour"),
                ("|close\n", "def |close"),
                ("|helper\n", "def |helper"),
                // Only a constant looks into the types around.
                ("|outer\n", "Unresolved(UnknownName)"),
                ("; |SIZE; end", "end\n|SIZE = 0"),
                ("[|SIZE, helper", "4\n  |SIZE = 5"),
                // What everything has comes before `method_missing`, which can hand on anything else.
                ("[|helper, gone", "def |helper"),
                ("|gone]", "Unresolved(Unsupported)"),
                // Another part of a class has the same types above it.
                ("[|close, pour(2)", "def |close"),
                ("|pour(2)", "def |pour"),
            ];
            check(&now, [KIT_RUBY, MAIN_RUBY], &expected);
        })
    });
}
