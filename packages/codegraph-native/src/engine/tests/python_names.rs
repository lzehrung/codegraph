//! What names and imports mean in Python projects, and that an update gives what a fresh build gives.

use super::support::{ask, declared_in, everything, listed_as, uses_of, Fixture};
use crate::engine::answers::{rename_references, Purpose};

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
}

#[test]
fn the_last_import_of_all_names_that_brings_one_counts() {
    let kit = [
        ("a.py", "def run(): pass\ndef _own(): pass\ndef both(): pass\n"),
        ("b.py", "__all__ = [\"both\", \"_own\"]\ndef run(): pass\ndef _own(): pass\ndef both(): pass\n"),
        ("c.py", "__all__ = [name for name in dir()]\ndef both(): pass\n"),
    ];
    let at = |user: &str, name: &str| meant(&kit, &format!("{user}\n{name}\n"), &format!("\n|{name}\n"));
    assert_eq!(at("from b import *\nfrom a import *", "both"), "a.py:3:5 both");
    assert_eq!(at("from a import *\nfrom b import *", "both"), "b.py:4:5 both");
    // The list leaves one out, and takes a private one along.
    assert_eq!(at("from a import *\nfrom b import *", "run"), "a.py:1:5 run");
    assert_eq!(at("from b import *", "_own"), "b.py:3:5 _own");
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

/// Each change of the files gives the answers of an engine that never saw another state.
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
}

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
    let mut project = Fixture::new(&files);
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
