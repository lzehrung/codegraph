//! PHP: names by their room and namespace, variables, members, and what keeps a list or a new name open.

use super::likely::check;
use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, uses_of, Fixture};
use crate::engine::answers::{rename_references, Purpose};

/// The places that a list of the quoted declaration has, and whether nothing is missing.
fn listed(files: &[(&str, &str)], path: &str, quote: &str) -> (usize, bool) {
    let now = Fixture::new(files).now();
    let text = files.iter().find(|(each, _)| *each == path).unwrap().1;
    let target = declared_in(&now, path, text, quote);
    let found = crate::engine::answers::references(&now, target, Purpose::Read, 1);
    (found.sites.len(), found.is_complete())
}

/// The edits that a new name needs, or nothing if something stands against it.
fn renamed(files: &[(&str, &str)], path: &str, quote: &str, name: &str) -> Option<usize> {
    let now = Fixture::new(files).now();
    let text = files.iter().find(|(each, _)| *each == path).unwrap().1;
    let found = rename_references(&now, declared_in(&now, path, text, quote), name, 1);
    (found.is_complete() && found.obstacles.is_empty()).then_some(found.sites.len() + found.twins.len())
}

#[test]
fn only_some_names_have_a_case() {
    let kit = "<?php
namespace App;
class Row { const SIZE = 1; public int $size = 0; public function read() {} }
function row() {}
const ROW = 1;
";
    let user = "<?php
namespace app;
function go(ROW $row) { $row->READ(); $row->size; $row->SIZE; ROW(); ROW; Row; Row::SIZE; Row::size; }
";
    check(
        &[("kit.php", kit), ("user.php", user)],
        &[
            ("(|ROW $row", "", "class |Row"),
            ("$row->|READ", "", "function |read"),
            ("$row->|size", "", "|$size = 0"),
            ("$row->|SIZE", "NoSuchMember", ""),
            (" |ROW()", "", "function |row"),
            ("; |ROW;", "", "const |ROW"),
            ("; |Row;", "UnknownName", ""),
            ("Row::|SIZE", "", "const |SIZE"),
            ("Row::|size", "NoSuchMember", ""),
        ],
    );
}

#[test]
fn a_clause_or_the_namespace_says_which_name_is_meant() {
    let kit = "<?php
namespace App\\Kit { class Row {} function read() {} const SIZE = 1; }
namespace App { class Row {} function write() {} }
namespace { class Row {} function trim_all() {} const LIMIT = 1; }
";
    let user = "<?php
namespace App;
use App\\Kit\\{Row as Line, function read};
use const App\\Kit\\SIZE;
use App\\Kit;
new Row; new \\Row; new Line; new Kit\\Row; new namespace\\Row; new Kit\\None;
read(); write(); trim_all(); \\write(); SIZE; LIMIT; \\App\\Kit\\read();
";
    check(
        &[("kit.php", kit), ("user.php", user)],
        &[
            ("new |Row;", "", "namespace App { class |Row"),
            ("new \\|Row", "", "namespace { class |Row"),
            ("new |Line", "", "Kit { class |Row"),
            ("new Kit\\|Row", "", "Kit { class |Row"),
            ("new namespace\\|Row", "", "namespace App { class |Row"),
            ("new Kit\\|None", "UnknownName", ""),
            ("\n|read()", "", "function |read"),
            (" |write()", "", "function |write"),
            (" |trim_all()", "", "function |trim_all"),
            ("\\|write()", "UnknownName", ""),
            ("; |SIZE;", "", "const |SIZE"),
            ("; |LIMIT", "", "const |LIMIT"),
            ("Kit\\|read()", "", "function |read"),
        ],
    );
}

