//! What names and imports mean in Python projects, and that an update gives what a fresh build gives.

use super::support::{ask, declared_in, everything, listed_as, uses_of, Fixture};
use crate::engine::answers::{graph, rename_references, EdgeLabel, Extent, Purpose};

const RUN: &str = "def run(): pass\n";

/// What the name at `quote` in `app/user.py` means in a project with these files besides.
fn meant(files: &[(&str, &str)], user: &str, quote: &str) -> String {
    let files: Vec<_> = files.iter().copied().chain([("app/user.py", user), ("app/__init__.py", "")]).collect();
    ask(&Fixture::new(&files).now(), "app/user.py", user, quote).join(", ")
}

#[test]
fn a_dotted_name_leads_through_packages() {
    let at = |from: &str, files: &[(&str, &str)]| {
        meant(files, &format!("from {from} import run\nrun()\n"), "|run()").replace(":1:5 run", "")
    };
    let kit = [("kit/__init__.py", ""), ("kit/tools.py", RUN)];
    assert_eq!(at("kit.tools", &kit), "kit/tools.py");
    // A folder without `__init__.py` is a package too, as long as nothing else has the name.
    assert_eq!(at("kit.tools", &kit[1..]), "kit/tools.py");
    assert_eq!(at("kit", &[("kit.py", RUN), ("kit/tools.py", "")]), "kit.py");
    assert_eq!(at("kit", &[("kit.py", ""), ("kit/__init__.py", RUN)]), "kit/__init__.py");
    // A stub stands for the code that it describes only where that code is missing.
    assert_eq!(at("kit", &[("kit.pyi", RUN), ("kit.py", RUN)]), "kit.py");
    assert_eq!(at("kit", &[("kit.pyi", RUN)]), "kit.pyi");
    assert_eq!(at(".near", &[("app/near.py", RUN), ("near.py", RUN)]), "app/near.py");
    assert_eq!(at("near", &[("app/near.py", RUN), ("near.py", RUN)]), "near.py");
    assert_eq!(at("..far.near", &[("far/near.py", RUN)]), "far/near.py");
    assert_eq!(at("kit.none", &kit), "Unresolved(MissingModule)");
    assert_eq!(at("other", &kit), "External");
}

#[test]
fn a_path_can_start_in_several_folders() {
    let at = |from: &str, files: &[(&str, &str)]| {
        meant(files, &format!("from {from} import run\nrun()\n"), "|run()").replace(":1:5 run", "")
    };
    let kit = ("src/kit/__init__.py", RUN);
    assert_eq!(at("kit", &[kit]), "src/kit/__init__.py");
    let deep = ("python/kit/__init__.py", RUN);
    // Another program can start there, so the name is not one from outside.
    assert_eq!(at("kit", &[deep]), "Unresolved(MissingModule)");
    let project = |text| [("pyproject.toml", text), deep];
    // TypeScript reads the manifest, and gives one folder in each line.
    assert_eq!(at("kit", &project(".\npython")), "python/kit/__init__.py");
    assert_eq!(at("kit", &project(".\nsrc")), "Unresolved(MissingModule)");
    // Python takes its own `json` from the folders that it searches first, and nobody knows whether this one is among them.
    assert_eq!(at("json", &[("src/json.py", RUN)]), "Unresolved(MissingModule)");
    assert_eq!(at("json", &[("json.py", RUN)]), "json.py");
    assert_eq!(at("json", &[]), "External");
}

