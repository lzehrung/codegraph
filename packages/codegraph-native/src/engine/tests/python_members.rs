//! What a name behind a dot means in Python, what a rename of it takes along, and that an update gives what a fresh build
//! gives.

use super::order::{code, engine};
use super::support::{ask, declared_in, everything, listed_as, uses_of, Fixture};
use crate::engine::answers::{rename_references, Purpose};
use crate::engine::resolve::MAX_GIVERS;

#[test]
fn two_dictionary_assignments_keep_the_builtin_type() {
    let source = "d = {}\nd = {}\nd.update(value=1)";
    let now = Fixture::new(&[("main.py", source)]).now();
    assert_eq!(ask(&now, "main.py", source, "d.|update"), ["External"]);
}

/// A class in another file with one member of each kind.
const KIT: &str =
    "class Row:|>def save(self):|>>return 1|class Base:|>limit = 1|>note: str|>def __init__(self, row: Row):|\
>>self.row: Row = row|>>self.rows: list[Row] = []|>>self.pairs: dict[str, Row] = {}|>>self.both: tuple[int, Row] = 1, row|\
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
        ("Alias: TypeAlias = Row|def f(it: Alias):|>it.save", ".|save", &save),
        ("Alias: TypeAlias = 'Row'|def f(it: Alias):|>it.save", ".|save", &save),
        ("async def f(it: Awaitable[Row]):|>(await it).save", ".|save", &save),
        ("cast(Row, it).save", ".|save", &save),
        ("try: pass|except Row as it:|>it.save", ".|save", &save),
        ("class Low(Row): pass|try: pass|except (Row, Low) as it:|>it.save", ".|save", &unknown),
        ("cast('Row', it).save", ".|save", &save),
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