#[test]
fn an_alias_has_uses_of_its_own() {
    let kit = "<?php\nnamespace App;\nclass Row {}\n";
    let user = "<?php\nuse App\\Row as Line;\nuse Lib\\Far as Near;\nnew Line; new Near; new Near\\Part;\n";
    let files = [("kit.php", kit), ("user.php", user)];
    check(&files, &[("new |Near;", "", "as |Near"), ("new |Near\\Part", "", "as |Near"), ("new |Line", "", "class |Row")]);
    assert_eq!(listed(&files, "user.php", "as |Near"), (2, true));
}

#[test]
fn an_autoloader_finds_only_what_it_looks_for() {
    let manifest = r#"{"autoload": {"psr-4": {"App\\": "src/"}, "files": ["boot.php"]}}"#;
    let row = "<?php\nnamespace App;\nclass Row {}\nclass Beside {}\n";
    let other = "<?php\nnamespace App;\nclass Lost {}\n";
    let user = "<?php\nnamespace App;\nnew Row; new Beside; new Lost; new Boot; run();\n";
    let boot = "<?php\nnamespace App;\nclass Boot {}\nfunction run() {}\n";
    let files =
        [("composer.json", manifest), ("src/Row.php", row), ("old/Lost.php", other), ("boot.php", boot), ("src/User.php", user)];
    check(
        &files,
        &[
            ("new |Row", "", "class |Row"),
            ("new |Beside", "MissingModule", ""),
            ("new |Lost", "MissingModule", ""),
            ("new |Boot", "", "class |Boot"),
            ("|run()", "", "function |run"),
        ],
    );
    let mut project = Fixture::new(&files);
    let wider = manifest.replace("\"src/\"", "[\"src/\", \"old\"]");
    let now = project.edit("composer.json", Some(&wider));
    assert_eq!(ask(&now, "src/User.php", user, "new |Lost"), ask(&now, "old/Lost.php", other, "class |Lost"));
    assert_eq!(everything(&now), everything(&project.fresh()));
    let now = project.edit("composer.json", None);
    assert_eq!(ask(&now, "src/User.php", user, "new |Beside"), ask(&now, "src/Row.php", row, "class |Beside"));
}

#[test]
fn a_required_file_gives_its_classes_without_an_autoloader() {
    let manifest = r#"{"autoload": {"psr-4": {"App\\": "src/"}}}"#;
    let kit = "<?php\nclass Kit {}\n";
    let user = "<?php\nrequire_once __DIR__ . '/kit.php';\nnew Kit;\n";
    check(&[("composer.json", manifest), ("lib/kit.php", kit), ("lib/user.php", user)], &[("new |Kit", "", "class |Kit")]);
    let plain = "<?php\nnew Kit;\n";
    check(
        &[("composer.json", manifest), ("lib/kit.php", kit), ("lib/user.php", plain)],
        &[("new |Kit", "MissingModule", "")],
    );
}

#[test]
fn two_declarations_of_one_name_leave_the_choice_open() {
    let one = "<?php\nif (true) { function run() {} }\n";
    let other = "<?php\nfunction run() {}\n";
    let user = "<?php\nrun();\n";
    check(&[("one.php", one), ("user.php", user)], &[("|run()", "likely", "function |run")]);
    let now = Fixture::new(&[("one.php", one), ("other.php", other), ("user.php", user)]).now();
    assert!(!uses_of(&now, "other.php", other, "function |run", Purpose::Read).is_empty());
}

#[test]
fn a_function_has_one_variable_for_each_spelling() {
    let code = "<?php
$row = 1;
function go($size) {
    if ($size) { $row = 2; } else { $row = 3; }
    $taken = function () use ($row) { $own = $row; return $own; };
    $short = fn($size) => $size + $row;
    $none = function () { return $row; };
    return \"$row ${row} {$row}\";
}
echo $row;
";
    let files = [("a.php", code)];
    check(
        &files,
        &[
            ("else { |$row", "", "{ |$row = 2"),
            ("use (|$row", "", "{ |$row = 2"),
            ("$own = |$row", "", "{ |$row = 2"),
            ("=> |$size", "", "fn(|$size"),
            ("+ |$row", "", "{ |$row = 2"),
            ("{ return |$row", "UnknownName", ""),
            ("\"|$row", "", "{ |$row = 2"),
            (" |${row}", "", "{ |$row = 2"),
            ("{|$row}", "", "{ |$row = 2"),
            ("echo |$row", "", "\n|$row = 1"),
        ],
    );
    assert_eq!(listed(&files, "a.php", "{ |$row = 2"), (7, true));
}

