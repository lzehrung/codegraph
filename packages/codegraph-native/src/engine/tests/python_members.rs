//! What a name behind a dot means in Python, what a rename of it takes along, and that an update gives what a fresh build
//! gives.

use super::order::{code, engine};
use super::support::{ask, everything, uses_of};
use crate::engine::answers::Purpose;

/// A class in another file with one member of each kind.
const KIT: &str =
    "class Row:|>def save(self):|>>return 1|class Base:|>limit = 1|>note: str|>def __init__(self, row: Row):|\
>>self.row = row|>>self.rows: list[Row] = []|>>self.pairs: dict[str, Row] = {}|>>self.both: tuple[int, Row] = 1, row|\
>def run(self) -> \"Row\":|>>return self.row|>@property|>def one(self) -> Row:|>>return self.row|\
>@classmethod|>def make(cls, size):|>>return cls(size)|>def copy(self) -> Self:|>>return self";

/// What the name behind `|` means at the end of `job`, by its line in the kit.
fn meant(job: &str, quote: &str) -> String {
    let job = code(&format!(
        "from os import Outside, wrap; from typing import Optional, Union|from kit import Base, Row|{job}"
    ));
    let now = engine(&[("kit.py", KIT)]).edit("job.py", Some(&job));
    ask(&now, "job.py", &job, quote).join(", ")
}