#[test]
fn an_import_binds_what_the_name_is_when_the_module_has_run() {
    let kit = "from .tools import run as start\nfrom . import tools as kept\nimport os\nsize = 1\n";
    let files = [("kit/__init__.py", kit), ("kit/tools.py", RUN), ("kit/size.py", ""), ("kit/deep/low.py", RUN)];
    let at = |user: &str, quote: &str| meant(&files, user, quote);
    assert_eq!(at("from kit import start\nstart()\n", "|start()"), "kit/tools.py:1:5 run");
    assert_eq!(at("from kit import kept\nkept.run()\n", ".|run"), "kit/tools.py:1:5 run");
    // The package has a variable of its own under the name of a module.
    assert_eq!(at("from kit import size\nsize\n", "\n|size"), "kit/__init__.py:4:1 size");
    assert_eq!(at("from kit import deep\ndeep.low.run()\n", ".|run"), "kit/deep/low.py:1:5 run");
    assert_eq!(at("import kit.deep.low\nkit.deep.low.run()\n", ".|run"), "kit/deep/low.py:1:5 run");
    assert_eq!(at("import kit.deep.low as low\nlow.run()\n", ".|run"), "kit/deep/low.py:1:5 run");
    assert_eq!(at("import kit.tools\nkit.start()\n", ".|start"), "kit/tools.py:1:5 run");
    assert_eq!(at("import kit\nkit.os.path\n", ".|path"), "External");
    assert_eq!(at("import kit\nkit.none\n", ".|none"), "Unresolved(NoSuchMember)");
    // `import kit.size` gives the package another value under the name, and so does `from kit import size` without one.
    assert_eq!(at("import kit.size\nkit.size\n", "\nkit.|size"), "kit/__init__.py:4:1 size + module kit/size.py");
    let maybe = [("kit/__init__.py", "if c:\n    deep = 1\n"), ("kit/deep.py", "")];
    let found = meant(&maybe, "from kit import deep\ndeep\n", "\n|deep");
    assert_eq!(found, "kit/__init__.py:2:5 deep + module kit/deep.py");
    // The package itself takes the module, whatever else it calls so.
    let text = "try:\n    from . import fast\nexcept ImportError:\n    fast = None\nelse:\n    fast.run()\n";
    let now = Fixture::new(&[("kit/__init__.py", text), ("kit/fast.py", RUN)]).now();
    assert_eq!(ask(&now, "kit/__init__.py", text, "fast.|run"), ["kit/fast.py:1:5 run"]);
    assert_eq!(ask(&now, "kit/__init__.py", text, "import |fast"), ["module kit/fast.py"]);
    // What one of our modules hands on is still what it was.
    assert_eq!(at("from kit import os as own\nown.getcwd().size\n", ".|size"), "External");
}

#[test]
fn the_last_import_of_all_names_that_brings_one_counts() {
    let kit = [
        ("a.py", "def run(): pass\ndef _own(): pass\ndef both(): pass\n"),
        ("b.py", "__all__ = [\"both\", \"_own\"]\ndef run(): pass\ndef _own(): pass\ndef both(): pass\n"),
        ("c.py", "__all__ = [name for name in dir()]\ndef both(): pass\n"),
        ("d.py", "__all__ = [\"both\"]\n__all__.remove(\"both\")\ndef both(): pass\n"),
    ];
    let at = |user: &str, name: &str| meant(&kit, &format!("{user}\n{name}\n"), &format!("\n|{name}\n"));
    assert_eq!(at("from b import *\nfrom a import *", "both"), "a.py:3:5 both");
    assert_eq!(at("from a import *\nfrom b import *", "both"), "b.py:4:5 both");
    // One from a package that nobody has read can have the name as well.
    assert_eq!(at("from a import *\nfrom lib import *", "run"), "one of a.py:1:5 run");
    assert_eq!(at("from lib import *\nfrom a import *", "run"), "a.py:1:5 run");
    // The list leaves one out, and takes a private one along.
    assert_eq!(at("from a import *\nfrom b import *", "run"), "a.py:1:5 run");
    assert_eq!(at("from b import *", "_own"), "b.py:3:5 _own");
    assert_eq!(at("from d import *", "both"), "one of d.py:3:5 both");
    assert_eq!(at("from a import *\nfrom d import *", "both"), "a.py:3:5 both + one of d.py:3:5 both");
    assert_eq!(at("from a import *", "_own"), "External");
    assert_eq!(at("def run(): pass\nfrom a import *", "run"), "a.py:1:5 run");
    assert_eq!(at("from a import *\ndef run(): pass", "run"), "app/user.py:2:5 run");
    // A private name counts only if a list has it, whatever stood for it before.
    assert_eq!(at("def _own(): pass\nfrom a import *", "_own"), "app/user.py:1:5 _own");
    assert_eq!(at("def _own(): pass\nfrom b import *", "_own"), "b.py:3:5 _own");
    assert_eq!(at("from a import both as _own\nfrom b import *\nfrom a import *", "_own"), "b.py:3:5 _own");
    // Each of them runs in some program.
    let either = "if there:\n    from a import *\nelse:\n    from b import *";
    assert_eq!(at(either, "both"), "b.py:4:5 both + a.py:3:5 both");
    assert_eq!(at(&format!("from b import *\n{either}"), "_own"), "b.py:3:5 _own");
    // Code works out the list, so the name can come from there.
    assert_eq!(at("from c import *", "both"), "one of c.py:2:5 both");
    assert_eq!(at("from a import *", "len"), "External");
}