#[test]
fn code_that_makes_names_of_variables_keeps_them_open() {
    for (code, is_complete) in [
        ("return $row;", true),
        ("return compact('row');", false),
        ("return compact('other');", true),
        ("return $$name;", false),
        ("extract($name); return $row;", false),
    ] {
        let text = format!("<?php\nfunction go($name) {{ $row = 1; {code} }}\n");
        assert_eq!(listed(&[("a.php", &text)], "a.php", "|$row").1, is_complete, "{code}");
    }
}

const FAMILY: &str = "<?php
interface Sized { const UNIT = 1; public function size(): int; }
trait Named { private string $name = ''; public function title(): string { return $this->name; } abstract public function size(): int; }
trait Loud { public function title(): string { return ''; } public function shout() {} }
class Base { public function title(): string { return ''; } public function size(): int { return 0; } private function own() {} protected static $all = []; }
class Row extends Base implements Sized { use Named; public function go() { $this->title(); $this->size(); $this->own(); parent::title(); self::$all; static::UNIT; } }
class Both { use Named, Loud { Loud::title insteadof Named; Named::title as private label; } public function size(): int { return 1; } }
abstract class Open implements Sized {}
abstract class Far extends Library implements Sized {}
";

#[test]
fn a_member_comes_from_the_class_then_its_traits_then_what_it_extends() {
    let user = "<?php
function go(Row $row, Both $both, Open $open, Far $far, ?Row $maybe, Row|Both $either) {
    $row->title(); $both->title(); $both->shout(); $both->label(); $open->size(); $far->size();
    $maybe?->title(); $either->title(); Row::UNIT;
}
";
    let files = [("kit.php", FAMILY), ("user.php", user)];
    check(
        &files,
        &[
            ("$row->|title", "", "name = ''; public function |title"),
            ("$both->|title", "likely", "trait Loud { public function |title"),
            ("$both->|shout", "", "function |shout"),
            ("$both->|label", "likely", "name = ''; public function |title"),
            ("$open->|size", "", "UNIT = 1; public function |size"),
            ("$far->|size", "MissingModule", ""),
            ("$maybe?->|title", "", "name = ''; public function |title"),
            ("$either->|title", "UnknownReceiver", ""),
            ("Row::|UNIT", "", "const |UNIT"),
        ],
    );
    check(
        &files[..1],
        &[
            ("$this->|title", "", "name = ''; public function |title"),
            ("$this->|size()", "", "class Base { public function title(): string { return ''; } public function |size"),
            ("$this->|own", "NoSuchMember", ""),
            ("parent::|title", "", "class Base { public function |title"),
            ("self::|$all", "", "static |$all"),
            ("static::|UNIT", "likely", "const |UNIT"),
        ],
    );
}

#[test]
fn a_value_without_a_written_type_is_only_likely() {
    let kit = "<?php
class Row { public ?Row $next; public function read(): static { return $this; } public static function make(): self { return new self; } }
class Other { public function read() {} }
";
    let user = "<?php
function go(Row $typed, $open, Row $other) {
    $made = new Row; $made->read();
    $typed->next->read();
    (new Row)->read();
    Row::make()->read();
    $typed->read()->next;
    if ($open instanceof Row) { $open->read(); }
    $open->read();
    $other = other();
    $other->read();
}
";
    check(
        &[("kit.php", kit), ("user.php", user)],
        &[
            ("$made->|read", "", "class Row { public ?Row $next; public function |read"),
            ("next->|read", "", "class Row { public ?Row $next; public function |read"),
            ("new Row)->|read", "", "class Row { public ?Row $next; public function |read"),
            ("make()->|read", "", "class Row { public ?Row $next; public function |read"),
            ("{ $open->|read", "likely", "class Row { public ?Row $next; public function |read"),
            ("}\n    $open->|read", "UnknownReceiver", ""),
            ("other();\n    $other->|read", "UnknownReceiver", ""),
        ],
    );
}

