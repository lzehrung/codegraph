//! Whether the facts can hold forms of languages that the engine does not read yet.
//!
//! Each test lowers one snippet with a few rules of its own, drops the syntax tree, and answers from facts and tables
//! alone. The class rules of ECMAScript stand in for those of the language.

use std::cell::OnceCell;
use std::sync::Arc;

use tree_sitter::{Node, Parser};

use super::support::{ask, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::arena::{Arena, Id};
use crate::engine::facts::testing::{
    kinds_of, lower_ecma, parts, with_defect, with_rules, with_table, Builder, Defect, Tokens, ROOT_PATH,
};
use crate::engine::facts::{
    BaseKind, DeclKind, Export, ExportTarget, FileFacts, Flags, Import, ImportKind, Kind, Language, Lexical, Marks,
    Meaning, Opening, Place, Roles, ScopeKind, Signature, Standing, Tag, Term, TermId, Typing, Usage,
};
use crate::engine::name::Name;
use crate::engine::resolve::{resolve_file, resolve_imports, ImportResults, Resolution};
use crate::engine::rules::{At, Reach, Rules};
use crate::engine::tables::{
    FileId, FileState, Found, Key, KeyHash, Modules, Passed, Passes, PathRules, Reader, Row, Tables, ThingKey, Written,
};
use crate::languages::language_for_id;
use crate::parser_pool::parse_source;

/// The facts of one file by the rules of a test. The tree is gone when this returns.
pub(super) fn lower_with(grammar: &str, source: &str, rules: fn(Node, &mut Builder)) -> FileFacts {
    let parser = language_for_id(grammar).unwrap();
    let tree = parse_source(source, grammar, &parser).unwrap();
    let tokens = Tokens::of_tree(
        tree.root_node(),
        source,
        &kinds_of(&parser, Language::TypeScript.rules()),
        Language::TypeScript.rules(),
    )
    .unwrap();
    let mut builder = Builder::new(Language::TypeScript, source);
    builder.read_tree(tokens, |builder| rules(tree.root_node(), builder));
    builder.finish()
}

pub(super) struct Project {
    pub tables: Tables,
    files: Vec<(&'static str, Arc<FileFacts>)>,
    imports: Vec<OnceCell<ImportResults>>,
    passed: Passed,
}

impl Modules for Project {
    fn passes(&self, module: FileId) -> &Passes {
        let facts = &self.files[module.index()].1;
        let resolve = || resolve_imports(module, facts, Reader::new(&self.tables, self));
        &self.imports[module.index()].get_or_init(resolve).passes
    }

    fn passed(&self) -> &Passed {
        &self.passed
    }

    fn facts(&self, file: FileId) -> Option<&FileFacts> {
        Some(&self.files[file.index()].1)
    }
}

impl Project {
    pub(super) fn new(files: Vec<(&'static str, FileFacts)>) -> Self {
        let tables = Tables::new(PathRules::default());
        let mut project = Self { tables, files: Vec::new(), imports: Vec::new(), passed: Passed::default() };
        for (path, facts) in files {
            project.put(path, facts);
        }
        project
    }

    /// Adds or replaces a file and returns the keys that changed with it.
    pub(super) fn put(&mut self, path: &'static str, facts: FileFacts) -> crate::engine::tables::ChangedKeys {
        let known = self.files.iter().position(|(each, _)| *each == path);
        let file = FileId(known.unwrap_or(self.files.len()) as u32);
        let rows = Row::of_file(self.tables.rules(), file, path, Some(facts.language), Some(&facts));
        let facts = Arc::new(facts);
        let state = FileState { path: path.into(), rows };
        match known {
            Some(index) => self.files[index].1 = facts,
            None => self.files.push((path, facts)),
        }
        let (tables, changed) = self.tables.with(vec![(file, state)]);
        self.tables = tables;
        self.imports = self.files.iter().map(|_| OnceCell::new()).collect();
        self.passed = Passed::default();
        changed
    }

    /// Line and target of every use of `name` in a file, the target as file and line.
    pub(super) fn targets(&self, file: usize, name: &str) -> Vec<(u32, String)> {
        let facts = &self.files[file].1;
        let results = resolve_file(FileId(file as u32), facts, Reader::new(&self.tables, self));
        let uses = facts.uses.iter().filter(|(_, each)| facts.text(each.name) == name);
        uses.map(|(id, each)| {
            let shown = match results.set(id) {
                Some(set) => {
                    let each = set.targets.iter().map(|target| Resolution::from(*target)).chain(set.rest);
                    each.map(|each| self.show(file, each)).collect::<Vec<_>>().join(" + ")
                }
                None => self.show(file, results.of(id)),
            };
            (facts.lines.line_and_column(each.span.start).0, shown)
        })
        .collect()
    }

    pub(super) fn facts_of(&self, file: u32) -> &FileFacts {
        &self.files[file as usize].1
    }

    fn show(&self, file: usize, resolution: Resolution) -> String {
        let (file, decl) = match resolution {
            Resolution::Local(decl) => (file, decl),
            Resolution::Target(symbol) => {
                (symbol.file.index(), self.files[symbol.file.index()].1.decl_with_stable(symbol.stable).unwrap())
            }
            other => return format!("{other:?}"),
        };
        let (path, facts) = &self.files[file];
        format!("{path}:{}", facts.lines.line_and_column(facts.decls[decl].span.start).0)
    }
}

pub(super) fn child<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    parts(node).into_iter().find(|part| part.kind() == kind)
}

/// Declares a class and reads its body with `rules`.
fn class(b: &mut Builder, node: Node, body: Node, rules: fn(Node, &mut Builder)) {
    let decl = b.declare(node.child_by_field_name("name").unwrap(), DeclKind::Class, Flags::default());
    let scope = b.enter(ScopeKind::Type, b.span(body));
    b.facts.scopes[scope].decl = Some(decl);
    b.enter_container(b.facts.decls[decl].path);
    for part in parts(body) {
        rules(part, b);
    }
    b.leave_container();
    b.leave();
}

const KOTLIN: &str = "class Server { fun start() {} }
fun start() {}
fun configure(name: String, block: Server.() -> Unit) {}
fun main(start: String) {
    configure(\"a\") { start() }
    start()
}
";

fn kotlin(node: Node, b: &mut Builder) {
    match node.kind() {
        "class_declaration" => class(b, node, child(node, "class_body").unwrap(), kotlin),
        "function_declaration" => {
            let is_member = node.parent().unwrap().kind() == "class_body";
            let flags = if is_member { Flags::MEMBER } else { Flags::default() };
            let decl = b.declare(node.child_by_field_name("name").unwrap(), DeclKind::Function, flags);
            b.enter(ScopeKind::Function, b.span(node));
            let mut params: Vec<(TermId, Tag)> = Vec::new();
            for part in parts(child(node, "function_value_parameters").unwrap()) {
                if part.kind() != "parameter" {
                    // The grammar puts the value of a parameter behind it.
                    params.last_mut().unwrap().1.marks = Marks::OPTIONAL;
                    continue;
                }
                let [name, ty] = parts(part)[..] else { panic!("a parameter has a name and a type") };
                let parameter = b.declare(name, DeclKind::Variable, Flags::PARAMETER);
                let ty = kotlin_type(ty, b);
                b.facts.decls[parameter].typing = Typing::Written(ty);
                let label = Some(b.facts.decls[parameter].name);
                params.push((ty, Tag { label, parameter: Some(parameter), ..Tag::default() }));
            }
            let signature = Signature { params: b.tagged(&params), ..Signature::default() };
            b.facts.decls[decl].signature = Some(b.facts.signatures.push(signature));
            kotlin(child(node, "function_body").unwrap(), b);
            b.leave();
        }
        "call_expression" => {
            kotlin_call(node, b);
        }
        "identifier" => {
            b.name_term(node, Place::Bare, Usage::Read);
        }
        _ => parts(node).into_iter().for_each(|part| kotlin(part, b)),
    }
}

fn kotlin_type(node: Node, b: &mut Builder) -> TermId {
    if node.kind() == "user_type" {
        return b.name_term(node.named_child(0).unwrap(), Place::Bare, Usage::Type);
    }
    let (receiver, result) = match parts(node)[..] {
        [receiver, _, result] => (Some(kotlin_type(receiver, b)), kotlin_type(result, b)),
        [_, result] => (None, kotlin_type(result, b)),
        _ => panic!("a function type has parameters and a result"),
    };
    let signature = Signature { receiver, results: b.list(&[result]), ..Signature::default() };
    let signature = b.facts.signatures.push(signature);
    b.term(Term::Function(signature))
}

/// `callee(argument, label = argument) { body }`: a lambda takes names from a receiver that only the declaration of the
/// callee names.
fn kotlin_call(node: Node, b: &mut Builder) -> TermId {
    let behind = child(node, "annotated_lambda");
    let inner = behind.and_then(|_| child(node, "call_expression")).unwrap_or(node);
    let callee = b.name_term(inner.named_child(0).unwrap(), Place::Bare, Usage::Call(None));
    // The labels and the lambdas need the call before it is read to its end.
    let call = b.term(Term::Unknown);
    let mut args = Vec::new();
    for arg in child(inner, "value_arguments").map(parts).unwrap_or_default().into_iter().chain(behind) {
        let marks = if Some(arg) == behind { Marks::BEHIND } else { Marks::default() };
        let words = parts(arg);
        let label = words[..words.len() - 1].first().map(|label| {
            let id = b.add_use(*label, Place::Argument(call), Usage::Read);
            b.facts.uses[id].name
        });
        let value = *words.last().unwrap();
        if value.kind() == "lambda_literal" {
            let scope = b.enter(ScopeKind::Function, b.span(value));
            b.facts.scopes[scope].opening = Some(Opening::ReceiverOfArgument { call, argument: args.len() as u32 });
            parts(value).into_iter().for_each(|part| kotlin(part, b));
            b.leave();
        } else {
            kotlin(value, b);
        }
        args.push((Builder::unknown(), Tag { label, parameter: None, marks }));
    }
    let args = b.tagged(&args);
    b.facts.terms[call] = Term::Call { callee, args };
    call
}

#[test]
fn a_kotlin_lambda_with_receiver_takes_names_from_the_type_its_callee_declares() {
    let project = Project::new(vec![("main.kt", lower_with("kotlin", KOTLIN, kotlin))]);
    let targets = project.targets(0, "start");
    let calls: Vec<_> = targets.iter().filter(|(line, _)| *line > 4).collect();
    // Inside the lambda the member of `Server` comes before the parameter around it, and after it the parameter is back.
    assert_eq!(calls, [&(5, "main.kt:1".to_string()), &(6, "main.kt:4".to_string())]);
}

/// The lambda goes to the last parameter, or to the one with its label. A function type without a receiver opens nothing,
/// which is not the same as nobody knowing.
#[test]
fn a_kotlin_lambda_opens_what_its_own_parameter_says() {
    let (member, outside) = ("main.ts:1:17 save", "main.ts:2:5 save");
    let unknown = "Unresolved(UnknownReceiver)";
    let cases = [
        ("Box.() -> Unit", "configure { save() }", member),
        ("Box.() -> Unit", "configure(2) { save() }", member),
        ("Box.() -> Unit", "configure(block = { save() }, n = 2)", member),
        ("() -> Unit", "configure { save() }", outside),
        ("() -> Unit", "configure(block = { save() })", outside),
        // The call can only fail, or nobody here knows what it calls.
        ("Box.() -> Unit", "configure(1, 2) { save() }", unknown),
        ("Box.() -> Unit", "elsewhere { save() }", unknown),
        ("Box", "configure { save() }", unknown),
    ];
    for (block, call, expected) in cases {
        let source = format!(
            "class Box {{ fun save() {{}} }}\nfun save() {{}}\nfun configure(n: Int = 1, block: {block}) {{}}\nfun main() {{ {call} }}\n"
        );
        let read = |source: &str| lower_with("kotlin", source, kotlin);
        let found = with_table(with_labels(), || {
            with_rules(read, || ask(&Fixture::new(&[("main.ts", &source)]).now(), "main.ts", &source, "{ |save()"))
        });
        assert_eq!(found, [expected], "{call} for a parameter of the type {block}");
    }
}

/// Without a word about bare names each can be a member, so nothing is certain in a function until its rule says what the
/// function opens.
#[test]
fn a_function_that_can_open_a_type_leaves_its_bare_names_open() {
    const SOURCE: &str = "class Server { fun start() {} }
fun start() {}
fun run() { start() }
fun main(stop: Server) { fun inner() { stop() } }
";
    let read = |source: &str| lower_with("kotlin", source, kotlin);
    let uses = |quote: &str| {
        let now = with_rules(read, || Fixture::new(&[("main.ts", SOURCE)]).now());
        uses_of(&now, "main.ts", SOURCE, quote, Purpose::Read)
    };
    let quotes = ["{ fun |start", "}\nfun |start", "|stop:"];
    assert_eq!(
        quotes.map(uses),
        [vec![], vec!["main.ts:3:13 start".to_string()], vec!["main.ts:4:40 stop".to_string()]]
    );
    let open = with_table(Rules { reach: &[], ..*Language::TypeScript.rules() }, || quotes.map(uses));
    let [start, stop] = ["3:13 start", "4:40 stop"].map(|at| vec![format!("OpenUse(UnknownReceiver) main.ts:{at}")]);
    assert_eq!(open, [start.clone(), start, stop]);
}

/// TypeScript, if a call of it could name a parameter.
pub(super) fn with_labels() -> Rules {
    let own = Language::TypeScript.rules();
    let reach: Vec<_> =
        own.reach.iter().copied().chain([(At::Label, &[Reach::Parameter, Reach::Member][..])]).collect();
    Rules { reach: reach.leak(), ..*own }
}

/// `send(port=1)` can name a parameter from another file. Where nobody finds out which one, it is a doubt for each of its
/// name, also if no rule has thought of labels.
#[test]
fn a_label_can_be_the_parameter_of_a_function_elsewhere() {
    const BARE: (At, &[Reach]) = (At::Bare, &[Reach::Shown, Reach::Hidden, Reach::Global]);
    let kit = "def send(port, size):\n  return port\n";
    let uses = |reach: &'static [(At, &'static [Reach])], job: &str, quote: &str| {
        let now = || Fixture::new(&[("kit.py", kit), ("job.py", job)]).now();
        let table = Rules { reach, ..*Language::Python.rules() };
        with_table(table, || uses_of(&now(), "kit.py", kit, quote, Purpose::Read))
    };
    let (own, call) = ("kit.py:2:10 port", "from kit import send\nport = 2\nsend(port=1)\n");
    let jobs = [
        (call, "OpenUse(NoSuchMember) job.py:3:6 port"),
        ("send(port=1\n", "SyntaxError job.py:1:6 port"),
        ("from kit import send # \u{FFFD}\n", "UnreadableFile job.py"),
    ];
    let role = Roles::of(Place::Argument(Id::new(0)), &Arena::default());
    let forgotten = Defect::Forgets { source: call.into(), start: 35, role };
    for reach in [&[BARE, (At::Label, &[Reach::Parameter])][..], &[BARE]] {
        for (job, doubt) in jobs {
            assert_eq!(uses(reach, job, "(|port"), [own, doubt]);
        }
        let found = with_defect(forgotten.clone(), || uses(reach, call, "(|port"));
        assert_eq!(found, [own, "OpenUse(Unsupported) job.py:3:6 port"]);
        assert_eq!(uses(reach, call, "|size"), [""; 0]);
    }
    // In a language without labels only the function itself can name it.
    for (language, (job, _)) in
        [Language::Go, Language::TypeScript].into_iter().flat_map(|each| jobs.map(|job| (each, job)))
    {
        assert_eq!(uses(language.rules().reach, job, "(|port"), [own], "{job}");
    }
}

/// `def f() -> "tuple[A, B]"`: each word of a quoted type is a name of its own, which a rule can take or leave open.
#[test]
fn every_word_of_a_quoted_type_is_a_name() {
    let table = Rules {
        kinds: &[(Kind::STRING, &["string"]), (Kind::TEXT, &["string_content"])],
        quoted: |node, _| (node.kind() == "string").then(|| node.start_byte() + 1..node.end_byte() - 1),
        roles: |node, around, _| match around.next().map(|parent| parent.kind()) {
            Some("type") => Some(Roles::WORDS),
            _ => (node.kind() != "string").then_some(Roles::ANY),
        },
        ..*Language::TypeScript.rules()
    };
    let source = "def f() -> 'tuple[A, B]':\n  return 'A'\n";
    let facts = with_table(table, || lower_with("python", source, |_, _| {}));
    let open = facts.uses.iter().filter(|(_, each)| each.place == Place::Unplaced);
    assert_eq!(open.map(|(_, each)| facts.text(each.name)).collect::<Vec<_>>(), ["f", "tuple", "A", "B"]);
}

const PYTHON: &str = "class Repo:
    def save(self):
        pass

class Service:
    def __init__(self):
        self.repo = Repo()

    def run(self):
        self.repo.save()
";

fn python(node: Node, b: &mut Builder) {
    match node.kind() {
        "class_definition" => class(b, node, node.child_by_field_name("body").unwrap(), python),
        "function_definition" => {
            let decl = b.declare(node.child_by_field_name("name").unwrap(), DeclKind::Function, Flags::MEMBER);
            let class = b.container();
            b.enter(ScopeKind::Function, b.span(node));
            let receiver = parts(node.child_by_field_name("parameters").unwrap())[0];
            let receiver = b.declare(receiver, DeclKind::Variable, Flags::PARAMETER);
            let this = b.term(Term::This { class, instance: true });
            b.facts.decls[receiver].typing = Typing::Value(this);
            b.facts.decls[decl].signature = Some(b.facts.signatures.push(Signature::default()));
            python(node.child_by_field_name("body").unwrap(), b);
            b.leave();
        }
        "assignment" => {
            // The first assignment to an attribute of `self` is its declaration, wherever in the class it stands.
            let target = node.child_by_field_name("left").unwrap();
            python_value(target.child_by_field_name("object").unwrap(), b);
            let name = target.child_by_field_name("attribute").unwrap();
            let body = b.facts.scopes[b.scope()].parent.unwrap();
            let decl = b.declare_in(name, DeclKind::Variable, Flags::MEMBER, body, b.container());
            let value = python_value(node.child_by_field_name("right").unwrap(), b);
            b.facts.decls[decl].typing = Typing::Value(value);
        }
        "call" => {
            python_value(node, b);
        }
        _ => parts(node).into_iter().for_each(|part| python(part, b)),
    }
}

fn python_value(node: Node, b: &mut Builder) -> TermId {
    match node.kind() {
        "attribute" => {
            let of = python_value(node.child_by_field_name("object").unwrap(), b);
            b.name_term(node.child_by_field_name("attribute").unwrap(), Place::Member(of), Usage::Read)
        }
        "call" => {
            let callee = python_value(node.child_by_field_name("function").unwrap(), b);
            let args = b.list(&[]);
            b.term(Term::Call { callee, args })
        }
        _ => b.name_term(node, Place::Bare, Usage::Read),
    }
}

#[test]
fn a_python_attribute_assigned_in_the_constructor_is_a_member_with_a_type() {
    let project = Project::new(vec![("service.py", lower_with("python", PYTHON, python))]);
    assert_eq!(project.targets(0, "repo"), [(7, "service.py:7".into()), (10, "service.py:7".into())]);
    assert_eq!(project.targets(0, "save"), [(2, "service.py:2".into()), (10, "service.py:2".into())]);
}

/// Functions whose parameters are functions themselves, which take any number of values.
fn python_functions(node: Node, b: &mut Builder) {
    if node.kind() != "function_definition" {
        return parts(node).into_iter().for_each(|part| python_functions(part, b));
    }
    let decl = b.declare(node.child_by_field_name("name").unwrap(), DeclKind::Function, Flags::EXPORTED);
    b.enter(ScopeKind::Function, b.span(node));
    let mut params = Vec::new();
    for name in parts(node.child_by_field_name("parameters").unwrap()) {
        let inner = b.tagged(&[(Builder::unknown(), Tag { marks: Marks::MANY, ..Tag::default() })]);
        let inner = b.facts.signatures.push(Signature { params: inner, ..Signature::default() });
        let parameter = b.declare(name, DeclKind::Variable, Flags::PARAMETER);
        let (label, parameter) = (Some(b.facts.decls[parameter].name), Some(parameter));
        params.push((b.term(Term::Function(inner)), Tag { label, parameter, marks: Marks::default() }));
    }
    let signature = Signature { params: b.tagged(&params), ..Signature::default() };
    b.facts.decls[decl].signature = Some(b.facts.signatures.push(signature));
    b.leave();
}

#[test]
fn a_python_parameter_belongs_to_one_of_several_functions_with_the_same_name() {
    let source = "def send(port): pass\ndef send(port, deep): pass\n";
    let facts = lower_with("python", source, python_functions);
    let stable = |name: &str| -> Vec<_> {
        facts.decls.iter().filter(|(_, decl)| facts.text(decl.name) == name).map(|(_, decl)| decl.stable).collect()
    };
    let [ports, deeps] = ["port", "deep"].map(stable);
    assert!(ports.len() == 2 && ports[0] != ports[1]);
    let named = |item, name: &str, stable| {
        (item, Tag { label: Some(Name::new(name)), parameter: Some(stable), marks: Marks::default() })
    };
    let functions = facts.decls.iter().filter(|(_, decl)| decl.kind == DeclKind::Function);
    let place = Written::own(FileId(0), &facts, Id::new(0));
    let params = functions.map(|(_, decl)| place.signature(decl.signature.unwrap()).params);
    let tags: Vec<_> = params.map(|params| place.tags(params)).collect();
    let second = vec![named(0, "port", ports[1]), named(1, "deep", deeps[0])];
    assert_eq!(tags, [vec![named(0, "port", ports[0])], second]);
}

const HEADER: &str = "namespace geo { struct Point { int norm(); }; }\nusing namespace geo;\n";
const MAIN: &str = "#include \"geo.hpp\"\nint use(Point p) { return p.norm(); }\n";

fn cpp(node: Node, b: &mut Builder) {
    // Its names are its own until somebody includes it.
    b.facts.is_module = true;
    let field = |name| node.child_by_field_name(name).unwrap();
    match node.kind() {
        "namespace_definition" => {
            let decl = b.declare(field("name"), DeclKind::Namespace, Flags::default());
            b.enter(ScopeKind::Namespace, b.span(node));
            b.enter_container(b.facts.decls[decl].path);
            cpp(field("body"), b);
            b.leave_container();
            b.leave();
        }
        "struct_specifier" => class(b, node, field("body"), cpp),
        "field_declaration" => {
            let name = field("declarator").child_by_field_name("declarator").unwrap();
            b.declare(name, DeclKind::Function, Flags::MEMBER);
        }
        // The top level of the file gets the members of the namespace, and so does whoever includes the file.
        "using_declaration" => {
            let term = b.name_term(node.named_child(0).unwrap(), Place::Bare, Usage::Read);
            b.base(ROOT_PATH, BaseKind::Embeds, term, None);
        }
        "preproc_include" => {
            let from = b.text(field("path")).trim_matches('"').into();
            b.arrive(node);
            b.import(Import::new(from, ImportKind::Star, b.scope()));
        }
        "type_identifier" => {
            b.name_term(node, Place::Bare, Usage::Type);
        }
        _ => parts(node).into_iter().for_each(|part| cpp(part, b)),
    }
}

/// C++ lookup of a bare name behind an include: the names of the header, then what the header opens.
fn included_name(reader: &Reader, header: FileId, name: Name) -> Option<Found> {
    let unit = reader.unit(header)?;
    let declared = |name| reader.names(unit, Meaning::VALUE, name).found.first().copied();
    let opened = || {
        reader.bases(ThingKey::new(unit, header, ROOT_PATH)).find_map(|base| {
            let Term::Name(namespace) = base.written.term() else { return None };
            let space = declared(base.written.name(namespace).name)?;
            reader.members(space.ty, Meaning::VALUE, name).found.first().copied()
        })
    };
    declared(name).or_else(opened)
}

#[test]
fn a_header_with_using_namespace_opens_it_for_whoever_includes_the_header() {
    let header = FileId(0);
    let files = vec![("geo.hpp", lower_with("cpp", HEADER, cpp)), ("main.cpp", lower_with("cpp", MAIN, cpp))];
    let mut project = Project::new(files);
    let reader = Reader::new(&project.tables, &project);
    let point = included_name(&reader, header, Name::new("Point")).unwrap();
    assert_eq!(project.show(0, Resolution::Target(point.symbol)), "geo.hpp:1");
    assert!(!reader.members(point.ty, Meaning::VALUE, Name::new("norm")).found.is_empty());
    let reads = reader.into_reads();
    // Without the directive the name is gone, and the includer hears of it although it never mentions the namespace.
    let changed = project.put("geo.hpp", lower_with("cpp", HEADER.split('\n').next().unwrap(), cpp));
    assert!(reads.keys.iter().any(|key| changed.contains(key)));
    assert!(!changed.contains(&KeyHash::from(Key::Item(point.symbol))));
    assert_eq!(included_name(&Reader::new(&project.tables, &project), header, Name::new("Point")), None);
}

const STORE: &str = "export class Store {\n  name = \"x\"\n}\nexport const store = new Store()\n";
const COMPONENT: &str = "<template>{{ größe }} {{ store.name }}</template>
<script setup lang=\"ts\">
import { store } from './store'
const größe = 1
</script>
";

/// The parts of a component that hold code, in source order. A real reader would take them from the HTML tree.
fn code_ranges(source: &str) -> Vec<tree_sitter::Range> {
    let between = |open: &str, close: &str| -> Vec<(usize, usize)> {
        let starts = source.match_indices(open).map(|(at, _)| at + open.len());
        starts.map(|start| (start, start + source[start..].find(close).unwrap())).collect()
    };
    let point = |byte: usize| {
        let before = &source[..byte];
        tree_sitter::Point::new(before.matches('\n').count(), byte - before.rfind('\n').map_or(0, |at| at + 1))
    };
    let ranges = [between("{{", "}}"), between("lang=\"ts\">", "</script>")].concat();
    let range = |(start_byte, end_byte)| tree_sitter::Range {
        start_byte,
        end_byte,
        start_point: point(start_byte),
        end_point: point(end_byte),
    };
    ranges.into_iter().map(range).collect()
}

#[test]
fn a_vue_component_is_one_module_made_of_several_ranges() {
    let mut parser = Parser::new();
    parser.set_language(&language_for_id("ts").unwrap()).unwrap();
    let kinds = kinds_of(&language_for_id("ts").unwrap(), Language::TypeScript.rules());
    let mut builder = Builder::new(Language::TypeScript, COMPONENT);
    for range in code_ranges(COMPONENT) {
        // The parser skips the text around the range, so every position is one of the whole file.
        parser.set_included_ranges(&[range]).unwrap();
        let tree = parser.parse(COMPONENT, None).unwrap();
        let tokens = Tokens::of_tree(tree.root_node(), COMPONENT, &kinds, Language::TypeScript.rules()).unwrap();
        builder.read_tree(tokens, |builder| lower_ecma(tree.root_node(), builder));
    }
    let component = builder.finish();
    let columns: Vec<_> =
        component.uses.iter().map(|(_, each)| component.lines.line_and_column(each.span.start)).collect();
    assert_eq!(columns, [(1, 14), (1, 26), (1, 32), (3, 10), (3, 24), (4, 7)]);
    let project = Project::new(vec![("/App.vue", component), ("/store.ts", lower_with("ts", STORE, lower_ecma))]);
    assert_eq!(project.targets(0, "store"), [(1, "/store.ts:4".into()), (3, "/store.ts:4".into())]);
    assert_eq!(project.targets(0, "name"), [(1, "/store.ts:2".into())]);
    assert_eq!(project.targets(0, "größe"), [(1, "/App.vue:4".into()), (4, "/App.vue:4".into())]);
}