#[test]
fn a_try_and_a_check_for_types_bind_what_either_way_has() {
    let kit = [("fast.py", RUN), ("slow.py", RUN)];
    let both = "try:\n    from fast import run\nexcept ImportError:\n    from slow import run\nrun()\n";
    assert_eq!(meant(&kit, both, "|run()"), "fast.py:1:5 run + slow.py:1:5 run");
    let typed =
        "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from fast import run\ndef use(it: \"run\"): pass\n";
    assert_eq!(meant(&kit, typed, "\"|run"), "fast.py:1:5 run");
}

/// A string can be a type wherever something takes types, and is a value everywhere else.
#[test]
fn a_type_between_quotes_is_a_use() {
    let kit = "from typing import Callable, Dict, cast\nclass Row: pass\n";
    let uses = |text: &str| {
        let text = format!("{kit}{text}\n");
        let now = Fixture::new(&[("kit.py", &text)]).now();
        uses_of(&now, "kit.py", &text, "class |Row", Purpose::Read)
    };
    let one = |column: usize| vec![format!("kit.py:3:{column} Row")];
    assert_eq!(uses("def f(it: \"list[Row]\"): pass"), one(17));
    assert_eq!(uses("Handler = Callable[[\"Row\"], None]"), one(22));
    assert_eq!(uses("rows = cast(\"Row\", None)"), one(14));
    assert_eq!(uses("rows = {}[\"Row\"]; Dict = 1; print(\"Row\")"), Vec::<String>::new());
    assert_eq!(uses("def f(it: \"Row Row\"): pass").len(), 2);
}

/// Two spellings that Python takes for one name.
#[test]
fn a_name_has_one_spelling() {
    let kit = [("kit.py", "def caf\u{e9}(): pass\n")];
    let user = "from kit import cafe\u{301}\ncafe\u{301}()\n";
    assert_eq!(meant(&kit, user, "\n|cafe"), "kit.py:1:5 caf\u{e9}");
}

#[test]
fn a_list_says_what_can_still_use_the_name() {
    let kit = "def run(): pass\n\ndef stop(): pass\n\ndef Later(): pass\n";
    let user = "from kit import run, stop as end\nimport kit\nkit.run()\nit.run()\nend()\nvalue: \"Later\" = getattr(kit, end)\n";
    let files = [("kit.py", kit), ("user.py", user), ("star.py", "from kit import *\nrun()\n")];
    let now = Fixture::new(&files).now();
    let uses = |name: &str| uses_of(&now, "kit.py", kit, name, Purpose::Read);
    let sites = ["star.py:2:1 run", "user.py:1:17 run", "user.py:3:5 run"];
    assert_eq!(uses("def |run"), sites);
    assert_eq!(uses("def |stop"), ["user.py:1:22 stop", "user.py:1:30 end", "user.py:5:1 end", "user.py:6:31 end"]);
    // An import in the body of a class makes a member of the name.
    let boxed = "class Box:\n    from kit import run\n    def all(self): self.run()\n";
    let held = Fixture::new(&[files[0], ("box.py", boxed)]).now();
    let listed = uses_of(&held, "kit.py", kit, "def |run", Purpose::Read);
    assert_eq!(listed, ["box.py:2:21 run", "OpenUse(NoSuchMember) box.py:3:25 run"]);
    // Code that has the module as a value can take each of its names.
    let against = uses_of(&now, "kit.py", kit, "def |stop", Purpose::Rename);
    assert_eq!(against, ["user.py:1:22 stop", "HandedOn user.py:6:26 kit"]);
}