#[test]
fn a_computed_name_reaches_what_its_receiver_can_have() {
    let kit = "<?php
class Row { public function read() {} private function own() {} public $size; }
class Line extends Row { public function write() {} }
class Other { public function send() {} private function own() {} }
";
    let complete = |code: &str, quote: &str| {
        let user = format!("<?php\nfunction go(Row $row, $any, $name) {{ {code} }}\n");
        listed(&[("kit.php", kit), ("user.php", &user)], "kit.php", quote).1
    };
    let quotes = ["|read", "class Row { public function read() {} private function |own", "|write", "|send", "|$size"];
    for (code, expected) in [
        ("$row->$name();", [false, true, false, true, true]),
        ("$any->$name();", [false, true, false, false, true]),
        ("$row->$name;", [true, true, true, true, false]),
        ("$row->{'x' . $name} = 1;", [true, true, true, true, false]),
        ("call_user_func([$row, 'read']);", [false, true, true, true, true]),
        ("$text = 'please read';", [true; 5]),
    ] {
        assert_eq!(quotes.map(|quote| complete(code, quote)), expected, "{code}");
    }
}

#[test]
fn a_comment_can_name_what_a_test_library_calls() {
    let test = "<?php
class RowTest extends TestCase {
    /** @dataProvider rows */
    public function testRead($row) {}
    public static function rows() {}
    public static function others() {}
}
";
    let files = [("RowTest.php", test)];
    assert!(!listed(&files, "RowTest.php", "function |rows").1);
    assert!(listed(&files, "RowTest.php", "function |others").1);
}

#[test]
fn methods_that_stand_in_for_each_other_take_one_name() {
    let user = "<?php\nfunction go(Sized $sized, Row $row) { $sized->size(); $row->go(); }\n";
    let files = [("kit.php", FAMILY), ("user.php", user)];
    // `Far` extends a class that nobody here has read, so it can have a method of the name.
    assert_eq!(renamed(&files, "kit.php", "UNIT = 1; public function |size", "count"), None);
    let kit = "<?php
interface Sized { public function size(); }
class Row implements Sized { public function size() {} public function other() {} private function own() {} }
class Line extends Row { public function size() {} public function own() {} }
";
    let files = [("kit.php", kit), ("user.php", "<?php\nfunction go(Sized $s, Line $l) { $s->size(); $l->size(); }\n")];
    for quote in ["Sized { public function |size", "implements Sized { public function |size", "extends Row { public function |size"] {
        assert_eq!(renamed(&files, "kit.php", quote, "count"), Some(4), "{quote}");
    }
    assert_eq!(renamed(&files, "kit.php", "Row { public function size() {} public function |own", "OTHER"), None);
    assert_eq!(renamed(&files, "kit.php", "private function |own", "mine"), Some(0));
}

#[test]
fn some_names_are_not_only_for_the_code_that_spells_them() {
    let kit = "<?php
class RowTest { public $size; public function __construct(private int $count) {} public function testRead() {} public function help() {} }
";
    let files = [("kit.php", kit)];
    for (quote, name) in [
        ("|$size", "width"),
        ("|$count", "number"),
        ("|testRead", "read"),
        ("|help", "testHelp"),
        ("|help", "__get"),
        ("|__construct", "make"),
    ] {
        assert_eq!(renamed(&files, "kit.php", quote, name), None, "{quote} {name}");
    }
    assert_eq!(renamed(&files, "kit.php", "|testRead", "testWrite"), Some(0));
    assert_eq!(renamed(&files, "kit.php", "|help", "assist"), Some(0));
}

