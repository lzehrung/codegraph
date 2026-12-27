//! Which parameter takes an argument, by its place and by its label.

use tree_sitter::Node;

use super::fit::lower_with;
use super::growth::grows_faster;
use super::order::{code, engine};
use super::python::{lower, table};
use super::stored::{kept, reopen};
use super::support::{ask, everything, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::facts::testing::{parts, with_rules, with_table, Builder};
use crate::engine::facts::{DeclKind, Exclusion, Export, ExportTarget, FileFacts, Flags, Marks, Place, ScopeKind};
use crate::engine::facts::{Signature, Tag, Term, TermId, Usage};
use crate::engine::name::Name;
use crate::engine::resolve::fit;
use crate::engine::work::{counted, Work};

/// Parameters: `a`, `b=` with a value of its own, `*c` for any number of values, `**d` for any label, `!e` that only a label
/// reaches, `/f` that none does. Arguments: `.`, `a:` with a label, `*` for any number, `{}` behind the brackets.
fn tagged(short: &str) -> Vec<Tag<Name, u64>> {
    let tag = |word: &str| {
        let marks = match word.as_bytes() {
            [b'*', b'*', ..] => Marks::ANY_NAME,
            [b'*', ..] => Marks::MANY,
            [b'{', ..] => Marks::BEHIND,
            [b'!', .., b'='] => Marks::ONLY_NAMED | Marks::OPTIONAL,
            [b'!', ..] => Marks::ONLY_NAMED,
            [.., b'='] => Marks::OPTIONAL,
            _ => Marks::default(),
        };
        let name = word.trim_matches(['!', '=', ':']);
        let has_label = name.chars().all(char::is_alphabetic);
        Tag { label: has_label.then(|| Name::new(name)), parameter: None, marks }
    };
    short.split_whitespace().map(tag).collect()
}

#[test]
fn an_argument_goes_to_its_parameter_by_place_and_label() {
    let cases = [
        // By place, by label, and by both.
        ("", "", ""),
        ("a b", ". .", "a b"),
        ("a b", "b: a:", "b a"),
        ("a b", ". b:", "a b"),
        ("a b c", "a: . c:", "a b c"),
        ("a b", "b: .", "no"),
        // Too few, too many, or two values for one parameter.
        ("a b", ".", "no"),
        ("a b", "a:", "no"),
        ("a", ". .", "no"),
        ("", "a:", "no"),
        ("a b", ". a:", "no"),
        ("a b", "a: a:", "no"),
        ("a **d", "a: a:", "no"),
        // A value of its own.
        ("a b=", ".", "a"),
        ("a b=", "b:", "no"),
        ("a= b=", "b:", "b="),
        // Only a label leads to the one, and none to the other.
        ("a !b", ". .", "no"),
        ("a !b", ". b:", "a !b"),
        ("a !b= !c", ". c:", "a !c"),
        ("/a b", ". b:", "/a b"),
        ("/a b", "a: b:", "no"),
        ("/a **d", ". a:", "/a **d"),
        // Any number of values, and any label.
        ("a *c !b=", ". . . b:", "a *c *c !b="),
        ("*c", "", ""),
        ("a **d", ". x: y:", "a **d **d"),
        ("a **d", "x:", "no"),
        ("a **d", ". .", "no"),
        // Two parameters can have one label. Then the order of the arguments tells them apart.
        ("a a=", "a: a:", "a a="),
        ("a a=", "a: a: a:", "no"),
        // An argument that stands for any number: nobody knows where the ones behind it go, but a label still says so.
        ("a b c", ". *", "a ?"),
        ("a b c", "* . c:", "? ? c"),
        ("a b", ". * a:", "no"),
        ("a", "* d:", "no"),
        // A function behind the brackets goes to the last parameter.
        ("a= b", "{}", "b"),
        ("a= b", ". {}", "a= b"),
        ("a b", ". . {}", "no"),
        ("a b", "* {}", "? b"),
        ("", "{}", "no"),
    ];
    for (params, args, expected) in cases {
        let words: Vec<_> = params.split_whitespace().collect();
        let shown = |found: Vec<Option<usize>>| {
            found.into_iter().map(|at| at.map_or("?", |at| words[at])).collect::<Vec<_>>().join(" ")
        };
        let found = fit(&tagged(args), &tagged(params)).map_or("no".to_string(), shown);
        assert_eq!(found, expected, "({params}) called with ({args})");
    }
}

/// Runs `work` in a language where a call can name a parameter.
fn python<T>(work: impl FnOnce() -> T) -> T {
    with_table(table(), || with_rules(lower, work))
}

const KIT: &str = "from os import Model|\
class Base:|>def __init__(self, port, deep=1):|>>return port|>def save(self, port=1):|>>return port|\
class Repo(Base):|>@staticmethod|>def make(port):|>>return port|\
def send(port, *more, last=2, **rest):|>return port|\
class Row(Model):|>host = 1|\
@dataclass|class Point:|>deep = 1|>port = 2|keep = Repo.save";

/// Every way to name a parameter, and names that only look like one.
pub(super) const PROGRAM: [(&str, &str); 2] = [
    ("kit.ts", KIT),
    (
        "job.ts",
        "from kit import Base, Point, Repo, Row, send|from os import run|\
def job(port, last):|>send(port=port, last=last)|>send(1, 2, 3, last=4, deep=5)|>Base(port=1, deep=2).save(port=3)|\
>Repo.save(Repo(1), port=2)|>Repo.make(port=port)|>Point(1, port=3)|>Row(host=1)|>run(port=1)|>run(send, port=1)|\
>if port:|>>from kit import send as pick|>else:|>>def pick(port, host=1):|>>>return port|>pick(port=2)|\
>return last.save(port=1)|job(port=1, last=2)",
    ),
];

#[test]
fn a_label_names_the_parameter_that_takes_the_value() {
    let head = "from kit import Base, Point, Repo, Row, send|from os import run|import kit|";
    let meant = |call: &str, label: &str| {
        let job = head.to_string() + call;
        let now = engine(&[("kit.ts", KIT), ("job.ts", &job)]).now();
        ask(&now, "job.ts", &code(&job), label).join(", ")
    };
    let [init, save, make, port, last, field] =
        ["3:24 port", "5:20 port", "9:14 port", "11:10 port", "11:23 last", "18:5 port"]
            .map(|at| format!("kit.ts:{at}"));
    let (twice, unknown) = ("Unresolved(NoSuchMember)".to_string(), "Unresolved(UnknownReceiver)".to_string());
    let outside = "External".to_string();
    python(|| {
        let cases = [
            ("send(port=1)", &port),
            ("send(1, 2, 3, last=4)", &last),
            ("send(*run(), port=1)", &port),
            ("send(1, last=2, **run())", &last),
            // Something collects the label, or the call can only fail.
            ("send(1, port=2)", &twice),
            ("send(1, other=2)", &outside),
            // What stands before the dot takes the first parameter, unless it is the class.
            ("Base(1).save(port=2)", &save),
            ("Repo(1).save(port=2)", &save),
            ("Repo.save(Repo(1), port=2)", &save),
            ("Repo.save(port=2)", &twice),
            ("kit.keep(Repo(1), port=2)", &save),
            ("Repo.make(port=1)", &make),
            ("Repo(1).make(port=1)", &make),
            // A call of a class runs its constructor, also one that it inherits.
            ("Base(port=1)", &init),
            ("Repo(port=1)", &init),
            ("Repo(1, port=1)", &twice),
            // An outside function has parameters of its own, but it can also call what it is given.
            ("run(port=1)", &outside),
            ("run(1, port=1)", &outside),
            ("run(send, port=1)", &unknown),
            ("run(Repo, port=1)", &unknown),
            ("run(key=send, port=1)", &outside),
            ("send(1)(port=1)", &unknown),
            ("def go(it):|>it.send(port=1)", &unknown),
            // A class that takes its fields by their names.
            ("Point(1, port=3)", &field),
            ("Point(1, 2, port=3)", &twice),
        ];
        for (call, expected) in cases {
            let name = &expected[expected.rfind(' ').map_or(0, |at| at + 1)..];
            let label = if call.contains(&format!("{name}=")) { name } else { "port" };
            let label = if call.contains("other=") { "other" } else { label };
            assert_eq!(meant(call, &format!("|{label}=")), *expected, "{call}");
        }
        // Nobody here wrote the constructor, so the label can name what the class declares, and nothing else.
        assert_eq!(meant("Row(host=1)", "|host="), "one of kit.ts:14:5 host");
        assert_eq!(meant("Row(port=1)", "|port="), "External");
    });
}

/// A label is never the name of a function or a variable, so theirs stay complete whatever the call means.
#[test]
fn a_label_leaves_other_names_alone() {
    let (kit, job) = ("def port():|>return 1", "from kit import port|def go(it):|>it.send(port=port)");
    let uses = python(|| {
        let now = engine(&[("kit.ts", kit), ("job.ts", job)]).now();
        uses_of(&now, "kit.ts", &code(kit), "def |port", Purpose::Read)
    });
    assert_eq!(uses, ["job.ts:1:17 port", "job.ts:3:18 port"]);
}

/// Every declaration of `name` in a file, by its line, with its uses elsewhere and whatever keeps the list open.
fn lists(project: &Fixture, path: &str, short: &str, name: &str) -> Vec<String> {
    let text = code(short);
    let now = project.now();
    let lines = text.lines().enumerate().filter(|(_, line)| line.contains(&format!("({name}")));
    let list = |(at, line): (usize, &str)| {
        let quote = text.lines().take(at).map(|line| format!("{line}\n")).collect::<String>();
        let quote = quote + &line.replace(&format!("({name}"), &format!("(|{name}"));
        let uses = uses_of(&now, path, &text, &quote, Purpose::Read);
        let elsewhere = uses.into_iter().filter(|each| !each.starts_with(path));
        format!("{}: {}", at + 1, elsewhere.collect::<Vec<_>>().join(", "))
    };
    lines.map(list).collect()
}

#[test]
fn a_label_names_the_parameter_of_the_function_that_is_in_force() {
    python(|| {
        let api = "def send(port):|>return port|def send(port):|>return port";
        let project = engine(&[("api.ts", api), ("job.ts", "from api import send|send(port=1)")]);
        assert_eq!(lists(&project, "api.ts", api, "port"), ["1: ", "3: job.ts:2:6 port"]);
    });
}

const SEND: &str = "def send(port):|>return port";
const ARMS: &str = "def job(c):|>if c:|>>from a import send|>else:|>>from b import send|>send(port=1)";

#[test]
fn a_label_names_a_parameter_of_each_function_that_the_call_can_mean() {
    python(|| {
        let mut project = engine(&[("a.ts", SEND), ("b.ts", SEND), ("job.ts", ARMS)]);
        let both = |project: &Fixture, other: &str| {
            [lists(project, "a.ts", SEND, "port"), lists(project, "b.ts", other, "port")].concat()
        };
        let label = |project: &Fixture, job: &str| ask(&project.now(), "job.ts", &code(job), "send(|port");
        let site = "1: job.ts:6:10 port";
        assert_eq!(both(&project, SEND), [site, site]);
        assert_eq!(label(&project, ARMS), ["a.ts:1:10 port + b.ts:1:10 port"]);
        // The same with the arms the other way round.
        let swapped = ARMS.replace("from a", "from _").replace("from b", "from a").replace("from _", "from b");
        project.edit("job.ts", Some(&code(&swapped)));
        assert_eq!(both(&project, SEND), [site, site]);
        assert_eq!(label(&project, &swapped), ["b.ts:1:10 port + a.ts:1:10 port"]);
        // Only one of them has a parameter of the name now, so the call can only mean that one.
        let other = "def send(host):|>return host";
        project.edit("b.ts", Some(&code(other)));
        assert_eq!(label(&project, ARMS), ["a.ts:1:10 port"]);
        assert_eq!(lists(&project, "b.ts", other, "host"), ["1: "]);
        assert_eq!(everything(&project.now()), everything(&project.fresh()));
        let (reopened, stale) = reopen(&project, &kept(&project.now()));
        assert!(stale.is_empty());
        assert_eq!(everything(&reopened), everything(&project.now()));
        // One arm is outside the project, or nobody finds it.
        for (from, rest) in [("os", "External"), ("gone", "Unresolved(UnknownReceiver)")] {
            let job = ARMS.replace("from a", &format!("from {from}"));
            project.edit("job.ts", Some(&code(&job)));
            project.edit("b.ts", Some(&code(SEND)));
            assert_eq!(label(&project, &job), [format!("b.ts:1:10 port + {rest}")]);
            assert_eq!(lists(&project, "b.ts", SEND, "port"), [site]);
        }
        // Both ways lead to one function.
        let one = ARMS.replace("from b", "from a");
        project.edit("job.ts", Some(&code(&one)));
        assert_eq!(label(&project, &one), ["a.ts:1:10 port"]);
        // What stands before the dot takes a parameter on one way only.
        let class = |name: &str| format!("class {name}:|>def save(self, port=1):|>>return port");
        project.edit("a.ts", Some(&code(&format!("{}|send = Repo()", class("Repo")))));
        project.edit("b.ts", Some(&code(&class("send"))));
        let save = ARMS.replace("send(port", "send.save(port");
        project.edit("job.ts", Some(&code(&save)));
        assert_eq!(ask(&project.now(), "job.ts", &code(&save), "save(|port"), ["Unresolved(UnknownReceiver)"]);
    });
}

/// A value that is one of two functions gives back the same as each, and still has two parameters.
#[test]
fn functions_with_equal_results_keep_their_parameters() {
    python(|| {
        let job =
            "from a import send as one|from b import send as two|if one:|>pick = one|else:|>pick = two|pick(port=1)";
        let project = engine(&[("a.ts", SEND), ("b.ts", SEND), ("job.ts", job)]);
        for path in ["a.ts", "b.ts"] {
            assert_eq!(lists(&project, path, SEND, "port"), ["1: OpenUse(UnknownReceiver) job.ts:7:6 port"]);
        }
    });
}

/// A call can pass the new name already, which something collects, and it can run a method that overrides the one it names.
/// Until somebody looks for both, no rename of a name that calls use is safe.
#[test]
fn no_rename_of_a_name_that_calls_can_use_is_safe() {
    python(|| {
        for (kit, site) in [(SEND, "kit.ts:2:12 port"), ("def send(port, /):|>return port", "kit.ts:2:12 port")] {
            let now = engine(&[("kit.ts", kit)]).now();
            let found = uses_of(&now, "kit.ts", &code(kit), "send(|port", Purpose::Rename);
            let doubt = (kit == SEND).then_some("Linked kit.ts");
            assert_eq!(found, [Some(site), doubt].into_iter().flatten().collect::<Vec<_>>());
        }
    });
}

/// What others know of a function hangs on nothing else in its file.
#[test]
fn a_parameter_keeps_its_identity_when_other_code_changes() {
    python(|| {
        let api = |body: &str| format!("def open(host):|>{body}return host|{SEND}|def last(port):|>return port");
        let job = "from api import send, last|send(port=1)|last(port=2)";
        let mut project = engine(&[("api.ts", &api("")), ("job.ts", job)]);
        everything(&project.now());
        let now = project.edit("api.ts", Some(&code(&api("port = 1|>"))));
        assert_eq!(project.last.changed_keys, 0);
        assert_eq!(everything(&now), everything(&project.fresh()));
        // Another function in front of it changes only what is asked of the new one.
        let more = format!("def new(port):|>return port|{}", api(""));
        project.edit("api.ts", Some(&code(&more)));
        assert_eq!(project.last.dropped_results, 1, "only the file itself");
        assert_eq!(lists(&project, "api.ts", &more, "port"), ["1: ", "5: job.ts:2:6 port", "7: job.ts:3:6 port"]);
    });
}

/// Enough of Swift for a parameter that a call names in another way than the function itself.
fn swift(source: &str) -> FileFacts {
    lower_with("swift", source, |root, b| {
        b.facts.is_module = true;
        for part in parts(root) {
            swift_node(part, b);
        }
        let name = b.name("send");
        b.facts.exports.push(Export {
            name: Some(name),
            target: ExportTarget::Local(name),
            type_only: false,
            is_kept: false,
        });
    })
}

fn swift_node(node: Node, b: &mut Builder) -> TermId {
    fn words<'t>(node: Node<'t>) -> Vec<Node<'t>> {
        parts(node).into_iter().filter(|part| part.kind() == "simple_identifier").collect()
    }
    match node.kind() {
        "function_declaration" => {
            let decl = b.declare(node.child_by_field_name("name").unwrap(), DeclKind::Function, Flags::EXPORTED);
            b.enter(ScopeKind::Function, b.span(node));
            let mut params = Vec::new();
            for each in parts(node).into_iter().filter(|part| part.kind() == "parameter") {
                let (own, label) = (*words(each).last().unwrap(), words(each)[0]);
                if label != own {
                    b.add_use(label, Place::Excluded(Exclusion::Description), Usage::Read);
                }
                let parameter = b.declare(own, DeclKind::Variable, Flags::PARAMETER);
                let label = Some(b.spelled(label).1);
                params.push((Builder::unknown(), Tag { label, parameter: Some(parameter), marks: Marks::ONLY_NAMED }));
            }
            let params = b.tagged(&params);
            b.facts.decls[decl].signature = Some(b.facts.signatures.push(Signature { params, ..Signature::default() }));
            swift_node(node.child_by_field_name("body").unwrap(), b);
            b.leave();
        }
        "call_expression" => {
            let callee = b.name_term(words(node)[0], Place::Bare, Usage::Read);
            let call = b.term(Term::Unknown);
            let args = parts(parts(parts(node)[1])[0]).into_iter().map(|each| {
                let id = b.add_use(parts(parts(each)[0])[0], Place::Argument(call), Usage::Read);
                (Builder::unknown(), Tag { label: Some(b.facts.uses[id].name), ..Tag::default() })
            });
            let args = args.collect::<Vec<_>>();
            let args = b.tagged(&args);
            b.facts.terms[call] = Term::Call { callee, args };
            return call;
        }
        "simple_identifier" => return b.name_term(node, Place::Bare, Usage::Read),
        _ => {
            for part in parts(node) {
                swift_node(part, b);
            }
        }
    }
    Builder::unknown()
}