/// A type checker reads only the stub, so a new name for one of the two alone breaks whoever imports it.
#[test]
fn a_name_in_a_stub_and_in_its_source_is_one() {
    let source = "class Box:\n    def run(self): pass\ndef go(): pass\ndef own(): pass\n";
    let stub = "class Box:\n    def run(self) -> None: ...\ndef go() -> None: ...\n";
    let now = Fixture::new(&[("kit.py", source), ("kit.pyi", stub)]).now();
    for (path, text, quote, is_refused) in [
        ("kit.py", source, "|go", true),
        ("kit.pyi", stub, "|go", true),
        ("kit.py", source, "def |run", true),
        ("kit.py", source, "|own", false),
    ] {
        let found = rename_references(&now, declared_in(&now, path, text, quote), "fresh", 1);
        let found = listed_as(&now, &found);
        assert_eq!(found.iter().any(|line| line.starts_with("Linked")), is_refused, "{path} {quote} {found:?}");
    }
    // One of the two can also have the name from a third module.
    let own = "def go(): pass\n";
    for (kit, stub, path, is_refused) in [
        (own, "from far import go as go\n", "kit.py", true),
        (own, "from far import *\n", "kit.py", true),
        (own, "from far import other\n", "kit.py", false),
        (own, "from far import go\n", "far.py", true),
        (own, "from far import go as go\n", "far.py", true),
        (own, "from far import go as run\n", "far.py", false),
        ("from far import go\n", "from far import go\n", "far.py", false),
    ] {
        let now = Fixture::new(&[("kit.py", kit), ("kit.pyi", stub), ("far.py", own)]).now();
        let found = listed_as(&now, &rename_references(&now, declared_in(&now, path, own, "|go"), "fresh", 1));
        let has_doubt = found.iter().any(|line| line.starts_with("Linked"));
        assert_eq!(has_doubt, is_refused, "{kit}{stub}{path} {found:?}");
    }
}

/// The other places that a rename changes, or `refused`. The first `|` in the files marks the declaration.
fn renamed(files: &[(&str, &str)]) -> String {
    let (path, marked) = files.iter().find(|(_, text)| text.contains('|')).unwrap();
    let plain: Vec<_> = files.iter().map(|(path, text)| (*path, text.replacen('|', "", 1))).collect();
    let plain: Vec<_> = plain.iter().map(|(path, text)| (*path, &**text)).collect();
    let line = marked.lines().find(|line| line.contains('|')).unwrap();
    let text = marked.replacen('|', "", 1);
    let found = uses_of(&Fixture::new(&plain).now(), path, &text, line, Purpose::Rename);
    let is_doubt = |line: &String| line.split(' ').next().is_some_and(|word| !word.contains(':'));
    if found.iter().any(is_doubt) {
        return "refused".into();
    }
    let places = found.iter().map(|line| line.rsplit_once(' ').unwrap().0.rsplit_once(':').unwrap().0);
    places.collect::<Vec<_>>().join(" ")
}