#[test]
fn a_new_name_must_not_mean_something_else_already() {
    let kit = "<?php\nnamespace App;\nclass Row {}\nfunction read() {}\n";
    let user = "<?php\nnamespace Web;\nuse App\\Row;\nuse Lib\\Line;\nuse function App\\read;\nnew Row; new Line; new Cell; read();\n";
    let files = [("kit.php", kit), ("user.php", user)];
    for name in ["Line", "line", "Cell"] {
        assert_eq!(renamed(&files, "kit.php", "class |Row", name), None, "{name}");
    }
    assert_eq!(renamed(&files, "kit.php", "class |Row", "Field"), Some(2));
    let code = "<?php\nfunction go($row) { $size = $row; echo $none; return fn() => $size; }\n";
    for (quote, name) in [("|$size", "row"), ("|$row", "$size"), ("|$size", "none"), ("|$size", "this"), ("|$size", "_GET")] {
        assert_eq!(renamed(&[("a.php", code)], "a.php", quote, name), None, "{quote} {name}");
    }
    assert_eq!(renamed(&[("a.php", code)], "a.php", "|$size", "width"), Some(1));
    // In a namespace the edited call would find the function that stands there.
    let global = "<?php\nfunction plain() {}\n";
    let inside = "<?php\nnamespace App;\nfunction near() {}\nplain();\n";
    let files = [("global.php", global), ("inside.php", inside)];
    assert_eq!(renamed(&files, "global.php", "|plain", "near"), None);
    assert_eq!(renamed(&files, "global.php", "|plain", "far"), Some(1));
}

#[test]
fn a_label_names_the_parameter_of_the_method_that_runs() {
    let kit = "<?php
interface Sized { public function grow(int $by); }
class Row implements Sized { public function grow(int $by) {} public function __construct(int $size) {} }
";
    let user = "<?php\nfunction go(Sized $sized) { $sized->grow(by: 1); new Row(size: 2); }\n";
    let files = [("kit.php", kit), ("user.php", user)];
    check(&files, &[("grow(|by", "", "Sized { public function grow(int |$by"), ("Row(|size", "", "|$size")]);
    assert_eq!(renamed(&files, "kit.php", "Row implements Sized { public function grow(int |$by", "width"), None);
    assert_eq!(renamed(&files, "kit.php", "|$size", "width"), Some(1));
}

#[test]
fn an_edit_gives_what_a_new_start_gives() {
    let user = "<?php\nfunction go(Row $row, Sized $sized) { $row->title(); $sized->size(); $row->$name(); }\n";
    let mut project = Fixture::new(&[("kit.php", FAMILY), ("user.php", user)]);
    let edits = [
        ("kit.php", Some(FAMILY.replace("use Named;", ""))),
        ("user.php", Some(user.replace("$row->$name();", ""))),
        ("library.php", Some("<?php\nclass Library { public function size() {} }\n".into())),
        ("library.php", None),
        ("kit.php", Some(FAMILY.into())),
    ];
    for (path, text) in edits {
        let now = project.edit(path, text.as_deref());
        assert_eq!(everything(&now), everything(&project.fresh()), "{path}");
    }
    let stored = kept(&project.now());
    assert_eq!(everything(&reopen(&project, &stored).0), everything(&project.now()));
}

