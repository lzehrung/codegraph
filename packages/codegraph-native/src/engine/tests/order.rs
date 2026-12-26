//! What a name is in a language that can bind it again: whatever was bound last on some way to the place.

use super::fit::Project;
use super::growth::grows_faster;
use super::python::lower;
use super::stored::{kept, reopen};
use super::support::{everything, uses_of, Fixture};
use crate::engine::answers::Purpose;
use crate::engine::facts::testing::with_rules;
use crate::engine::facts::{self, Binder, Language, Lexical};
use crate::engine::generation::Generation;
use crate::engine::resolve::resolve_file;
use crate::engine::tables::{FileId, Reader};
use crate::engine::work::{counted, Work};

/// Python in one line: `|` ends a line, and each `>` indents it.
pub(super) fn code(short: &str) -> String {
    let line = |line: &str| {
        let text = line.trim_start_matches('>');
        "    ".repeat(line.len() - text.len()) + text + "\n"
    };
    short.split('|').map(line).collect()
}

/// The lines that bind the name in each `use(name)`, with a question mark if it can be something else as well, and `none`
/// if the file does not bind it there.
fn seen(source: &str) -> String {
    let facts = lower(source);
    let line = |binder: &Binder| {
        let place = match *binder {
            Binder::Decl(id) => facts.decls[id].span.start,
            Binder::Import(id) => facts.imports[id].place,
        };
        facts.lines.line_and_column(place).0.to_string()
    };
    let shown = |lexical: Lexical| match lexical {
        Lexical::Local(id) => line(&Binder::Decl(id)),
        Lexical::Import(id) => line(&Binder::Import(id)),
        Lexical::Among(id) => {
            let among = &facts.among[id];
            among.each.iter().map(line).collect::<Vec<_>>().join(" ") + if among.is_open { "?" } else { "" }
        }
        Lexical::Unsure => "?".to_string(),
        Lexical::Free => "none".to_string(),
    };
    let asked = source.match_indices("use(").map(|(at, call)| (at + call.len()) as u32);
    let asked = asked.filter_map(|at| facts.uses.iter().find(|(_, each)| each.span.start == at));
    asked.map(|(_, each)| shown(each.lexical)).collect::<Vec<_>>().join(", ")
}