#[test]
fn a_member_belongs_to_what_is_known_of_the_value() {
    let line = |at: u32, column: u32, name: &str| format!("kit.py:{at}:{column} {name}");
    let (save, row, limit) = (line(2, 9, "save"), line(8, 14, "row"), line(5, 5, "limit"));
    let (unknown, outside) = ("Unresolved(UnknownReceiver)".to_string(), "External".to_string());
    let cases = [
        // By a written type, by the class that code calls, and through both.
        ("def f(it: Base):|>it.row", ".|row", &row),
        ("def f(it: 'Optional[Base]' = None):|>it.row.save", ".|save", &save),
        ("it = Base(1)|it.run().save", ".|save", &save),
        ("def f(it: Base):|>it.row.save", ".|save", &save),
        ("def f(it: 'Base'):|>it.row.save", ".|save", &save),
        ("def f(it: Union[Base, None]):|>it.one.save", ".|save", &save),
        ("def f(it: Union[Base, Row]):|>it.one", ".|one", &unknown),
        // Nobody works out what a function gives that does not say so.
        ("Base.make(1).one", ".|one", &unknown),
        ("Base(1).copy().row", ".|row", &row),
        ("def f() -> Base: pass|f().row", ".|row", &row),
        ("it = Base|it.limit", ".|limit", &limit),
        // What a list, a map or a pair holds.
        ("for each in Base(1).rows:|>each.save", "each.|save", &save),
        ("[each.save for each in Base(1).rows]", "each.|save", &save),
        ("Base(1).rows[0].save", ".|save", &save),
        ("Base(1).pairs['a'].save", ".|save", &save),
        ("for key, each in Base(1).pairs.items():|>each.save", "each.|save", &save),
        ("Base(1).pairs.get('a').save", ".|save", &save),
        ("number, each = Base(1).both|each.save", "each.|save", &save),
        ("one, other = 1, Row()|other.save", "other.|save", &save),
        ("for at, each in enumerate(Base(1).rows):|>each.save", "each.|save", &save),
        // A class that extends it, also under another name and through `super()`.
        ("class Own(Base): pass|Own(1).row", ").|row", &row),
        ("Other = Base|class Own(Other): pass|Own.limit", "Own.|limit", &limit),
        ("class Own(Base):|>def go(self):|>>super().run().save", ").|save", &save),
        ("class Own(Base):|>def go(self):|>>def inner():|>>>self.row|", "self.|row", &row),
        // The first class with the name counts, and what a method gives a value counts besides.
        ("class Own(Base):|>row = 2|Own(1).row", ").|row", &format!("job.py:4:5 row + {row}")),
        ("class Own(Base):|>def run(self): pass|Own(1).run", ").|run", &"job.py:4:9 run".to_string()),
        // Nobody knows who has the name if an unknown class can have it before.
        ("class Own(wrap(Base)): pass|Own(1).row", ").|row", &unknown),
        ("class Own(Outside, Base): pass|Own(1).limit", ").|limit", &format!("one of {limit}")),
        ("class Own(Base, Outside): pass|Own(1).limit", ").|limit", &limit),
        ("class Own(Base, Outside): pass|Own(1).other", ").|other", &outside),
        (
            "try:|>from fast import Base|except ImportError: pass|class Own(Base): pass|Own(1).limit",
            ").|limit",
            &format!("{limit} + External"),
        ),
        ("def f(it):|>it.row", ".|row", &unknown),
        ("@wrap|def f() -> Base: pass|f().row", ".|row", &unknown),
        // `isinstance` can say more than the written type.
        ("def f(it: Base):|>if isinstance(it, Row):|>>it.save", ".|save", &unknown),
        ("Base(1).none", ".|none", &"Unresolved(NoSuchMember)".to_string()),
        ("Outside(1).save", ".|save", &outside),
        ("'text'.save", ".|save", &outside),
        // The name of the class around the code belongs to a private name.
        ("class Own:|>def __go(self): pass|>def go(self, it):|>>it.__go()", "it.|__go", &"job.py:4:9 __go".to_string()),
    ];
    let wrong = cases.iter().filter_map(|(job, quote, expected)| {
        let found = meant(job, quote);
        (found != **expected).then(|| format!("{job}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

/// The places that a rename of the first `name` in the program changes, by line, or what stands against it.
fn renamed(program: &str, quote: &str) -> String {
    let text = code(program);
    let now = engine(&[("job.py", program)]).now();
    let found = uses_of(&now, "job.py", &text, quote, Purpose::Rename);
    let line = |each: &String| match each.split_once(' ') {
        Some((kind, _)) if !kind.contains(':') => kind.to_string(),
        _ => each.split(':').nth(1).unwrap().to_string(),
    };
    found.iter().map(line).collect::<Vec<_>>().join(" ")
}

#[test]
fn a_new_name_reaches_every_class_that_shares_the_member() {
    let family =
        "class Top:|>def run(self): pass|class Own(Top):|>def run(self): pass|class Other:|>def run(self): pass|\
def f(top: Top, other: Other):|>top.run()|>other.run()";
    for class in ["class Top:", "class Own(Top):"] {
        assert_eq!(renamed(family, &format!("{class}\n    def |run")), "8");
    }
    assert_eq!(renamed(family, "class Other:\n    def |run"), "9");
    // The code of one base runs what the other one says, also behind further classes.
    let two = "class Base:|>def run(self): pass|class Mix:|>def run(self): pass|class Mid(Base): pass|class Own(Mix, Mid): pass|\
def f(base: Base, mix: Mix):|>base.run()|>mix.run()";
    for class in ["class Base:", "class Mix:"] {
        assert_eq!(renamed(two, &format!("{class}\n    def |run")), "8 9");
    }
    assert_eq!(renamed(&two.replace("Own(Mix, Mid)", "Own(Mid)"), "class Base:\n    def |run"), "8");
    let unknown = two.replace("Own(Mix, Mid)", "Own(make(), Mid)");
    assert!(renamed(&unknown, "class Base:\n    def |run").contains("Linked"));
    let outside = format!("from os import Thread|{}", two.replace("Own(Mix, Mid)", "Own(Thread, Mid)"));
    assert!(renamed(&outside, "class Base:\n    def |run").contains("Outside"));
    // Nobody knows which class such a base is, so it can be any one that has the member.
    let made =
        "class Base:|>def run(self): pass|>def go(self): self.run()|def make(): return Base|class Mid(make()): pass|\
class Own(Mid):|>def run(self): pass|class Free(Base):|>def stop(self): pass";
    assert!(renamed(made, "class Base:\n    def |run").contains("Linked"));
    assert!(renamed(made, "class Own(Mid):\n    def |run").contains("Linked"));
    assert_eq!(renamed(made, "def |stop"), "");
    // A value of any class can stand for a protocol that has the same members.
    let protocol =
        "class Runs(Protocol):|>def run(self): ...|class Own:|>def run(self): pass|def f(it: Runs):|>it.run()";
    let protocol = format!("from typing import Protocol|{protocol}");
    assert!(renamed(&protocol, "class Own:\n    def |run").contains("Alike"));
    assert!(renamed(&protocol, "class Runs(Protocol):\n    def |run").contains("Alike"));
    let value = protocol.replace("def run(self): ...", "run: int").replace("def run(self): pass", "run = 1");
    assert!(renamed(&value, "class Own:\n    |run").contains("Alike"));
    // A class from outside can have the name as well, and code can look for it by its text.
    let outside = "from os import Model|class Own(Model):|>def run(self): pass";
    assert!(renamed(outside, "def |run").contains("Outside"));
    let by_text = "class Own:|>def run(self): pass|getattr(Own(), 'run')()";
    assert_eq!(renamed(by_text, "def |run"), "Quoted");
    // Python itself calls it.
    assert!(renamed("class Own:|>def __len__(self): return 1", "def |__len__").contains("Fixed"));
    // Each class has private names of its own, unless other code spells the class into them.
    let private = "class Top:|>def __go(self): pass|class Own(Top):|>def __go(self): self.__go()";
    assert_eq!(renamed(private, "class Top:\n    def |__go"), "");
    assert!(renamed(&format!("{private}|Own()._Top__go()"), "class Top:\n    def |__go").contains("OpenUse"));
}

#[test]
fn a_label_names_what_creates_a_value() {
    let cases = [
        ("class Row:|>def __init__(self, size): pass|Row(size=1)", "job.py:4:24 size"),
        ("class Row:|>def __new__(cls, size): pass|Row(size=1)", "job.py:4:22 size"),
        ("@dataclass|class Row:|>size: int|>name: str = ''|Row(size=1)", "job.py:5:5 size"),
        ("class Row(NamedTuple):|>size: int|Row(size=1)", "job.py:4:5 size"),
        // Only `field(init=False)` and a variable of the class are no part of the call.
        ("@dataclass|class Row:|>size: ClassVar[int]|Row(size=1)", "Unresolved(NoSuchMember)"),
        // The fields of the class above come first, and nobody counts them.
        ("@dataclass|class Top:|>size: int|@dataclass|class Row(Top): pass|Row(size=1)", "one of job.py:5:5 size"),
        ("class Row: pass|Row(size=1)", "Unresolved(UnknownReceiver)"),
    ];
    for (program, expected) in cases {
        let text =
            code(&format!("from dataclasses import dataclass|from typing import NamedTuple, ClassVar|{program}"));
        let now = engine(&[("kit.py", KIT)]).edit("job.py", Some(&text));
        assert_eq!(ask(&now, "job.py", &text, "Row(|size=1").join(", "), expected, "{program}");
    }
}

/// A label can name a field of the value that a call copies.
#[test]
fn a_copy_with_another_value_names_a_field() {
    let field = "job.py:3:5 size";
    let cases = [
        ("from dataclasses import replace", "replace(row, size=1)", field),
        ("from dataclasses import replace as other", "other(row, size=1)", field),
        ("import dataclasses", "dataclasses.replace(row, size=1).size", field),
        ("import copy as tools", "tools.replace(row, size=1)", field),
        ("from attrs import evolve", "evolve(row, size=1)", field),
        ("import os", "row._replace(size=1)", field),
        // Nobody knows what another function does with a value, and one that gets none takes the label itself.
        ("from os import other", "other(row, size=1)", "Unresolved(UnknownReceiver)"),
        ("from os import replace", "replace('text', size=1)", "External"),
        ("import os", "'text'.replace('a', size=1)", "External"),
    ];
    for (import, call, expected) in cases {
        let text = code(&format!("{import}|class Row:|>size: int|def f(row: Row):|>{call}"));
        let now = engine(&[("kit.py", KIT)]).edit("job.py", Some(&text));
        let quote = if call.contains("(size") { "(|size=1" } else { ", |size=1" };
        assert_eq!(ask(&now, "job.py", &text, quote).join(", "), expected, "{call}");
    }
}

/// Each change of a class gives the answers of an engine that never saw another state.
#[test]
fn an_update_of_a_class_reaches_those_that_build_on_it() {
    let top = "class Top:|>limit = 1|>def run(self, size): pass";
    let files = [
        ("top.py", top),
        ("mid.py", "from top import Top|class Mid(Top):|>def __init__(self):|>>self.top = Top()"),
        ("job.py", "from mid import Mid|def f(it: Mid):|>it.run(size=1); it.limit; it.top.run(size=2); it.more"),
        (
            "own.py",
            "from mid import Mid|class Own(Mid):|>def go(self):|>>super().run(size=1); self.top.limit; self.more",
        ),
    ];
    let steps = [
        ("top.py", "class Top:|>limit = 1|>def run(self, depth): pass"),
        ("top.py", "class Top:|>limit = 1|>@property|>def run(self): pass"),
        ("top.py", "class Top:|>more = 1|>def run(self, size): pass"),
        ("mid.py", "from top import Top|class Mid(Top):|>top: Top"),
        ("mid.py", "from top import Top|class Mid(Top, make()):|>top: Top"),
        ("mid.py", "from top import Top|class Mid:|>top: Top"),
        ("mid.py", "from os import Top|class Mid(Top):|>top: Top"),
        ("mid.py", "from top import Top as Mid"),
        ("top.py", "Top = 1"),
        ("top.py", top),
    ];
    let mut project = engine(&files);
    for (path, text) in steps {
        let old = everything(&project.now());
        let now = project.edit(path, Some(&code(text)));
        assert_eq!(everything(&now), everything(&project.fresh()), "after {path} became {text}");
        assert_ne!(everything(&now), old, "{path} changes nothing: {text}");
    }
    for path in ["top.py", "mid.py"] {
        let now = project.edit(path, None);
        assert_eq!(everything(&now), everything(&project.fresh()), "without {path}");
    }
}