#[test]
fn a_local_value_is_certain_as_long_as_nothing_can_change_it() {
    let kit = "class Row { public function read() {} }\nclass Other { public function read() {} }\n";
    for (code, is_certain) in [
        ("$row = new Row; $row->read();", true),
        ("if ($any) { $row = new Row; $row->read(); }", true),
        ("while ($any) { $row = new Row; $row->read(); take($row); $row = null; }", true),
        ("$row = new Row; $other = $row; $other->read();", true),
        ("$row = new Row; return fn() => $row->read();", true),
        ("$row = new Row; return function () use ($row) { $row->read(); };", true),
        ("$row = new Row; take($row); $row->read();", false),
        ("$row = new Row; while ($any) { $row->read(); take($row); }", false),
        ("$row = new Row; while ($any) { $row->read(); $row = new Other; }", false),
        ("$row = new Row; $second = &$row; $second = new Other; $row->read();", false),
        ("$row = new Row; $change = function () use (&$row) { $row = new Other; }; $change(); $row->read();", false),
        ("$row = new Other; if ($any) $row = new Row; $row->read();", false),
        ("switch ($any) { case 1: $row = new Row; break; case 2: $row->read(); }", false),
        ("$row = new Row; $$any = 1; $row->read();", false),
        ("static $row; $row = new Row; next: $row->read(); $row = new Other; goto next;", false),
        ("$row = new Row; return function () use ($row) { take($row); $row->read(); };", false),
    ] {
        let text = format!("<?php\n{kit}function go($any) {{ {code} }}\n");
        let sites = listed(&[("a.php", &text)], "a.php", "class Row { public function |read").0;
        assert_eq!(sites == 1, is_certain, "{code}");
    }
}

#[test]
fn a_variable_of_a_file_has_a_likely_value() {
    let kit = "class Row { public ?Row $next; public function read() {} public function me(): static { return $this; } public static function of(): self { return new self; } }\nclass Box { public function read() {} }\n";
    let row = "class Row { public ?Row $next; public function |read";
    for (code, how, declared) in [
        ("$row = new Row;\n$row->read();", "likely", row),
        ("$row = Row::of();\n$row->read();", "likely", row),
        ("$row = new Row;\n$row->me()->read();", "likely", row),
        ("require 'other.php';\n$row = new Row;\n$row->read();", "likely", row),
        ("$row = new Box;\n$row = new Row;\n$row->read();", "likely", row),
        ("$row = new Box;\nif ($argc) { $row = new Row; }\n$row->read();", "UnknownReceiver", ""),
        ("function zap() { global $row; $row = new Box; }\n$row = new Row;\nzap();\n$row->read();", "likely", row),
    ] {
        let text = format!("<?php\n{kit}{code}\n");
        check(&[("other.php", "<?php\n$row = 1;\n"), ("a.php", &text)], &[("->|read();", how, declared)]);
        assert!(!listed(&[("a.php", &text)], "a.php", row).1, "{code}");
    }
    // Another file or a function can write the variable, and then its list does not have everything.
    let files = |user: &'static str| [("a.php", "<?php\n$row = 1;\necho $row;\n"), ("b.php", user)];
    for user in ["<?php\n$row = 2;\ninclude 'a.php';\n", "<?php\nfunction go() { global $row; $row = 2; }\n"] {
        assert!(!listed(&files(user), "a.php", "|$row = 1").1, "{user}");
        assert_eq!(renamed(&files(user), "a.php", "|$row = 1", "$line"), None, "{user}");
    }
    assert!(listed(&files("<?php\nfunction go($row) { return $row; }\n"), "a.php", "|$row = 1").1);
}

#[test]
fn a_trait_that_a_class_below_the_receiver_takes_can_have_a_computed_name() {
    let kit = "<?php
class Row {}
trait Named { public function title() {} }
trait Apart { public function other() {} }
class Line extends Row { use Named; }
class Far { use Apart; }
function go(Row $row, $name) { $row->$name(); }
";
    assert!(!listed(&[("kit.php", kit)], "kit.php", "function |title").1);
    assert!(listed(&[("kit.php", kit)], "kit.php", "function |other").1);
}

#[test]
fn an_array_can_name_the_parameters_of_a_call() {
    for (code, is_complete) in [
        ("take(...$all);", false),
        ("take(1);", true),
        ("new Row(...['size' => 1]);", false),
    ] {
        let kit = format!("<?php\nclass Row {{ function __construct($size) {{}} }}\nfunction take($size) {{}}\n$all = ['size' => 1];\n{code}\n");
        let quote = if code.starts_with("new") { "__construct(|$size" } else { "take(|$size" };
        assert_eq!(listed(&[("kit.php", &kit)], "kit.php", quote).1, is_complete, "{code}");
    }
}