/// Checked against the analysis of the Python judge, except where a set is open.
const PLACES: [(&str, &str); 57] = [
    // An import that both arms replace is gone. One that an arm leaves alone is not.
    ("import base as x|if c:|>import a as x|else:|>import b as x|use(x)", "3 5"),
    ("import base as x|if c:|>import a as x|use(x)", "1 3"),
    ("import base as x|if c:|>import a as x|>use(x)|elif d:|>use(x)|use(x)", "3, 1, 1 3"),
    ("import base as x|match c:|>case 1:|>>import a as x|>case _:|>>import b as x|use(x)", "4 6"),
    ("import base as x|match c:|>case 1:|>>import a as x|>case 2:|>>import b as x|use(x)", "1 4 6"),
    // An arm that leaves does not reach what follows.
    ("def f():|>import base as x|>if c:|>>import a as x|>>return 1|>else:|>>import b as x|>use(x)", "7"),
    ("def f():|>import base as x|>if c:|>>import a as x|>>raise e|>use(x)", "2"),
    // What a loop binds comes round to its start, unless it leaves first.
    ("import a as x|for i in y:|>use(x)|>import b as x|use(x)", "1 4, 1 4"),
    ("import a as x|while c:|>use(x)|>import b as x|>break|use(x)", "1, 1 4"),
    ("import a as x|while c:|>use(x)|>if d:|>>import b as x|>>continue|>import e as x|use(x)", "1 5 7, 1 5 7"),
    ("import a as x|while True:|>import b as x|>if c:|>>break|>import e as x|use(x)", "3"),
    ("import a as x|for i in y:|>if c:|>>import b as x|>>break|else:|>import e as x|use(x)", "7 4"),
    ("import a as x|while c:|>for i in y:|>>use(x)|>import b as x|use(x)", "1 5, 1 5"),
    ("import a as x|while c:|>while d:|>>use(x)|>>break|>del x|use(x)", "1, 1"),
    ("for i in y:|>class K:|>>use(x)|>>import a as x", "none"),
    ("for i in y:|>try:|>>class K:|>>>use(x)|>>>import a as x|>except E:|>>pass", "none"),
    // A handler sees whatever the body has bound before it stopped, and `else` only what the whole body has.
    ("import base as x|try:|>import a as x|>import b as x|except E:|>use(x)|else:|>use(x)|use(x)", "1 3 4, 4, 4 1 3"),
    ("try:|>import a as x|except E:|>import b as x|use(x)", "2 4"),
    ("def f():|>import base as x|>try:|>>if c:|>>>import a as x|>>>raise e|>except E:|>>use(x)", "2 5"),
    ("import a as x|with suppress(E):|>import b as x|use(x)", "3 1"),
    ("with y as x:|>use(x)", "1"),
    // The last part also runs after a mistake, which is not told apart. A variable stays one thing.
    ("import a as x|try:|>import b as x|finally:|>use(x)|use(x)", "3?, 3?"),
    ("def f():|>try:|>>import a as x|>>return 1|>finally:|>>use(x)", "3"),
    ("for i in y:|>try:|>>x = 1|>finally:|>>use(x)", "3"),
    ("for i in y:|>try:|>>import a as x|>finally:|>>use(x)|>>import b as x", "3?"),
    ("import a as x|try:|>del x|finally:|>use(x)", "1"),
    ("import a as x|import b as x|try:|>del x|finally:|>use(x)", "?"),
    ("import a as x|try:|>c|except E:|>import b as x|else:|>import e as x|finally:|>use(x)", "7 5?"),
    ("x = 1|try:|>x = 2|finally:|>use(x)|use(x)", "1, 1"),
    ("def f():|>x = 1|>try:|>>return 2|>finally:|>>use(x)", "2"),
    // The names of a class are for its own body. For one that it has not bound yet it asks the file.
    ("from a import x|class K:|>from b import x|>def f(self):|>>use(x)|>use(x)", "1, 3"),
    ("from a import x|class K:|>x = use(x)|>use(x)", "1, 3"),
    ("from a import x|class K:|>if c:|>>from b import x|>use(x)", "4?"),
    ("from a import x|class K:|>try:|>>from b import x|>finally:|>>use(x)", "4?"),
    ("import a as x|def f(x):|>class K:|>>use(x)|>>import b as x", "1"),
    ("from a import x|class K:|>from b import x|>class L:|>>use(x)", "1"),
    ("from a import x|class K:|>from b import x|>y = [use(x) for z in w]", "1"),
    // A function sees what holds when the code around it has run. Nobody proves that it did not run before.
    ("import a as x|import b as x|def f():|>use(x)", "2"),
    ("import a as x|def f():|>use(x)|import b as x", "4?"),
    ("while c:|>import a as x|>import b as x|>def f():|>>use(x)", "3?"),
    ("x = 1|import a as x|def f():|>use(x)|x = 2|import b as x", "6?"),
    ("x = 1|g = lambda: use(x)|x = 2", "1"),
    // It has its own names from its first line on.
    ("import a as x|def f():|>use(x)|>import b as x", "4"),
    ("import a as x|def f():|>use(x)|>import b as x|>import e as x", "?"),
    ("import a as x|def f():|>del x|>use(x)", "?"),
    ("import a as x|def f():|>global x|>import b as x|use(x)", "1?"),
    ("import a as x|def f():|>global x|>import b as x|def g():|>use(x)", "1 4"),
    ("x = 1|def f():|>x = 2|>def g():|>>global x|>>use(x)", "1"),
    ("x = 1|def f():|>global x|>x = 2|>use(x)|use(x)", "1, 1"),
    // What a block binds holds in all of it, and nowhere else.
    ("import a as x|y = [use(x) for x in z]|use(x)", "2, 1"),
    // Plain writes make one variable, and the right side comes first.
    ("if c:|>x = 1|else:|>x = 2|use(x)", "2"),
    ("import a as x|x = use(x)|use(x)", "1, 2"),
    ("import a as x|x = 1|use(x)|import b as x|x = 2|use(x)", "2, 2"),
    // Code that never runs binds nothing, and nothing in it is certain. A function in it is like any other.
    ("def f():|>import a as x|>return 1|>import b as x|>use(x)", "2?"),
    ("def f():|>import a as x|>def g():|>>use(x)|>return g|>import b as x", "2"),
    ("def f():|>return 1|>def g():|>>import a as x|>>import b as x|>>use(x)", "5"),
    // A word that no rule reads could bind the name.
    ("import a as x|y = f'{x}'|use(x)", "1?"),
];