#[test]
fn a_call_can_name_a_parameter_in_another_way_than_its_function() {
    let kit = "func send(to port: Int, port to: Int) { port }\nsend(to: 1, port: 2)\n";
    with_table(table(), || {
        with_rules(swift, || {
            let now = Fixture::new(&[("kit.ts", kit)]).now();
            let uses = |quote, purpose| uses_of(&now, "kit.ts", kit, quote, purpose);
            assert_eq!(ask(&now, "kit.ts", kit, "send(|to: 1"), ["kit.ts:1:14 port"]);
            assert_eq!(uses("to |port:", Purpose::Read), ["kit.ts:1:41 port", "kit.ts:2:6 to"]);
            assert_eq!(uses("port |to:", Purpose::Read), ["kit.ts:2:13 port"]);
            // The call keeps its word when the function takes another one.
            assert_eq!(uses("to |port:", Purpose::Rename), ["kit.ts:1:41 port"]);
            // Nobody works out which of two equal labels is which.
            let twice = "func send(to port: Int, to last: Int) { port }\nsend(to: 1, to: 2)\n";
            let now = Fixture::new(&[("kit.ts", twice)]).now();
            for quote in ["send(|to: 1", "1, |to: 2"] {
                assert_eq!(ask(&now, "kit.ts", twice, quote), ["Unresolved(UnknownReceiver)"]);
            }
        })
    });
}