#[test]
fn a_module_of_a_package_competes_with_what_the_package_binds() {
    let hit = ("pkg/child.py", "def |hit(): pass\n");
    let user = |text| ("user.py", text);
    let cases: [(&[(&str, &str)], &str); 8] = [
        // The import gives `child` a new value.
        (&[hit, ("pkg/__init__.py", "def child(): pass\nfrom .child import hit\nchild.hit()\n")], "refused"),
        (&[hit, ("pkg/__init__.py", "from .child import hit\nif c:\n    child = 2\nchild.hit()\n")], "refused"),
        // `child` is the module if there is no other one.
        (
            &[
                hit,
                ("pkg/__init__.py", "from .child import hit\ntry:\n    import other as child\nexcept E:\n    pass\n"),
                user("import pkg\npkg.child.hit()\n"),
            ],
            "refused",
        ),
        (&[hit, ("pkg/__init__.py", "from .child import hit\n"), user("from pkg import *\nchild.hit()\n")], "refused"),
        // The usual forms are certain.
        (
            &[hit, ("pkg/__init__.py", "from .child import hit\n"), user("import pkg.child\npkg.child.hit()\n")],
            "pkg/__init__.py:1 user.py:2",
        ),
        (&[hit, ("pkg/__init__.py", "from .child import hit as child\nchild()\n")], "pkg/__init__.py:1"),
        // A star before the use gives the name, and one behind it does not.
        (&[("kit.py", "def |open(): pass\n"), user("from kit import *\nopen()\n")], "user.py:2"),
        (&[("kit.py", "def |open(): pass\n"), user("open()\nfrom kit import *\n")], "refused"),
    ];
    for (files, expected) in cases {
        assert_eq!(renamed(files), expected, "{files:?}");
    }
}

#[test]
fn a_package_does_not_pass_on_the_list_of_another() {
    let inner = ("pkg/inner.py", "__all__ = ['run', '_hidden']\ndef run(): pass\n_hidden = 1\n");
    let files = [("pkg/__init__.py", "from .inner import *\n"), inner];
    assert_eq!(meant(&files, "from pkg import *\nrun()\n", "|run()"), "pkg/inner.py:2:5 run");
}

#[test]
fn a_name_belongs_to_the_scope_that_python_gives_it() {
    let cases = [
        // `:=` in what a parameter is set to writes the variable around.
        ("|size = 0\ndef f():\n    global size\n    def g(a=(size := 1)): pass\n", "a.py:3 a.py:4"),
        // A type can name a class that the body declares later, and no variable.
        ("class A:\n    def f(self, a: 'Row'): pass\n    class |Row: pass\n", "a.py:2"),
        ("class |Row: pass\nclass A:\n    def f(self, a: Row): pass\n    Row = 1\n", "a.py:3"),
        // What a parameter is set to does not see the type parameters.
        ("class |T: pass\ndef f[T](a: T, b=T): pass\n", "a.py:2"),
        ("class |T: pass\ndef f[T](a: T): pass\n", ""),
        // Only the `super` of the language leads to the classes above.
        ("class A:\n    def |go(self): pass\nclass B(A):\n    def f(self): super().go()\n", "a.py:4"),
        ("class A:\n    def |go(self): pass\nclass B(A):\n    def f(self, super): super().go()\n", "refused"),
        (
            "from k import super\nclass A:\n    def |go(self): pass\nclass B(A):\n    def f(self): super().go()\n",
            "refused",
        ),
    ];
    for (text, expected) in cases {
        assert_eq!(renamed(&[("a.py", text)]), expected, "{text}");
    }
}

/// A text can name something with what it stands in, and a class alone.
#[test]
fn a_text_that_spells_the_way_to_a_name_keeps_it() {
    let own = "__all__ = ['Row']\nclass Row:\n    def save(self): pass\ndef go(): pass\n";
    for (user, quote, is_refused) in [
        ("patch('shop.kit.Row.save')", "def |save", true),
        ("patch('shop.kit.Row.save')", "|Row:", true),
        ("patch('shop.kit.Row.save')", "|go", false),
        ("patch('kit.go')", "|go", true),
        ("run('kit:go')", "|go", true),
        ("ForeignKey('shop.Row')", "|Row:", true),
        ("ForeignKey('Row')", "|Row:", true),
        ("patch('other.go')", "|go", false),
        ("print('go')", "|go", false),
        ("print('kit. go')", "|go", false),
    ] {
        let now = Fixture::new(&[("shop/kit.py", own), ("app.py", user)]).now();
        let target = declared_in(&now, "shop/kit.py", own, quote);
        let found = listed_as(&now, &rename_references(&now, target, "fresh", 1));
        assert_eq!(found.iter().any(|line| line.starts_with("Quoted")), is_refused, "{user} {quote} {found:?}");
    }
}