#[test]
fn a_name_is_what_was_bound_last_on_some_way_to_it() {
    let wrong = PLACES.iter().filter_map(|(short, expected)| {
        let own = seen(&code(short));
        (own != *expected).then(|| format!("{short}\n  {own}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

#[test]
fn what_nobody_counts_any_more_is_open() {
    let arms = |count: usize| (0..count).map(|at| format!("if c{at}:|>import m{at} as x|")).collect::<String>();
    assert_eq!(seen(&code(&(arms(8) + "use(x)"))), "2 4 6 8 10 12 14 16");
    assert_eq!(seen(&code(&(arms(9) + "use(x)"))), "2 4 6 8 10 12 14 16?");
    let jumps = |count: usize| {
        let each = (0..count).map(|at| format!(">if c{at}:|>>x = {at}|>>break|"));
        format!("import a as x|while c:|{}>import b as x|use(x)", each.collect::<String>())
    };
    assert_eq!(seen(&code(&jumps(8))), "1 27 4");
    assert_eq!(seen(&code(&jumps(9))), "1 30 4?");
}

fn project(files: &[(&'static str, &str)]) -> Project {
    Project::new(files.iter().map(|(path, short)| (*path, lower(&code(short)))).collect())
}

const REPO: &str = "class Repo:|>def save(self):|>>return 1";
const SEND: &str = "def send(port):|>return port";
const KIT: &str = "from a import Repo|box = Repo()|box.save()|from b import Repo|Repo().save()";

#[test]
fn a_value_keeps_the_binding_that_its_name_had_when_it_was_made() {
    let users = [("/box.ts", "from kit import box|box.save()"), ("/last.ts", "from kit import Repo|Repo().save()")];
    let kit = [("/a.ts", REPO), ("/b.ts", REPO), ("/c.ts", REPO), ("/kit.ts", KIT)];
    let mut project = project(&[&kit[..], &users].concat());
    let targets = |project: &Project| [3, 4, 5].map(|file| project.targets(file, "save"));
    let expected = |first: &str| {
        let (first, second) = (format!("/{first}.ts:2"), "/b.ts:2".to_string());
        [vec![(3, first.clone()), (5, second.clone())], vec![(2, first)], vec![(2, second)]]
    };
    assert_eq!(targets(&project), expected("a"));
    let reads = |project: &Project, file: u32| {
        resolve_file(FileId(file), project.facts_of(file), Reader::new(&project.tables, project)).reads.keys
    };
    let (of_box, of_last) = (reads(&project, 4), reads(&project, 5));
    // Whoever asks for the value hears of the import, and whoever only asks for the name does not.
    let changed = project.put("/kit.ts", lower(&code(&KIT.replace("from a", "from c"))));
    assert!(of_box.iter().any(|key| changed.contains(key)));
    assert!(!of_last.iter().any(|key| changed.contains(key)));
    assert_eq!(targets(&project), expected("c"));
}

#[test]
fn a_member_is_looked_up_in_each_module_that_a_name_can_be() {
    let modules = [("/base.ts", SEND), ("/a.ts", SEND), ("/b.ts", SEND)];
    let sends = |job: &str| {
        let line = job.split('|').count() as u32;
        let found = project(&[&modules[..], &[("/job.ts", job)]].concat()).targets(3, "send");
        found.into_iter().find(|(at, _)| *at == line).unwrap().1
    };
    let arms = "def job(c):|>import base as codec|>if c:|>>import a as codec|>else:|>>import b as codec|>codec.send(1)";
    assert_eq!(sends(arms), "/a.ts:1 + /b.ts:1");
    let swapped =
        arms.replace("import a", "import _").replace("import b as", "import a as").replace("import _", "import b");
    assert_eq!(sends(&swapped), "/b.ts:1 + /a.ts:1");
    assert_eq!(sends("import base as codec|if c:|>import a as codec|codec.send(1)"), "/base.ts:1 + /a.ts:1");
    // The name itself stands for one of two modules, which no answer can say yet.
    let codec = project(&[&modules[..], &[("/job.ts", arms)]].concat()).targets(3, "codec");
    assert_eq!(codec.last().unwrap().1, "Ambiguous(SeveralMembers)");
    // Whatever is unknown counts more than something outside the project.
    assert_eq!(sends("if c:|>from os import send|else:|>from a import send|send(1)"), "/a.ts:1 + External");
    assert_eq!(sends("if c:|>from os import send|else:|>from gone import send|send(1)"), "Unresolved(MissingModule)");
    let elsewhere = "import a as codec|def f():|>global codec|>import b as codec|codec.send(1)";
    assert_eq!(sends(elsewhere), "/a.ts:1 + Unresolved(UnknownReceiver)");
    // One of them can be a module that nobody finds.
    assert_eq!(
        sends("import a as codec|if c:|>import gone as codec|codec.send(1)"),
        "/a.ts:1 + Unresolved(UnknownReceiver)"
    );
    // The method sees the import of the file and not the one of its class.
    assert_eq!(sends("from a import send|class Box:|>from b import send|>def run(self):|>>send(1)"), "/a.ts:1");
}

#[test]
fn a_variable_that_both_arms_write_is_one_declaration() {
    let project = project(&[("/a.ts", "def job(c):|>if c:|>>port = 1|>else:|>>port = 2|>return port")]);
    assert_eq!(project.targets(0, "port"), [3, 5, 6].map(|line| (line, "/a.ts:3".to_string())));
}

#[test]
fn a_set_names_the_declarations_inside_a_function() {
    let job = "def job(c):|>def run():|>>return 1|>if c:|>>run = 2|>return run";
    assert_eq!(project(&[("/a.ts", job)]).targets(0, "run").last().unwrap().1, "/a.ts:2 + /a.ts:5");
}

#[test]
fn others_find_what_a_name_is_when_the_file_has_run() {
    let from_kit = |kit: &str, name: &str| {
        let user = format!("from kit import {name}|{name}");
        let files = [("/a.ts", REPO), ("/b.ts", REPO), ("/kit.ts", kit), ("/user.ts", &user)];
        project(&files).targets(3, name).last().unwrap().1.clone()
    };
    assert_eq!(from_kit("def run():|>return 1|def run():|>return 2", "run"), "/kit.ts:3");
    assert_eq!(from_kit("from a import Repo|from b import Repo", "Repo"), "/b.ts:1");
    assert_eq!(from_kit("from a import Repo|def Repo():|>return 1", "Repo"), "/kit.ts:2");
    // No file can name one of several to another yet, so none of them is claimed.
    let arms = [
        "if c:|>from a import Repo|else:|>from b import Repo",
        "if c:|>from a import Repo|else:|>def Repo():|>>return 1",
    ];
    for kit in arms.into_iter().chain(["if c:|>def Repo():|>>return 1|else:|>def Repo():|>>return 2"]) {
        let found = from_kit(kit, "Repo");
        assert!(found.starts_with("Ambiguous") || found.starts_with("Unresolved"), "{kit}: {found}");
    }
}

const JOB: &str =
    "def job(c):|>import base as codec|>if c:|>>import a as codec|>else:|>>import b as codec|>codec.send(1)";

/// A project in this language that the whole engine reads.
pub(super) fn engine(files: &[(&str, &str)]) -> Fixture {
    let files: Vec<_> = files.iter().map(|(path, short)| (*path, code(short))).collect();
    Fixture::new(&files.iter().map(|(path, text)| (*path, text.as_str())).collect::<Vec<_>>())
}

#[test]
fn a_use_stands_in_the_list_of_each_binding_and_no_rename_of_one_is_safe() {
    with_rules(lower, || {
        let modules = ["base.ts", "a.ts", "b.ts", "c.ts"].map(|path| (path, SEND));
        let mut project = engine(&[&modules[..], &[("job.ts", JOB)]].concat());
        let uses = |now: &Generation, path, purpose| uses_of(now, path, &code(SEND), "def |send", purpose);
        let (now, site) = (project.now(), "job.ts:7:11 send".to_string());
        // Both arms replace `base`, so its list is empty and complete.
        for (path, expected) in [("base.ts", vec![]), ("a.ts", vec![site.clone()]), ("b.ts", vec![site.clone()])] {
            assert_eq!(uses(&now, path, Purpose::Read), expected, "{path}");
            let obstacle = expected.iter().map(|site| format!("SharedToken {site}"));
            let renamed: Vec<_> = expected.iter().cloned().chain(obstacle).collect();
            assert_eq!(uses(&now, path, Purpose::Rename), renamed, "{path}");
        }
        // Two imports of one function can give it two names.
        let twice = "def job(c):|>if c:|>>from a import send|>else:|>>from a import send as send|>send(1)";
        let renamed = uses(&project.edit("job.ts", Some(&code(twice))), "a.ts", Purpose::Rename);
        assert!(renamed.contains(&"SharedToken job.ts:6:5 send".to_string()), "{renamed:?}");
        // Another import in one arm moves the use to another list, for a fresh engine and for one with a store as well.
        let now = project.edit("job.ts", Some(&code(&JOB.replace("import b", "import c"))));
        assert_eq!(uses(&now, "b.ts", Purpose::Read), [""; 0]);
        assert_eq!(uses(&now, "c.ts", Purpose::Read), [site]);
        assert_eq!(everything(&now), everything(&project.fresh()));
        let (reopened, stale) = reopen(&project, &kept(&now));
        assert!(stale.is_empty());
        assert_eq!(everything(&reopened), everything(&now));
    });
}

#[test]
fn a_name_that_can_be_something_else_leaves_other_lists_open() {
    with_rules(lower, || {
        // `run` means the function below. Nobody proves that it is not called before.
        let job = "from a import send|def run():|>return send(1)|def send(deep):|>return 2";
        let inner = format!("def job():|>{}", job.replace('|', "|>"));
        for (job, import, site) in [(job, "1:15", "3:12"), (&inner, "2:19", "4:16")] {
            let project = engine(&[("a.ts", SEND), ("job.ts", job)]);
            let uses = |path, short, purpose| uses_of(&project.now(), path, &code(short), "def |send", purpose);
            let (import, site) = (format!("job.ts:{import} send"), format!("job.ts:{site} send"));
            assert_eq!(uses("a.ts", SEND, Purpose::Read), [import, format!("OpenUse(SeveralMembers) {site}")]);
            assert_eq!(uses("job.ts", job, Purpose::Read), [site.clone()]);
            assert_eq!(uses("job.ts", job, Purpose::Rename), [site.clone(), format!("SharedToken {site}")]);
        }
        // If `go` fails, the function is still in force in the end.
        let job = "def job():|>try:|>>def send(one):|>>>return 1|>>go()|>>from a import send|>finally:|>>send(3)";
        let now = engine(&[("a.ts", SEND), ("job.ts", job)]).now();
        let uses = uses_of(&now, "job.ts", &code(job), "def |send", Purpose::Read);
        assert_eq!(uses, ["OpenUse(SeveralMembers) job.ts:8:9 send"]);
    });
}

#[test]
fn twice_the_code_takes_about_twice_the_work() {
    let many = |count: usize, each: &dyn Fn(usize) -> String| (0..count).map(each).collect::<String>();
    type Shape<'s> = (&'s str, &'s dyn Fn(usize) -> String);
    let shapes: [Shape; 8] = [
        ("if", &|n| many(n, &|at| format!("if c:|>import m{at} as x|use(x)|"))),
        ("if and else", &|n| many(n, &|at| format!("if c:|>import a{at} as x|else:|>import b{at} as x|use(x)|"))),
        ("elif", &|n| {
            "if c:|>import a as x|".to_string() + &many(n, &|at| format!("elif c{at}:|>import m{at} as x|")) + "use(x)"
        }),
        ("loops", &|n| many(n, &|at| format!("for i in y:|>use(x)|>if c:|>>import m{at} as x|>>break|"))),
        ("jumps out of one loop", &|n| {
            "while c:|".to_string() + &many(n, &|at| format!(">x{at} = 1|>if c:|>>break|")) + ">use(x)"
        }),
        ("handlers", &|n| many(n, &|at| format!("try:|>import m{at} as x|except E:|>use(x)|"))),
        ("functions", &|n| many(n, &|at| format!("import m{at} as x|def f{at}():|>use(x)|"))),
        ("functions that bind a name of the file", &|n| {
            "x = 1|".to_string() + &many(n, &|at| format!("def f{at}():|>global x|>import m{at} as x|use(x)|"))
        }),
    ];
    for (name, shape) in shapes {
        let steps = [64, 128, 256].map(|size| {
            let source = code(shape(size).trim_end_matches('|'));
            counted(|| lower(&source)).1.get(&Work::PartsCompared).copied().unwrap_or(0)
        });
        assert!(!grows_faster(steps), "{name}: {steps:?}");
    }
}

/// Nothing outside of such a language changes: the facts keep no set, and every binding stands alone.
#[test]
fn a_language_that_binds_a_name_once_has_no_sets() {
    let source = "let x = 1; if (x) { x = 2 }\nfunction f() { return x }\n";
    let facts = facts::lower(Language::TypeScript, source).0;
    assert!(facts.among.iter().next().is_none());
    assert!(facts.uses.iter().all(|(_, each)| !matches!(each.lexical, Lexical::Among(_))));
}