#[test]
fn a_base_with_another_name_in_its_file_gives_its_members() {
    let base = "<?php\nnamespace App;\nclass Base { public function run() {} }\n";
    let other = "<?php\nnamespace Other;\nclass Base { public function run() {} }\n";
    let row = "<?php\nnamespace Client;\nuse App\\Base as Root;\nuse Other\\Base;\nclass Row extends Root {}\n";
    let code = "<?php\nnamespace Client;\nfunction go(Row $row) { $row->run(); }\n";
    let now = Fixture::new(&[("base.php", base), ("other.php", other), ("row.php", row), ("go.php", code)]).now();
    assert_eq!(ask(&now, "go.php", code, "$row->|run"), ask(&now, "base.php", base, "function |run"));
}

#[test]
fn another_name_for_a_method_of_the_only_trait_leaves_the_method() {
    let code = "<?php
trait Sized { public function size() {} }
trait Named { public function size() {} }
class Base { public function size() {} }
class Row extends Base { use Sized { size as protected length; } function go() { $this->size(); $this->length(); } }
class Box extends Base { use Sized, Named { Sized::size insteadof Named; size as length; } }
";
    let now = Fixture::new(&[("a.php", code)]).now();
    let size = ask(&now, "a.php", code, "trait Sized { public function |size");
    for quote in ["{ use Sized { |size as", "$this->|size"] {
        assert_eq!(ask(&now, "a.php", code, quote), size, "{quote}");
    }
    assert_eq!(ask(&now, "a.php", code, "$this->|length"), [format!("one of {}", size[0])]);
    assert_ne!(ask(&now, "a.php", code, "insteadof Named; |size"), size);
}

#[test]
fn a_function_takes_no_name_that_php_has() {
    let shown = |space: &str, other: &str, next: &str| {
        let code = format!("<?php\n{space}function size() {{}}\nclass Row {{}}\n");
        let other = format!("<?php\n{space}function go() {{ {other}; }}\n");
        let now = Fixture::new(&[("a.php", code.as_str()), ("b.php", other.as_str())]).now();
        let target = declared_in(&now, "a.php", &code, "function |size");
        rename_references(&now, target, next, 1).obstacles.is_empty()
    };
    assert!(!shown("", "", "strlen"));
    assert!(!shown("", "", "StrLen"));
    assert!(shown("", "", "length"));
    // In a namespace it is another function, which the calls there would run from then on.
    assert!(shown("namespace App;\n", "", "strlen"));
    assert!(shown("namespace App;\n", "\\strlen('a')", "strlen"));
    assert!(!shown("namespace App;\n", "strlen('a')", "strlen"));
}

#[test]
fn a_method_of_a_trait_that_hides_one_of_a_base_takes_its_new_name() {
    let base = "class Base { public function read() {} }\n";
    let calls = "function go(Base $base, Row $row) { $base->read(); $row->read(); }\n";
    let own = "use One; public function read() {}";
    // The two calls and the declarations besides the one that is asked.
    for (choice, least) in [("use One;", 3), ("use One, Two { One::read insteadof Two; }", 4), (own, 4)] {
        let row = format!("class Row extends Base {{ {choice} }}\n");
        let traits = "trait One { public function read() {} }\ntrait Two { public function read() {} }\n";
        let code = format!("<?php\n{base}{traits}{row}{calls}");
        let files = [("a.php", code.as_str())];
        // Without the second edit, `$base->read()` would stop running the method of the trait for a Row.
        for quote in ["Base { public function |read", "trait One { public function |read"] {
            let edits = renamed(&files, "a.php", quote, "scan");
            assert!(edits.is_none_or(|edits| edits >= least), "{choice} {quote}: {edits:?}");
        }
    }
}