/// The fields of a text to format are attributes and entries, and variables where code hands those on by their names.
#[test]
fn a_field_of_a_text_keeps_the_name_of_what_it_shows() {
    let own = "class Row:\n    def __init__(self, size): self.size = size\n";
    let member = |text: &str| (format!("{own}{text}\n"), "self.|size", true);
    let free = |text: &str| (format!("{own}{text}\n"), "self.|size", false);
    let local =
        |text: &str, is_refused| (format!("def f(it):\n    size = it\n    return {text}\n"), "|size =", is_refused);
    let cases = [
        member("'{0.size}'.format(it)"),
        member("'{.size!r:>9}'.format(it)"),
        member("'a {it.rows[0].size:>{wide}} b'.format(it=it)"),
        member("'{size}'.format(**vars(it))"),
        member("'{0[size]}\\n'.format(vars(it))"),
        member("'%(size)s and %(more)s' % vars(it)"),
        free("'{ size: 1 }'"),
        free("'{\"size\": 1}'"),
        free("'size {0} %s (size)'.format(it)"),
        local("'{size}'.format(**locals())", true),
        local("'%(size)s' % vars()", true),
        local("locals()['size']", true),
        local("'{size}'.format(size=size)", false),
        local("'{size}', 'size'", false),
        local("'{size}'.format(**vars(it))", false),
        local("'{size}'\ndef g(): return locals()", false),
    ];
    for (text, quote, is_refused) in cases {
        let now = Fixture::new(&[("a.py", &text)]).now();
        let found = listed_as(&now, &rename_references(&now, declared_in(&now, "a.py", &text, quote), "fresh", 1));
        assert_eq!(found.iter().any(|line| line.starts_with("Quoted")), is_refused, "{text} {found:?}");
    }
}

/// `def __getattr__(name)` at the top of a module can give each name that the module lacks.
#[test]
fn a_module_that_works_its_names_out_can_give_anything() {
    let lazy = ("lazy.py", "def __getattr__(name): return names[name]\n");
    assert_eq!(meant(&[lazy], "from lazy import Row\nRow().save\n", ".|save"), "Unresolved(UnknownReceiver)");
}

/// The order of two imports of all names decides whose name others get.
#[test]
fn a_new_name_does_not_hide_that_of_another_import_of_all_names() {
    let own = "def go(): pass\n";
    for (kit, is_refused) in [("from far import *\nfrom own import *\n", true), ("from own import *\n", false)] {
        let far = "def fresh(): pass\n";
        let files = [("own.py", own), ("far.py", far), ("kit.py", kit), ("app.py", "import kit\nkit.fresh()\n")];
        let now = Fixture::new(&files).now();
        let found = listed_as(&now, &rename_references(&now, declared_in(&now, "own.py", own, "|go"), "fresh", 1));
        assert_eq!(found.iter().any(|line| line.starts_with("Exported")), is_refused, "{kit} {found:?}");
    }
}

/// The texts of a `Literal` are values and say nothing about a function of the name.
#[test]
fn a_text_that_is_a_value_in_a_type_is_no_use() {
    let own = "def go(): pass\n";
    for user in ["Kind = Literal['go']", "def f(it: Literal['go']): pass", "Size = Annotated[int, 'go']"] {
        let now = Fixture::new(&[("kit.py", own), ("app.py", &format!("from typing import *\n{user}\n"))]).now();
        assert_eq!(uses_of(&now, "kit.py", own, "|go", Purpose::Read), [""; 0], "{user}");
    }
}