#[test]
fn twice_the_arguments_take_about_twice_the_work() {
    let many = |count: usize, each: &dyn Fn(usize) -> String| (0..count).map(each).collect::<Vec<_>>().join(", ");
    type Shape<'s> = (&'s str, &'s dyn Fn(usize) -> [String; 2]);
    let shapes: [Shape; 3] = [
        ("labels of one call", &|n| {
            [many(n, &|at| format!("p{at}")), format!("send({})", many(n, &|at| format!("p{at}=1")))]
        }),
        ("labels that one parameter collects", &|n| {
            ["p0, **rest".to_string(), format!("send({})", many(n, &|at| format!("p{at}=1")))]
        }),
        ("calls", &|n| ["p0, p1".to_string(), vec!["send(p0=1, p1=2)"; n].join("|")]),
    ];
    python(|| {
        for (name, shape) in shapes {
            let steps = [64, 128, 256].map(|size| {
                let [params, calls] = shape(size);
                let kit = format!("def send({params}):|>return 1");
                let project = engine(&[("kit.ts", &kit), ("job.ts", &format!("from kit import send|{calls}"))]);
                let now = project.now();
                let resolved = || now.results(super::support::file_id(&now, "job.ts")).unwrap().uses.len();
                counted(resolved).1.get(&Work::PartsCompared).copied().unwrap_or(0)
            });
            assert!(steps[0] > 0 && !grows_faster(steps), "{name}: {steps:?}");
        }
    });
}