/// What a value is at first says nothing about what the program makes of it.
#[test]
fn a_value_has_no_type_that_the_program_can_change() {
    let save = "kit.py:2:9 save";
    let unknown = "Unresolved(UnknownReceiver)";
    let two = "class Row2:|>def save(self): pass";
    let cases = [
        // Code can add to a list or a map from wherever it likes, unless a type says what it holds.
        ("rows = [Row()]|rows[0].save".to_string(), unknown.to_string()),
        ("rows = {'a': Row()}|rows['a'].save".to_string(), unknown.to_string()),
        ("rows = sorted([Row()])|rows.pop().save".to_string(), unknown.to_string()),
        ("rows = []|list(rows)[0].save".to_string(), unknown.to_string()),
        ("both = 1, [Row()]|both[1][0].save".to_string(), unknown.to_string()),
        ("def f(rows: list):|>rows[0].save".to_string(), unknown.to_string()),
        ("def f(rows: 'Queue[Row]'):|>rows.get().save".to_string(), unknown.to_string()),
        ("rows = Queue()|rows.get().save".to_string(), unknown.to_string()),
        ("rows: 'list[Row]' = []|rows[0].save".to_string(), save.to_string()),
        ("[Row()][0].save".to_string(), save.to_string()),
        ("both = Row(), 1|both[0].save".to_string(), save.to_string()),
        // Nothing holds a program to a written type, so a value of another class counts.
        (format!("{two}|def f(it: Row):|>it = Row2()|>it.save"), "job.py:4:9 save".to_string()),
        (format!("{two}|def f(it: Row):|>it = Row()|>it.save"), save.to_string()),
        (format!("{two}|def f(it: 'Optional[Row]'):|>it = it or Row()|>it.save"), save.to_string()),
        // The value that stands in for a missing one.
        (format!("{two}|{{'a': Row()}}.get('b', Row2()).save"), unknown.to_string()),
        (format!("{two}|next(iter([Row()]), Row2()).save"), unknown.to_string()),
        ("{'a': Row()}.get('a').save".to_string(), save.to_string()),
        ("{'a': Row()}.get(*some).save".to_string(), unknown.to_string()),
        ("getattr(Row(), 'one', Row()).save".to_string(), unknown.to_string()),
        // Whoever gets the container can add to it: a copy, a part of another value, or what a call hands back.
        ("rows = [Row()].copy()|rows[0].save".to_string(), unknown.to_string()),
        ("rows = [Row()][:]|rows[0].save".to_string(), unknown.to_string()),
        ("rows = {}.setdefault('a', [Row()])|rows[0].save".to_string(), unknown.to_string()),
        ("rows = (1, [Row()])[1]|rows[0].save".to_string(), unknown.to_string()),
        ("for rows in [[Row()]]:|>rows[0].save".to_string(), unknown.to_string()),
        ("rows = (lambda: [Row()])()|rows[0].save".to_string(), unknown.to_string()),
        ("type(Row())().save".to_string(), save.to_string()),
        ("type('New', (Row2,), {})().save".to_string(), unknown.to_string()),
        ("rows = type([Row()])(others)|rows[0].save".to_string(), unknown.to_string()),
        // A class says what its operators give.
        ("(-Row()).save".to_string(), unknown.to_string()),
        ("(Row() == 1).save".to_string(), unknown.to_string()),
        ("('a' + Row()).save".to_string(), unknown.to_string()),
        ("it = Row()|it += 1|it.save".to_string(), unknown.to_string()),
        ("(Row() is None).save".to_string(), unknown.to_string()),
        ("Base(1).row.save".to_string(), save.to_string()),
        ("class Own:|>mine: Row = Row()|Own.mine.save".to_string(), save.to_string()),
        // For the variable of a module, there has to be code that does so.
        ("mine = Row()|def g(it): it.other = Base(1)|mine.save".to_string(), save.to_string()),
        ("mine = Row()|def g(it): it.mine = Base(1)|mine.save".to_string(), unknown.to_string()),
        ("mine = Row()|def g(it): it.mine += 1|mine.save".to_string(), unknown.to_string()),
        ("mine = Row()|def g(it): [0 for it.mine in others]|mine.save".to_string(), unknown.to_string()),
        ("mine = Row()|def g(it): it.mine = None|mine.save".to_string(), save.to_string()),
        // `self: T` is a value of the class all the same.
        ("T = TypeVar('T')|class Own(Row):|>def go(self: T) -> T:|>>self.save".to_string(), save.to_string()),
        ("T = TypeVar('T')|class Own(Row):|>def go(self: T) -> T: pass|Own().go().save".to_string(), save.to_string()),
        (
            "T = TypeVar('T')|class Own(Row):|>def go(self, it: T) -> T: pass|Own().go(1).save".to_string(),
            unknown.to_string(),
        ),
        // A decorator can give another class.
        ("@wrap|class Own(Row): pass|Own().save".to_string(), unknown.to_string()),
        ("@wrap|class Own(Row):|>def go(self): self.save".to_string(), save.to_string()),
        ("@final|class Own(Row): pass|Own().save".to_string(), save.to_string()),
    ];
    let wrong = cases.iter().filter_map(|(job, expected)| {
        let found = meant(job, ".|save");
        (found != *expected).then(|| format!("{job}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

/// Without a written type, an attribute has the one of its values if all code that can give it one is known and agrees.
#[test]
fn an_attribute_has_the_type_on_which_its_values_agree() {
    let own = "class Row2:|>def save(self): pass|class Own:|>def __init__(self, row: Row): self.mine = row|";
    let save = "kit.py:2:9 save";
    let (unknown, open) = ("Unresolved(UnknownReceiver)", "kit.py:2:9 save + Unresolved(UnknownReceiver)");
    let cases = [
        ("Own(1).mine.save", save),
        ("class Low(Own):|>def go(self): self.mine.save", save),
        // Its own class, or one above or below it, gives it another value. Any other class is none of its business.
        (">def set(self): self.mine = Row2()|Own(1).mine.save", unknown),
        (">def set(self): self.mine = None|Own(1).mine.save", save),
        (">def set(self): self.mine = 1|Own(1).mine.save", unknown),
        (">def set(self): self.mine += 1|Own(1).mine.save", unknown),
        (">def set(self): Own.mine = Row2()|Own(1).mine.save", unknown),
        (">mine = None|Own(1).mine.save", save),
        ("class Low(Own):|>def set(self): self.mine = Row2()|Own(1).mine.save", unknown),
        ("class Low(Own):|>def set(self): self.mine = Row2()|Low(1).mine.save", unknown),
        ("class Low(Own):|>def set(self): self.mine = Row()|Own(1).mine.save", save),
        ("class Low(Own):|>mine = Row2()|Own(1).mine.save", unknown),
        ("class Low(Own):|>@property|>def mine(self): return Row2()|Own(1).mine.save", unknown),
        ("class Mid(Own): pass|class Low(Mid):|>def set(self): self.mine = Row2()|Own(1).mine.save", unknown),
        ("class Low(wrap(Own)):|>def set(self): self.mine = Row2()|Own(1).mine.save", unknown),
        ("class Low(Outside):|>def set(self): self.mine = Row2()|Own(1).mine.save", open),
        ("from .missing import Lost|class Low(Lost):|>def set(self): self.mine = Row2()|Own(1).mine.save", unknown),
        ("class Other(Base):|>def set(self): self.mine = Row2()|Own(1).mine.save", save),
        ("class Other:|>def set(self): self.mine = Row2()|Own(1).mine.save", save),
        // One class can extend both, and only then does the code of one reach the values of the other.
        ("class Mix:|>def set(self): self.mine = Row2()|class Low(Mix, Own): pass|Own(1).mine.save", unknown),
        (
            "class Mix:|>def set(self): self.mine = Row2()|Alias = Mix|class Low(Alias, Own): pass|Own(1).mine.save",
            unknown,
        ),
        ("class Mix:|>def set(self): self.mine = Row()|class Low(Mix, Own): pass|Own(1).mine.save", save),
        ("class Mix:|>def set(self): self.mine = Row2()|class Low(Own): pass|Own(1).mine.save", save),
        ("class Low(Outside):|>def set(self): self.mine = Row()|Own(1).mine.save", save),
        // Nobody knows which object some other code has.
        ("def set(it): it.mine = Row()|Own(1).mine.save", unknown),
        ("def set(it): it.mine = None|Own(1).mine.save", save),
        ("def set(it): it.mine = 'x,y'|Own(1).mine.save", unknown),
        ("def set(it): it.mine = None if flag else None|Own(1).mine.save", save),
        ("def set(it): del it.mine|Own(1).mine.save", unknown),
        ("def set(it):|>for it.mine in others: pass|Own(1).mine.save", unknown),
        ("def set(it): it.other, it.mine = others|Own(1).mine.save", unknown),
        ("def set(it): setattr(it, 'mine', Row2())|Own(1).mine.save", unknown),
        ("def set(it): object.__setattr__(it, 'mine', Row2())|Own(1).mine.save", unknown),
        // It can be this attribute if some string has its name, and always if the class does so itself.
        ("def set(it, name): setattr(it, name, Row2())|set(own, 'mine')|Own(1).mine.save", unknown),
        ("def set(it, name): setattr(it, name, Row2())|Own(1).mine.save", save),
        ("def set(it): vars(it).update(mine=Row2())|Own(1).mine.save", unknown),
        (">def set(self, name): setattr(self, name, Row2())|Own(1).mine.save", unknown),
        // Nobody knows the class itself.
        ("class Low(wrap(Own)):|>def go(self): self.mine.save", unknown),
        ("@wrap|class Low:|>def go(self):|>>self.one = Row()|>>self.one.save", unknown),
        // One from outside, which it extends, can set it as well.
        ("class Low(Outside):|>def go(self):|>>self.one = Row()|>>self.one.save", open),
        ("class Low(Outside):|>def go(self):|>>self.one: Row = Row()|>>self.one.save", save),
    ];
    let wrong = cases.iter().filter_map(|(more, expected)| {
        let found = meant(&format!("{own}{more}"), ".|save");
        (found != *expected).then(|| format!("{more}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

#[test]
fn a_single_reaching_python_write_supplies_the_receiver() {
    let kit = code("class A:|>def go(self): pass|class B:|>def go(self): pass");
    let first = "kit.py:2:9 go";
    let next = "kit.py:4:9 go";
    let unknown = "Unresolved(UnknownReceiver)";
    for (body, wanted) in [
        ("def f(x):|>x = B()|>x.|go()", next),
        ("def f(x: A):|>x.|go()|>x = B()", first),
        ("def f(x: A):|>x = B()|>x.|go()", next),
        ("x = A()|x.|go()|x = B()", first),
        ("x = A()|x = B()|x.|go()", next),
        ("def f():|>x = A()|>x.|go()|>x = B()", first),
        ("def f():|>x = A()|>x, unused = B(), 0|>x.|go()", next),
        ("def f():|>x = A()|>(x := B())|>x.|go()", next),
        ("def f(flag):|>x = A()|>if flag: x = B()|>x.|go()", unknown),
        ("def f(seq):|>x = A()|>for _ in seq: x = B()|>x.|go()", unknown),
        ("def f(flag):|>x = A()|>try:|>>if flag: raise ValueError()|>>x = B()|>finally: x.|go()", unknown),
        ("def f():|>x = A()|>def inner(): return x.go()|>x = B()|>x.|go()", unknown),
        ("def f():|>x = A()|>locals()|>x = B()|>x.|go()", unknown),
        ("def f():|>def mid():|>>def inner():|>>>nonlocal x|>>>x = A()|>>inner()|>x = A()|>x = B()|>mid()|>x.|go()", unknown),
        ("x = A()|x = B()|def later(): x.|go()", unknown),
    ] {
        let (before, after) = body.split_once(".|go").unwrap();
        let snippet = code(&format!("from kit import A, B|{before}.go{after}"));
        let fixture = Fixture::new(&[("kit.py", &kit), ("job.py", &snippet)]);
        let at = format!("{}.|go", code(before).trim_end());
        assert_eq!(ask(&fixture.now(), "job.py", &snippet, &at), [wanted], "{body}");
    }
}

/// `None` alone says that somebody else gives a value to the attribute, or to the variable of a module.
#[test]
fn what_is_only_none_has_the_type_that_somebody_gives_it() {
    let two = "class Row2:|>def save(self): pass|";
    let (save, unknown) = ("kit.py:2:9 save", "Unresolved(UnknownReceiver)");
    let cases = [
        ("Own().mine.save", unknown),
        ("def set(it): it.mine = Row()|Own().mine.save", unknown),
        ("own = Own()|own.mine = Row()|own.mine.save", unknown),
        ("class Other:|>mine = Row()|Own().mine.save", unknown),
        // Its own class, or one above or below it, does.
        (">def set(self): self.mine = Row()|Own().mine.save", save),
        ("class Low(Own):|>def set(self): self.mine = Row()|Own().mine.save", save),
        ("class Low(Own):|>mine = Row()|Own().mine.save", save),
        ("class Low(Own):|>mine = Row()|def set(it): it.mine = None|Own().mine.save", save),
        ("class Low(Own):|>mine = Row()|def set(it): it.mine = Row()|Own().mine.save", unknown),
        ("class Low(Own):|>mine = Row()|class Low2(Own):|>mine = Row2()|Own().mine.save", unknown),
        ("class Low(Own):|>mine = 1|class Low2(Own):|>mine = Row()|Own().mine.save", unknown),
    ];
    for own in ["class Own:|>def __init__(self): self.mine = None|", "class Own:|>mine = None|"] {
        for (more, expected) in cases {
            assert_eq!(meant(&format!("{two}{own}{more}"), "mine.|save"), expected, "{own}{more}");
        }
    }
    let written = "class Own:|>def __init__(self):|>>self.mine: 'Row | None' = None|Own().mine.save";
    assert_eq!(meant(written, "mine.|save"), save);
    let modules = [
        ("mine = None|def go(): mine.save", unknown),
        ("mine = None|def set(it):|>global mine|>mine = it|def go(): mine.save", unknown),
        ("mine = None|def set():|>global mine|>mine = Row()|def go(): mine.save", save),
        // One that may be missing has nothing in its place.
        (
            "try:|>from kit import Row as mine|except ImportError:|>mine = None|def go(): mine.save",
            "kit.py:2:9 save + External",
        ),
        // Nobody else can write a variable of a function.
        ("def go():|>mine = None|>mine.save", "External"),
    ];
    for (text, expected) in modules {
        assert_eq!(meant(text, "mine.|save"), expected, "{text}");
    }
}

/// Some classes, and some other code, set attributes by names that stand nowhere, or decide themselves what one gives.
#[test]
fn an_attribute_that_code_sets_by_its_name_has_no_type() {
    let own = "class Row2:|>def save(self): pass|class Own:|>def __init__(self): self.mine = Row()|";
    let (save, unknown) = ("kit.py:2:9 save", "Unresolved(UnknownReceiver)");
    let after = "|Own().mine.save";
    let of_own = [
        "def set(self, more): self.__dict__.update(more)",
        "def set(self, more): self.__dict__ = more",
        "def set(self, name): vars(self)[name] = Row2()",
        "def set(self, name): super().__setattr__(name, Row2())",
        "def set(self, name): partial(setattr, self)(name, Row2())",
        "def set(self, name):|>>put = setattr|>>put(self, name, Row2())",
        "def __setattr__(self, name, value): pass",
        "def __getattribute__(self, name): return Row2()",
        "def __init_subclass__(cls, **more): pass",
        "mine = Field()",
    ];
    let field = "class Field:|>def __get__(self, it, kind): return Row2()|";
    for line in of_own {
        assert_eq!(meant(&format!("{field}{own}>{line}{after}"), ".|save"), unknown, "{line}");
        // The code of a class below runs on the same values, and so does that of another base beside it.
        let below = format!("{field}{own}class Low(Own):|>{line}{after}");
        assert_eq!(meant(&below, ".|save"), unknown, "{line}");
        let beside = format!("{field}{own}class Mix:|>{line}|class Low(Mix, Own): pass{after}");
        assert_eq!(meant(&beside, ".|save"), unknown, "{line}");
        let apart = format!("{field}{own}class Mix:|>{line}|class Low(Mix): pass{after}");
        assert_eq!(meant(&apart, ".|save"), save, "{line}");
    }
    let by_others = [
        ("setattr(Own(), name, 1)", unknown),
        ("Own().__dict__[name] = 1", unknown),
        ("def set(it: Own, name): setattr(it, name, 1)", unknown),
        ("def set(it: Row2, name): setattr(it, name, 1)", save),
        // Of something unknown, only a name that stands somewhere says what it can be.
        ("def set(it, name): setattr(it, name, 1)", save),
        ("def set(it, name): setattr(it, name, 1)|set(1, 'mine')", unknown),
        ("def set(it, **more): vars(it).update(more)|set(1, mine=1)", unknown),
        ("def show(it): return it.__dict__.items()|show(mine=1)", save),
    ];
    for (line, expected) in by_others {
        assert_eq!(meant(&format!("{own}{line}{after}"), ".|save"), expected, "{line}");
    }
    // What a class says about its copies holds for the copies.
    let copied = |hook: &str| {
        meant(&format!("from copy import copy|{own}>def {hook}(self): return {{}}|copy(Own()).mine.save"), ".|save")
    };
    assert_eq!([copied("__copy__"), copied("__getstate__"), copied("other")], [unknown, unknown, save]);
    // The new name would not reach what sets it.
    let set = |line: &str| renamed(&format!("class Own:|>def __init__(self): self.mine = 1|{line}"), "self.|mine");
    assert!(set(">def set(self, more): self.__dict__.update(more)").contains("Quoted"));
    assert_eq!(set(">def show(self): return self.mine"), "3");
}

/// A label in a call of something unknown can name a parameter only if the function can be called like that.
/// The package itself is not the project's, but what it has or gives can be.
#[test]
fn a_package_that_nobody_has_read_can_give_what_is_ours() {
    let (unknown, outside) = ("Unresolved(UnknownReceiver)", "External");
    let cases = [
        ("lib.save", outside),
        ("lib.run().save", unknown),
        ("lib.session.get(Row, 1).save", unknown),
        ("lib.store.pop().save", unknown),
        ("lib.Store().save", outside),
        ("lib.Store().get('a').save", unknown),
        ("with lib.Store() as it:|>it.save", outside),
        ("for it in lib.Store():|>it.save", unknown),
        ("def f(it: lib.Store):|>it.save", outside),
        ("def f(it: lib.Store):|>it.near.save", unknown),
        ("from lib import Store|Store.save", outside),
        ("from lib import current|current.save", unknown),
        ("def f():|>from lib import current|>current.save", unknown),
        ("from lib import *|opened().save", unknown),
        // Python itself keeps nothing, except where it gives what a text or a name stands for.
        ("import re|re.match('a', 'b').save", outside),
        ("import os|os.environ.get('a').save", outside),
        ("import pickle|pickle.loads(text).save", unknown),
        ("eval('Row()').save", unknown),
        ("it: Row = lib.session.get(Row, 1)|it.save", "kit.py:2:9 save"),
        ("open(path).save", outside),
        ("class Own(lib.Base[str, Row]): pass|Own().save", outside),
        ("from queue import Queue|def f(it: Queue):|>it.save", outside),
        ("from queue import Queue|def f(it: Queue):|>it.get().save", unknown),
    ];
    let wrong = cases.iter().filter_map(|(job, expected)| {
        let found = meant(&format!("import lib|{job}"), ".|save");
        (found != *expected).then(|| format!("{job}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

#[test]
fn a_label_counts_for_functions_that_can_have_the_name() {
    let doubts = |kit: &str, call: &str| {
        let (kit, user) = (code(kit), code(&format!("import kit|def f(it):|>{call}")));
        let now = engine(&[("kit.py", &kit), ("user.py", &user)]).now();
        let found = uses_of(&now, "kit.py", &kit, "def send(|size", Purpose::Read);
        found.iter().any(|line| line.starts_with("OpenUse"))
    };
    let send = "def send(size): return size";
    for (call, expected) in [
        ("it.send(size=1)", true),
        ("it.other(size=1)", false),
        ("it[0](size=1)", false),
        ("getattr(it, 'other')(size=1)", false),
        ("getattr(it, 'send')(size=1)", true),
    ] {
        assert_eq!(doubts(&format!("{send}|send(1)"), call), expected, "{call}");
    }
    // As a value, the function can have any name.
    for (more, expected) in [
        ("other = send", true),
        ("on(send)", true),
        ("def made(): return send", true),
        ("class Box: other = send", true),
        ("kept = [send]", true),
        ("names = ['send']", true),
        ("class Box:|>def send(self): pass|def go(box: Box): return box.send", false),
        ("def go(box): return box.send", true),
        ("send(1)|send(size=2)", false),
        ("__all__ = ['send']", false),
        ("def go(it: send): pass", false),
    ] {
        assert_eq!(doubts(&format!("{send}|{more}"), "it.other(size=1)"), expected, "{more}");
    }
    let user = |line: &str| format!("{line}|def f(it): it.other(size=1)");
    for (line, expected) in [("from kit import send", false), ("from kit import send as other", true)] {
        let (kit, user) = (code(send), code(&user(line)));
        let now = engine(&[("kit.py", &kit), ("user.py", &user)]).now();
        let found = uses_of(&now, "kit.py", &kit, "def send(|size", Purpose::Read);
        assert_eq!(found.iter().any(|line| line.starts_with("OpenUse")), expected, "{line}");
    }
    // An attribute can be the one of a class from outside, and no parameter.
    let kit = code(
        "from os import Outside|def send(size): return size|class Box(Outside):|>def __init__(self): self.size = 1",
    );
    let now = engine(&[("kit.py", &kit)]).now();
    assert_eq!(uses_of(&now, "kit.py", &kit, "def send(|size", Purpose::Read), ["kit.py:2:24 size"]);
    // A decorator gets the function, and code can call a class under each name that holds it or one of its values.
    let decorated = code("@keep|def send(size): pass");
    let created = code("class Own:|>def __init__(self, size): pass");
    for (kit, quote) in [(decorated, "def send(|size"), (created, "(self, |size")] {
        let user = code("import kit|def f(it): it.other(size=1)");
        let now = engine(&[("kit.py", &kit), ("user.py", &user)]).now();
        let found = uses_of(&now, "kit.py", &kit, quote, Purpose::Read);
        assert!(found.iter().any(|line| line.starts_with("OpenUse")), "{kit}");
    }
}

/// Each class inside a function has members of its own.
#[test]
fn a_class_inside_a_function_has_its_members() {
    let first = "class Own:|>>def go(self): return self.go|>Own().go";
    assert_eq!(meant(&format!("def f():|>{first}"), "Own().|go"), "job.py:5:13 go");
    let two =
        "def f(flag):|>if flag:|>>class Own:|>>>def go(self): pass|>else:|>>class Own:|>>>def go(self): pass|>Own().go";
    assert_eq!(meant(two, "Own().|go"), "job.py:6:17 go + job.py:9:17 go");
}

/// `T` of `self: T` is the class of the value, which can be below the one that has the method.
#[test]
fn a_type_variable_on_self_is_the_class_of_the_value() {
    let own = "T = TypeVar('T', bound='Own')|class Own:|>def again(self: T) -> T: return self|>def save(self): pass|";
    let low = "class Low(Own):|>def save(self): pass|";
    let (first, second, unknown) = ("job.py:6:9 save", "job.py:8:9 save", "Unresolved(UnknownReceiver)");
    let cases = [
        ("Own().again().save", first),
        ("Low().again().again().save", second),
        (">def more(self: 'T') -> 'T': pass|Own().more().save", first),
        (">def more(self) -> Self: pass|Own().more().save", first),
        (">def more[S](self: S) -> S: pass|Own().more().save", first),
        (">def more(self: T):|>>def inner(it: T):|>>>it.save", first),
        (">@classmethod|>def more(cls: type[T]) -> T: pass|Own.more().save", first),
        (">def more(self: T) -> Optional[T]: pass|Own().more().save", first),
        // Another variable says nothing about the class, and nobody works out what an argument was.
        (">def more(self: T, it: U) -> U: pass|Own().more(1).save", unknown),
        (">def more(self) -> T: pass|Own().more().save", unknown),
        ("def f(it: T) -> T:|>it.save", first),
        ("def f(it: T) -> T: pass|f(Low()).save", unknown),
        ("def f(it: type[T]):|>it.save", unknown),
        ("def f(it: list[T]):|>it[0].save", unknown),
        ("U = TypeVar('U', 'Own', 'Row')|def f(it: U):|>it.save", unknown),
        ("U = TypeVar('U')|def f(it: U):|>it.save", unknown),
    ];
    let wrong = cases.iter().filter_map(|(more, expected)| {
        let text = if more.starts_with("Low") { format!("{own}{low}{more}") } else { format!("{own}{more}") };
        let found = meant(&text, ".|save");
        (found != *expected).then(|| format!("{more}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

/// `with value as name` gives what `__enter__` says, and nothing if it does not say it.
#[test]
fn with_gives_what_the_value_enters() {
    let both = "class Both:|>def __enter__(self) -> int: pass|>async def __aenter__(self) -> Row: pass|";
    let (save, outside) = ("kit.py:2:9 save", "External");
    let unknown = "Unresolved(UnknownReceiver)";
    let cases = [
        ("class Own:|>def __enter__(self) -> Row: pass|with Own() as it: it.save", save),
        ("class Own(Row):|>def __enter__(self) -> Self: pass|with 1, Own() as it: it.save", save),
        ("class Own(Row):|>def __enter__(self): return self|with Own() as it: it.save", unknown),
        // The method of a class above gives a value of the class itself.
        (
            "class Top(Row):|>def __enter__(self) -> Self: pass|class Own(Top):|>def save(self): pass|with Own() as it: it.save",
            "job.py:9:9 save",
        ),
        ("class Own(Row): pass|with Own() as it: it.save", unknown),
        ("async def f():|>async with Both() as it: it.save", save),
        ("with Both() as it: it.save", outside),
        ("@contextmanager|def f() -> Iterator[Row]: pass|with f() as it: it.save", save),
        ("@contextmanager|def f(): pass|with f() as it: it.save", unknown),
        ("with open('text') as it: it.save", outside),
        ("with closing(Row()) as it: it.save", unknown),
    ];
    let wrong = cases.iter().filter_map(|(more, expected)| {
        let found = meant(&format!("{both}{more}"), "it.|save");
        (found != *expected).then(|| format!("{more}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

/// Only so many classes with the same attribute are looked at. With more of them, one that nobody has looked at can matter.
#[test]
fn an_attribute_that_too_many_classes_have_is_in_doubt() {
    let meant = |others: usize| {
        let each = |at: usize| format!("class Other{at}:|>def __init__(self): self.mine = 1|");
        let others: String = (0..others).map(each).collect();
        let own = "class Own:|>def __init__(self, row: Row): self.mine = row|Own(1).mine.save";
        self::meant(&format!("{others}{own}"), "mine.|save")
    };
    assert_eq!(meant(MAX_GIVERS - 2), "kit.py:2:9 save");
    assert_eq!(meant(MAX_GIVERS - 1), "kit.py:2:9 save + Unresolved(UnknownReceiver)");
}

/// The same from another file, where the object can be of any class. Without the write, the attribute has its type.
#[test]
fn a_write_in_another_file_reaches_an_attribute_by_its_name() {
    let kit = code("class Row:|>def save(self): pass|class Own:|>def __init__(self, row: Row): self.mine = row");
    let user = code("from kit import Own|Own(1).mine.save");
    let meant = |other: &str| {
        let files = [("kit.py", kit.as_str()), ("user.py", &user), ("other.py", &code(other))];
        ask(&Fixture::new(&files).now(), "user.py", &user, ".|save").join(", ")
    };
    for reads in ["it.other = 1", "return it.mine + other", "return it.mine and other", "[it.mine, (it.mine, 1)]"] {
        assert_eq!(meant(&format!("def set(it, other):|>{reads}")), "kit.py:2:9 save", "{reads}");
    }
    let writes = [
        "it.mine = other",
        "it.mine: object = other",
        "one = it.mine = other",
        "[it.mine, one] = other",
        "one, (it.mine, two) = other",
        "one, *it.mine = other",
        "it.mine += other",
        "del it.mine",
        "for it.mine in other: pass",
        "for one, it.mine in other: pass",
        "[one for it.mine in other]",
        "with other as it.mine: pass",
        "with other as (one, it.mine): pass",
        "setattr(it, 'mine', other)",
        "it.__setattr__('mine', other)",
        "type(it).mine = other",
    ];
    for write in writes {
        assert_eq!(meant(&format!("def set(it, other):|>{write}")), "Unresolved(UnknownReceiver)", "{write}");
    }
}

/// Python puts the orders of the bases together so that each class stands before those that it extends.
#[test]
fn a_member_comes_from_the_first_class_in_the_order_of_python() {
    let rate = "def rate(self): pass";
    let cases = [
        // `X` stands behind both of its classes, and `Y` behind `X`, as `A` says.
        (format!("class X: pass|class Y:|>{rate}|class A(X, Y): pass|class B(X):|>{rate}|class C(A, B): pass"), "8"),
        (format!("class X:|>{rate}|class Y:|>{rate}|class A(X, Y): pass|class B(X): pass|class C(A, B): pass"), "4"),
        // They have no order.
        (format!("class X:|>{rate}|class A(X): pass|class C(X, A): pass"), "?"),
        // A class that nobody knows can extend `X` and say something else.
        (format!("class X:|>{rate}|class A(X): pass|class C(A, wrap(X)): pass"), "?"),
        (format!("class X:|>{rate}|class A(X):|>{rate}|class C(A, wrap(X)): pass"), "6"),
        // Two classes have the name.
        (format!("class X:|>{rate}|class Y:|>{rate}|class C(X): pass|class C(Y): pass"), "?"),
        (format!("class X:|>{rate}|class C(X): pass|class Y:|>class C: pass"), "4"),
    ];
    let wrong = cases.iter().filter_map(|(job, expected)| {
        let found = meant(&format!("{job}|C().rate"), ".|rate");
        let found = found.strip_prefix("job.py:").map_or("?", |at| at.split(':').next().unwrap());
        (found != *expected).then(|| format!("{job}\n  {found}\n  {expected}"))
    });
    assert_eq!(wrong.collect::<Vec<_>>(), [""; 0]);
}

/// What stands against `new` as the name of what is declared behind the `|` in the quote.
fn against(program: &str, quote: &str, new: &str) -> String {
    let text = code(program);
    let now = engine(&[("job.py", program)]).now();
    let found = rename_references(&now, declared_in(&now, "job.py", &text, quote), new, 1);
    let found = listed_as(&now, &found).into_iter().filter(|line| line.starts_with(char::is_uppercase));
    found.map(|line| line.split(' ').next().unwrap().to_string()).collect::<Vec<_>>().join(" ")
}

#[test]
fn a_new_name_means_the_same_wherever_code_uses_it() {
    // The class around the code decides what a private name is.
    let class = "class Own:|>def go(self): return self.go|>def of(self): self.go()";
    assert_eq!(against(class, "def |go", "__run"), "");
    assert_eq!(against(&format!("{class}|Own().go()"), "def |go", "__run"), "Captured");
    assert_eq!(against(&format!("{class}|Own().go()"), "def |go", "run"), "");
    assert_eq!(against("def go(): pass|class Own:|>def of(self): go()", "def |go", "__run"), "Captured");
    // `_` binds nothing in a pattern.
    let choice = "def f(it):|>match it:|>>case [one, two]: return one";
    assert_eq!(against(choice, "[|one", "_"), "Captured");
    assert_eq!(against(choice, ", |two", "_"), "");
    // `f"{name=}"` prints the name, and a string next to a variable says nothing about it.
    assert_eq!(against("total = 1|print(f'{total=}')", "|total", "all"), "Quoted");
    assert_eq!(against("total = 1|print(f'{total:>3}')", "|total", "all"), "");
}

/// A type checker wants the first argument of some functions to be the name of the variable. Any other string is a value.
#[test]
fn a_string_takes_the_name_of_a_variable_only_where_it_has_to_be_that() {
    for (program, places) in [
        ("config = {}|port = config.get('port')|print(port)", "3"),
        ("from typing import NewType|port = NewType('port', int)|port(1)", "2 3"),
        ("import collections as all|port = all.namedtuple('port', 'size')|port(1)", "2 3"),
        ("from typing import TypeVar as Var|port = Var('port')|print(port)", "2 3"),
    ] {
        assert_eq!(renamed(program, "\n|port"), places, "{program}");
    }
    // Nobody knows what this one makes of it.
    let own = "def NewType(name, of): pass|port = NewType('port', int)|port(1)";
    assert!(renamed(own, "\n|port").contains("OpenUse"));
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
    let by_key = "class Row:|>def __init__(self): self.size = 1|vars(Row()).update(size=2)";
    assert!(renamed(by_key, "self.|size").contains("Quoted"));
    // Python itself calls it.
    assert!(renamed("class Own:|>def __len__(self): return 1", "def |__len__").contains("Fixed"));
    // Each class has private names of its own, unless other code spells the class into them.
    let private = "class Top:|>def __go(self): pass|class Own(Top):|>def __go(self): self.__go()";
    assert_eq!(renamed(private, "class Top:\n    def |__go"), "");
    assert!(renamed(&format!("{private}|Own()._Top__go()"), "class Top:\n    def |__go").contains("OpenUse"));
}

/// `_Account__limit` is how code outside of the class `Account` spells its `__limit`.
#[test]
fn a_new_name_does_not_spell_a_private_one() {
    let text = "class Account:\n    def __limit(self): pass\n    def pay(self): pass\n";
    let now = Fixture::new(&[("job.py", text)]).now();
    for (name, is_refused) in [("_Account__limit", true), ("_limit", false), ("_Account_limit", false)] {
        let found = listed_as(&now, &rename_references(&now, declared_in(&now, "job.py", text, "def |pay"), name, 1));
        assert_eq!(found.iter().any(|line| line.starts_with("Captured")), is_refused, "{name} {found:?}");
    }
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

#[test]
fn a_method_read_through_its_class_can_get_a_different_receiver() {
    let kit = code("class Row:|>def save(self): pass|class A:|>def __init__(self): self.item = Row()|>def check(self): self.item.save()|");
    let lead = "from kit import A|from types import MethodType|class B: pass|b = B()|";
    let mut project = Fixture::new(&[("kit.py", &kit)]);
    let expected = "kit.py:2:9 save";
    assert_eq!(ask(&project.now(), "kit.py", &kit, "self.item.|save"), [expected]);
    for (body, borrowed) in [
        ("class Other:|>check = A.check", true),
        ("B.check = A.check", true),
        ("MethodType(A.check, b)", true),
        ("(A.check)(b)", true),
        ("A.check(b)", true),
        ("A.check(A())", false),
        ("from threading import Thread|Thread(target=A().check)", false),
        ("class Low(A):|>def check(self): return super().check()|>__rmul__ = check", false),
        ("class Low(A):|>def check(self): return A.check(self)", false),
        ("class Low(A):|>def check(self): return A.check(self)|Low.check(b)", true),
    ] {
        let user = code(&format!("{lead}{body}"));
        project.edit("user.py", Some(&user));
        let mut answer = ask(&project.now(), "kit.py", &kit, "self.item.|save");
        let wanted = if borrowed { "Unresolved(UnknownReceiver)" } else { expected };
        assert_eq!(answer, [wanted], "{body}");
        assert_eq!(answer, ask(&project.fresh(), "kit.py", &kit, "self.item.|save"), "{body}");
        if borrowed {
            project.edit("user.py", None);
            answer = ask(&project.now(), "kit.py", &kit, "self.item.|save");
            assert_eq!(answer, [expected], "after removing {body}");
        }
    }
}

/// Each change of a class gives the answers of an engine that never saw another state.
#[test]
fn an_update_of_a_class_reaches_those_that_build_on_it() {
    let top = "class Top:|>limit = 1|>def run(self, size): pass";
    let files = [
        ("top.py", top),
        ("mid.py", "from top import Top|main = Top()|class Mid(Top):|>def __init__(self):|>>self.top = Top()"),
        ("far.py", "class Far: pass"),
        (
            "job.py",
            "from mid import Mid, main|def f(it: Mid):|>it.run(size=1); it.limit; it.top.run(size=2); it.more|main.limit",
        ),
        (
            "own.py",
            "from mid import Mid|class Own(Mid):|>def go(self):|>>super().run(size=1); self.top.limit; self.more",
        ),
    ];
    let steps = [
        // Any file can give the variable of a module another value.
        ("own.py", "import mid|mid.main = make()"),
        ("own.py", "import mid|mid.main = None"),
        ("own.py", "import mid|mid.main += 1"),
        ("own.py", files[4].1),
        // The same for an attribute, and a class below or beside its own one can do so for its own values.
        ("far.py", "def set(it):|>it.top = make()"),
        ("far.py", "class Far: pass"),
        ("far.py", "def set(it, name):|>setattr(it, name, 1)|set(it, 'top')"),
        ("far.py", "from mid import Mid|class Far(Mid):|>def set(self): self.top = 1"),
        ("far.py", "class Far:|>def set(self): self.top = 1"),
        (
            "far.py",
            "from mid import Mid as Middle|class Far:|>def set(self): self.top = 1|class Both(Far, Middle): pass",
        ),
        ("far.py", "class Far: pass"),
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
    // No file stays open, so each question reads what it needs from the bytes that an update has left.
    let texts = files.map(|(path, short)| (path, code(short)));
    let mut project = Fixture::with_room(&texts.each_ref().map(|(path, text)| (*path, text.as_str())), false, 0);
    assert_eq!(everything(&project.now()), everything(&engine(&files).now()));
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