/// Whoever loads a module by its name can have any of them.
#[test]
fn a_module_that_code_loads_by_its_name_keeps_its_names() {
    let (own, load) = ("def go(): pass\n", "from importlib import import_module\n");
    for (user, is_refused) in [
        ("import_module('kit').go()\n", true),
        ("it = import_module(name)\nit.go()\n", true),
        ("getattr(import_module(name), 'go')()\n", true),
        ("import_module('kit').stop()\n", false),
        ("import kit\nkit.go()\n", false),
    ] {
        let user = format!("{load}{user}");
        let now = Fixture::new(&[("kit.py", own), ("app.py", &user)]).now();
        let found = listed_as(&now, &rename_references(&now, declared_in(&now, "kit.py", own, "|go"), "fresh", 1));
        let has_doubt = found.iter().any(|line| line.starts_with(char::is_uppercase));
        assert_eq!(has_doubt, is_refused, "{user} {found:?}");
    }
}

/// Each change of the files gives the answers of an engine that never saw another state.
#[test]
fn an_update_gives_what_a_fresh_build_gives() {
    let files = [
        ("pyproject.toml", ".\npython"),
        ("python/kit/__init__.py", "from .tools import *\nfrom .tools import run as start\n"),
        ("python/kit/tools.py", "__all__ = [\"run\"]\ndef run(): pass\ndef stop(): pass\n"),
        ("python/kit/plain/low.py", RUN),
        ("app/user.py", "import kit.plain.low\nfrom kit import run, start, stop\nfrom kit import *\nrun(); start(); stop()\nkit.plain.low.run()\n"),
        ("app/near.py", "from . import user\nfrom user import run\nuser.run()\nrun()\n"),
        ("main.py", "from app.near import run\nfrom helper import run as other\nrun(); other()\n"),
    ];
    let steps: [(&str, Option<&str>); 13] = [
        ("python/kit/tools.py", Some("__all__ = [\"run\", \"stop\"]\ndef run(): pass\ndef stop(): pass\n")),
        ("python/kit/tools.py", Some("# moved\ndef run(): pass\ndef stop(): pass\n")),
        ("python/kit/run.py", Some(RUN)),
        ("python/kit/__init__.py", Some("")),
        ("python/kit/__init__.py", None),
        ("python/kit/__init__.py", Some("def __getattr__(name): pass\n")),
        ("python/kit/plain/__init__.py", Some("low = 1\n")),
        ("python/kit/plain/__init__.py", None),
        ("pyproject.toml", None),
        ("pyproject.toml", Some(".\npython")),
        ("app/__init__.py", Some("")),
        ("helper.py", Some("from kit.tools import run\n")),
        ("kit.py", Some(RUN)),
    ];
    // No file stays open, so each question reads what it needs from the bytes that an update has left.
    let mut project = Fixture::with_room(&files, false, 0);
    assert_eq!(everything(&project.now()), everything(&Fixture::new(&files).now()));
    for (path, text) in steps {
        let old = everything(&project.now());
        let now = project.edit(path, text);
        assert_eq!(everything(&now), everything(&project.fresh()), "after {path} became {text:?}");
        assert_ne!(everything(&now), old, "{path} changes nothing");
    }
    for (from, to) in
        [("python/kit/tools.py", "python/kit/tool.py"), ("helper.py", "app/helper.py"), ("app/near.py", "near.py")]
    {
        let now = project.rename(from, to);
        assert_eq!(everything(&now), everything(&project.fresh()), "after {from} became {to}");
    }
}

/// Each signature leads to the function with a body, and one call of it is one edge.
#[test]
fn a_call_of_an_overloaded_function_is_one_call() {
    let kit = "from typing import overload\n@overload\ndef load(at: int) -> int: ...\n@overload\n\
        def load(at: str) -> str: ...\ndef load(at): return at\n";
    let user = "from kit import load\ndef run(): return load(1)\n";
    let now = Fixture::new(&[("kit.py", kit), ("user.py", user)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let calls = graph.edges.iter().filter(|edge| edge.label == EdgeLabel::Calls);
    let called: Vec<_> = calls.map(|edge| edge.to.get(&now).unwrap().span.start as usize).collect();
    assert_eq!(called, [kit.rfind("load").unwrap()]);
}
