//! PHP: names by their room and namespace, variables, members, and what keeps a list or a new name open.

use super::likely::check;
use super::stored::{kept, reopen};
use super::support::{ask, declared_in, everything, uses_of, Fixture};
use crate::engine::answers::{rename_references, How, Purpose};
use crate::engine::facts::ImportKind;

/// The places that a list of the quoted declaration has, and whether nothing is missing.
fn listed(files: &[(&str, &str)], path: &str, quote: &str) -> (usize, bool) {
    let now = Fixture::new(files).now();
    let text = files.iter().find(|(each, _)| *each == path).unwrap().1;
    let target = declared_in(&now, path, text, quote);
    let found = crate::engine::answers::references(&now, target, Purpose::Read, 1);
    assert!(!found.is_complete() || found.sites.iter().all(|site| site.how != How::Likely), "{quote}");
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
    let files = [
        ("composer.json", manifest),
        ("src/Row.php", row),
        ("old/Lost.php", other),
        ("boot.php", boot),
        ("src/User.php", user),
    ];
    check(
        &files,
        &[
            ("new |Row", "", "class |Row"),
            ("new |Beside", "", "class |Beside"),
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
            ("$both->|title", "", "trait Loud { public function |title"),
            ("$both->|shout", "", "function |shout"),
            ("$both->|label", "", "name = ''; public function |title"),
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
            ("static::|UNIT", "", "const |UNIT"),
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
        ("$row = new Row; while ($any) { $row->read(); $row = take($row); }", false),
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
        let is_complete = listed(&[("a.php", &text)], "a.php", "class Row { public function |read").1;
        assert_eq!(is_complete, is_certain, "{code}");
    }
}

#[test]
fn an_object_keeps_its_class_unless_a_function_takes_its_variable() {
    let kit = "
class Row { public function read() {} public function swap(Row &$row) {} }
class Kept { public function __construct(Row $row) {} public function keep($one, Row $row) {} static function all(Row ...$rows) {} }
class Swapped { public function __construct(Row &$row) {} public function swap($one, Row &$row) {} static function all(Row &...$rows) {} }
class Both extends Swapped {}
class Far extends Library {}
function keep(Row $row) {}
function swap(Row &$row) {}
if (!function_exists('maybe')) { function maybe(Row &$row) {} }
";
    for (code, is_certain) in [
        ("keep($row);", true),
        ("swap($row);", false),
        ("maybe($row);", false),
        ("$kept->keep(1, $row);", true),
        ("$kept->keep(row: $row, one: 1);", true),
        ("$swapped->swap(1, $row);", false),
        ("$swapped->swap($row, 1);", true),
        ("$swapped->swap(row: $row, one: 1);", false),
        ("$both->swap(1, $row);", false),
        ("Kept::all(1, $row); new Kept($row);", true),
        ("Swapped::all(1, $row);", false),
        ("new Swapped($row);", false),
        ("new Both($row);", false),
        ("keep($row); swap($row); keep($row);", false),
        // Nobody here has read these.
        ("var_dump($row); $any->go($row); $any($row); new Far($row); new \\Lib\\Box($row); Far::go($row);", true),
        // The call stands further down, and a loop comes back from there.
        ("while ($any) { $row->read(); keep($row); }", true),
        ("while ($any) { $row->read(); swap($row); }", false),
        ("while ($any) { $row->read(); $row->swap($row); }", false),
        ("foreach ($any as $one) { $any->go($row); $row->read(); $any = new Swapped($row); }", false),
    ] {
        let of = if code.contains("$row->read()") { "" } else { "$row->read();" };
        let text = format!("<?php{kit}function go($any, Kept $kept, Swapped $swapped, Both $both) {{ $row = new Row; {code} {of} }}\n");
        let files = [("a.php", text.as_str())];
        let (sites, is_complete) = listed(&files, "a.php", "class Row { public function |read");
        // A likely use stands in the list as well, and keeps it open.
        assert_eq!((sites, is_complete), (1, is_certain), "{code}");
        check(&files, &[("$row->|read", if is_certain { "" } else { "likely" }, "class Row { public function |read")]);
    }
    // What another function made can be something else as soon as an unknown one has the variable.
    for (code, is_certain) in [("keep($row);", true), ("var_dump($row);", false)] {
        let text = format!("<?php{kit}function make(): Row {{ return new Row; }}\nfunction go() {{ $row = make(); {code} $row->read(); }}\n");
        let is_complete = listed(&[("a.php", &text)], "a.php", "class Row { public function |read").1;
        assert_eq!(is_complete, is_certain, "{code}");
    }
}

#[test]
fn a_class_can_stand_beside_the_one_with_the_name_of_the_file() {
    let manifest = r#"{ "autoload": { "psr-4": { "App\\": "src/" }, "psr-0": { "Old_": "old/" } } }"#;
    let factory = "<?php\nnamespace App;\nclass Factory {}\nclass Spy { public function read() {} }\nif ($any) { class Maybe {} }\n";
    let user = "<?php\nnamespace App\\Sub;\nuse App\\{Spy, Maybe};\nuse Lib\\Far;\nuse Old_\\Row;\nnew Spy; new Maybe; new Far; new Row;\n";
    let other = "<?php\nnamespace Lib;\nclass Far {}\n";
    let lost = "<?php\nnamespace App;\nclass Lost {}\nclass Spy {}\n";
    let old = "<?php\nnamespace Old_;\nclass Row {}\n";
    let beside = "<?php\nnamespace App;\nfunction go() { (new Spy)->read(); }\n";
    let files = [
        ("composer.json", manifest),
        ("src/Factory.php", factory),
        ("src/Sub/user.php", user),
        ("src/beside.php", beside),
        ("lib/Far.php", other),
        ("old/Row.php", old),
    ];
    let open = |files: &[(&str, &str)], path: &str, text: &str, quote: &str| {
        ask(&Fixture::new(files).now(), path, text, quote)
    };
    let declared = |files: &[(&str, &str)], quote: &str| open(files, "src/Factory.php", factory, quote);
    for (path, text, quote) in [("src/Sub/user.php", user, "{|Spy"), ("src/Sub/user.php", user, "new |Spy"), ("src/beside.php", beside, "new |Spy")] {
        assert_eq!(open(&files, path, text, quote), declared(&files, "class |Spy"), "{quote}");
    }
    assert_eq!(open(&files, "src/beside.php", beside, "->|read"), declared(&files, "function |read"));
    for quote in ["new |Maybe", "new |Far", "new |Row"] {
        let class = format!("class {}", &quote[4..]);
        let found = [("src/Factory.php", factory), ("lib/Far.php", other), ("old/Row.php", old)];
        let own = found.iter().find(|(_, text)| text.contains(&class.replace('|', ""))).unwrap();
        assert_ne!(open(&files, "src/Sub/user.php", user, quote), open(&files, own.0, own.1, &class), "{quote}");
    }
    // Nothing loads the class that this file is named after: not from this folder, and not in this namespace.
    for (path, text) in [("old/Lost.php", lost.to_string()), ("src/Lost.php", lost.replace("App;", "App;\nclass Other {}\nnamespace Far;"))] {
        let files = [("composer.json", manifest), ("src/Sub/user.php", user), (path, text.as_str())];
        assert_ne!(open(&files, "src/Sub/user.php", user, "new |Spy"), open(&files, path, &text, "class |Spy"), "{path}");
    }
    // Composer reads the file at the place of the name, whatever it declares.
    for (text, is_there) in [("<?php\n", false), ("<?php\nnamespace App;\nclass Spy {}\n", true)] {
        let files: Vec<_> = files.iter().copied().chain([("src/Spy.php", text)]).collect();
        let found = open(&files, "src/Sub/user.php", user, "new |Spy");
        assert_ne!(found, declared(&files, "class |Spy"));
        assert!(!is_there || found == open(&files, "src/Spy.php", text, "class |Spy"), "{found:?}");
    }
}

#[test]
fn a_function_that_makes_room_for_another_one_is_the_one_that_a_namespace_has() {
    let kit = |space: &str, test: &str| format!("<?php\n{space}{test} {{ function info() {{}} }}\n");
    let user = "<?php\nnamespace App;\n\\App\\info();\ninfo();\n";
    for (space, test, is_certain) in [
        ("namespace App;\n", "if (!\\function_exists('App\\info'))", true),
        ("namespace App;\n", "if (! FUNCTION_EXISTS(__NAMESPACE__ . '\\info'))", true),
        ("namespace App;\n", "if (function_exists('App\\info'))", false),
        ("namespace App;\n", "if (!class_exists('App\\info'))", false),
        ("namespace App;\n", "function make()", false),
        ("", "if (!function_exists('info'))", false),
    ] {
        let kit = kit(space, test);
        let files = [("kit.php", kit.as_str()), ("user.php", user)];
        check(&files, &[("\n|info()", if is_certain { "" } else { "likely" }, "function |info")]);
        // Two of them: nobody knows which one comes first.
        let now = Fixture::new(&[files[0], ("other.php", kit.as_str()), files[1]]).now();
        assert_ne!(ask(&now, "user.php", user, "\n|info()"), ask(&now, "kit.php", &kit, "function |info"), "{test}");
    }
}

#[test]
fn a_path_can_start_at_a_folder_above() {
    let kit = "<?php\nfunction run() {}\n";
    for (path, is_read) in [
        ("dirname(__DIR__) . '/kit.php'", true),
        ("\\DIRNAME(__dir__, 1) . \"/kit.php\"", true),
        ("dirname(__FILE__) . '/../kit.php'", true),
        ("dirname(dirname(__FILE__)) . '/kit.php'", true),
        ("dirname(__DIR__, 2) . '/app/kit.php'", true),
        ("dirname(dirname(__DIR__, 1)) . '/app/kit.php'", true),
        ("dirname(__DIR__) . '/gone.php'", false),
        ("dirname(__DIR__, 2) . '/kit.php'", false),
        ("dirname(__DIR__, $up) . '/kit.php'", false),
        ("dirname(__DIR__, 0) . '/kit.php'", false),
        ("dirname($any) . '/../kit.php'", false),
        ("basename(__DIR__) . '/../kit.php'", false),
        ("dirname(__DIR__) . 'kit.php'", false),
        ("__FILE__ . '/kit.php'", false),
        ("ABSPATH . '../kit.php'", false),
    ] {
        let user = format!("<?php\nrequire_once {path};\nrun();\n");
        // The other one makes the name ambiguous unless the path says which of them it is.
        let files = [("app/kit.php", kit), ("other/kit.php", kit), ("app/web/user.php", user.as_str())];
        let now = Fixture::new(&files).now();
        let found = ask(&now, "app/web/user.php", &user, "|run()");
        assert_eq!(found == ask(&now, "app/kit.php", kit, "function |run"), is_read, "{path}: {found:?}");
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
    // The name in the clause stands for the method, as an import can give another name.
    assert_eq!(ask(&now, "a.php", code, "$this->|length"), ask(&now, "a.php", code, "as protected |length"));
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

#[test]
fn a_constant_takes_no_name_that_php_has() {
    let shown = |space: &str, next: &str| {
        let code = format!("<?php\n{space}const SIZE = 1;\n");
        renamed(&[("a.php", code.as_str())], "a.php", "const |SIZE", next).is_some()
    };
    assert!(!shown("", "PHP_EOL"));
    assert!(!shown("", "E_ALL"));
    // Constants have a case.
    assert!(shown("", "Php_Eol"));
    assert!(shown("namespace App;\n", "PHP_EOL"));
}

#[test]
fn a_private_member_of_the_class_around_comes_before_one_of_a_class_below() {
    let code = "<?php
interface Reads { function read(); }
class Base {
    private $size; private function read() {} private static function make() {} private const ONE = 1;
    function go(Sub $sub, Deep $deep, Reads $any, Far $far, Apart $apart) {
        $sub->read(); $sub->size; $deep->read(); fn() => $sub->read(1); $sub->make();
        $sub::make(); Sub::make(); static::make(); $sub::ONE; $any->read(); $far->read(); $apart->read();
    }
}
class Sub extends Base implements Reads { public $size; public function read() {} public static function make() {} const ONE = 2; }
class Deep extends Sub {}
class Far extends Library { public function read() {} }
class Apart { public function read() {} function out(Sub $sub) { $sub->read(2); } }
trait Taken { private function load() {} function pass(TakesBelow $one, HidesBelow $two) { $one->load(); $two->load(); } }
class Takes { use Taken; function go(TakesBelow $one) { $one->load(1); } }
class TakesBelow extends Takes { public function load() {} }
class Hides { use Taken; public function load() {} }
class HidesBelow extends Hides { public function load() {} }
";
    check(
        &[("a.php", code)],
        &[
            ("$sub->|read();", "", "private function |read"),
            ("$sub->|size", "", "private |$size"),
            ("$deep->|read", "", "private function |read"),
            ("$sub->|read(1)", "", "private function |read"),
            ("$sub->|make", "", "private static function |make"),
            // Behind `::`, the class of the object answers.
            ("$sub::|make", "", "public static function |make"),
            ("Sub::|make", "", "public static function |make"),
            ("$sub::|ONE", "", "const |ONE = 2"),
            // The object can also be one of a class below `Base`.
            ("$any->|read", "likely", "interface Reads { function |read"),
            ("$far->|read", "likely", "class Far extends Library { public function |read"),
            ("$apart->|read", "", "class Apart { public function |read"),
            ("$sub->|read(2)", "", "public $size; public function |read"),
            ("$one->|load();", "likely", "class TakesBelow extends Takes { public function |load"),
            ("$two->|load", "", "class HidesBelow extends Hides { public function |load"),
            ("$one->|load(1)", "", "trait Taken { private function |load"),
        ],
    );
    let files = [("a.php", code)];
    assert_eq!(listed(&files, "a.php", "private function |read"), (3, false));
    // The call on the interface is a use of its method.
    assert_eq!(listed(&files, "a.php", "public $size; public function |read"), (1, true));
}

#[test]
fn a_private_member_takes_no_name_that_a_class_below_has() {
    let code = "<?php
class Base { private function load() {} private function keep() {} function go(Sub $sub) { $sub->read(); } }
class Sub extends Base { public function read() {} public function other() {} }
";
    let files = [("a.php", code)];
    assert_eq!(renamed(&files, "a.php", "private function |load", "read"), None);
    assert_eq!(renamed(&files, "a.php", "private function |load", "other"), None);
    assert_eq!(renamed(&files, "a.php", "private function |load", "fetch"), Some(0));
    // The call would run the private one.
    assert_eq!(renamed(&files, "a.php", "public function |read", "keep"), None);
}

#[test]
fn another_name_for_a_method_of_a_trait_is_a_use_of_it() {
    let traits = "<?php\ntrait Source { public function read() {} public function keep() {} }\ntrait Other { public function read() {} }\n";
    let row = "<?php
class Row { use Source { read as selected; keep as protected; } }
class Both { use Source, Other { Source::read insteadof Other; Other::read as protected second; } function go() { $this->second(); } }
function go(Row $row, Both $both) { $row->selected(); $row->read(); $both->read(); }
";
    let files = [("traits.php", traits), ("row.php", row)];
    // The clauses of both classes, and the three calls.
    assert_eq!(listed(&files, "traits.php", "trait Source { public function |read"), (5, true));
    assert_eq!(listed(&files, "traits.php", "trait Other { public function |read"), (2, true));
    assert_eq!(listed(&files, "traits.php", "public function |keep"), (1, true));
    assert_eq!(renamed(&files, "traits.php", "trait Source { public function |read", "selected"), None);
    assert!(renamed(&files, "traits.php", "trait Source { public function |read", "fetch").is_some());
}

#[test]
fn a_file_shares_its_variables_with_the_code_that_includes_it() {
    let view = "<?php\n$shown = 1;\n$alone = 2;\necho $alone;\n";
    let page = "<?php
function render($kept) { $own = 1; require __DIR__ . '/view.php'; return $shown + $own + $kept; }
function other() { $alone = 3; $row = new Row; return $alone; }
class Row { public function read() {} }
function late() { $row = new Row; include $GLOBALS['any']; $row->read(); }
";
    let files = [("view.php", view), ("page.php", page)];
    let is_complete = |path, quote| listed(&files, path, quote).1;
    assert!(!is_complete("view.php", "|$shown"));
    // `other` includes nothing, and the view has no name of `render`.
    assert!(is_complete("view.php", "|$alone"));
    assert!(is_complete("page.php", "|$own") && is_complete("page.php", "render(|$kept"));
    assert!(is_complete("page.php", "|$alone"));
    let files = [("view.php", "<?php\necho $own, $kept;\n"), ("page.php", page)];
    for quote in ["|$own", "render(|$kept"] {
        assert_eq!(renamed(&files, "page.php", quote, "fresh"), None, "{quote}");
    }
    // The other file can put something else into the variable.
    check(&files, &[("$row->|read", "likely", "function |read")]);
    // Both can give the variable a value.
    for page in ["$shown = 2; include 'view.php';", "$run = fn() => $shown; include 'view.php';", "global $shown; include 'view.php';"] {
        let page = format!("<?php\nfunction render() {{ {page} }}\n");
        assert!(!listed(&[("view.php", view), ("page.php", &page)], "view.php", "|$shown").1, "{page}");
    }
    // Two scripts can be parts of one run.
    let files = [("a.php", "<?php\n$row = 1;\necho $row;\n"), ("b.php", "<?php\necho $row;\n")];
    assert!(!listed(&files, "a.php", "|$row").1);
}

#[test]
fn a_trait_that_nobody_has_read_has_no_second_body() {
    let code = "<?php
trait Sized { public function size() {} abstract public function other(); public $wide; }
class Row { use Sized, \\Far\\Missing; function go() { $this->size(); $this->other(); $this->any(); } }
class Line { use \\Far\\Missing; function size() {} }
";
    check(
        &[("a.php", code)],
        &[
            ("$this->|size", "", "function |size() {} abstract"),
            ("$this->|other", "MissingModule", ""),
            ("$this->|any", "MissingModule", ""),
        ],
    );
}

#[test]
fn only_a_constructor_declares_properties_among_its_parameters() {
    let code = "<?php
class Row {
    function __Construct(public int $size) {}
    function read(public int $wide) { return $this->size + $this->wide; }
}
";
    check(&[("a.php", code)], &[("$this->|size", "", "public int |$size"), ("$this->|wide", "Unsupported", "")]);
}

#[test]
fn only_what_a_type_from_outside_can_need_keeps_its_name() {
    let code = "<?php
use Countable as Sizes;
trait Bridge { use \\Far\\Source; }
class Row extends \\Far\\Base { protected function boot() {} private function own() {} public function testRow() {} }
class Line extends Row { public function draw() {} const SIZE = 1; }
class Rows implements \\Countable, \\JsonSerializable { public function Count() {} public function other() {} }
class Held { use Bridge; public function slot() {} }
class Plain { public function late() {} public function size() {} }
class Below extends Plain implements \\Far\\Sized {}
class Aliased implements Sizes { public function count() {} public function wide() {} }
class RowTest extends \\PHPUnit\\Framework\\TestCase { protected function setUp() {} function client() {} }
";
    for (path, quote, name, is_safe) in [
        ("a.php", "|boot", "start", false),
        ("a.php", "|own", "other", true),
        ("a.php", "|draw", "show", false),
        ("a.php", "|SIZE", "WIDTH", false),
        ("a.php", "function |Count", "size", false),
        ("a.php", "|other", "size", true),
        ("a.php", "|slot", "place", false),
        // `Far\\Sized` can ask for it, and `Below` has it from `Plain`.
        ("a.php", "|late", "early", false),
        ("a.php", "Sizes { public function |count", "size", false),
        ("a.php", "|wide", "broad", true),
        ("a.php", "|setUp", "start", false),
        ("a.php", "|client", "browser", true),
        ("a.php", "|testRow", "testLine", false),
        ("RowTest.php", "|testRow", "testLine", true),
    ] {
        let now = Fixture::new(&[(path, code)]).now();
        let found = rename_references(&now, declared_in(&now, path, code, quote), name, 1);
        let told: Vec<_> = found.doubts.iter().chain(&found.obstacles).map(|doubt| doubt.kind).collect();
        assert_eq!(told.is_empty(), is_safe, "{path} {quote} {told:?}");
    }
}

#[test]
fn a_private_method_has_nothing_to_do_with_one_of_a_class_below() {
    let code = "<?php
class Base { private function go() {} }
class Left extends Base { public function go() {} }
class Right extends Base { public function go() {} }
";
    for quote in ["private function |go", "class Left extends Base { public function |go", "class Right extends Base { public function |go"] {
        assert_eq!(renamed(&[("a.php", code)], "a.php", quote, "run"), Some(0), "{quote}");
    }
}

#[test]
fn a_short_text_has_to_be_spelled_like_a_class_or_a_method() {
    let code = "<?php\nclass Row { function read() {} }\nfunction open() {}\n";
    for (text, is_class, is_method, is_function) in [
        ("'row'", true, true, true),
        ("'Row'", false, true, true),
        ("'\\row'", false, true, true),
        ("'READ'", true, true, true),
        ("'Row::read'", false, false, true),
        ("'OPEN'", true, true, false),
        ("1; /* @depends read */", true, true, true),
        ("1; /** @depends read */", true, false, true),
    ] {
        let other = format!("<?php\n$any = {text};\n");
        let is_complete = |quote| listed(&[("a.php", code), ("b.php", &other)], "a.php", quote).1;
        let found = (is_complete("class |Row"), is_complete("function |read"), is_complete("function |open"));
        assert_eq!(found, (is_class, is_method, is_function), "{text}");
    }
}

#[test]
fn a_trait_inside_of_a_trait_shares_the_name_of_a_base() {
    let code = "<?php
trait Inner { public function foo() { return 1; } }
trait Outer { use Inner; }
class Base { public function foo() { return 2; } }
class C extends Base { use Outer; public function run() { return $this->foo(); } }
class E extends Base { public function run() { return $this->foo(); } }
";
    let now = Fixture::new(&[("t.php", code)]).now();
    for quote in ["Inner { public function |foo", "Base { public function |foo"] {
        let found = rename_references(&now, declared_in(&now, "t.php", code, quote), "bar", 1);
        assert!(found.is_complete() && found.obstacles.is_empty(), "{quote}: {:?} {:?} {:?}", found.doubts, found.obstacles, found.twins);
    }
}

#[test]
fn the_manifest_of_the_code_can_name_a_class_of_another_package() {
    let (kit, other) = (r#"{ "autoload": { "psr-4": { "Kit\\": "../lib/src/" } } }"#, r#"{ "autoload": { "psr-4": { "Lib\\": "src/" } } }"#);
    let user = "<?php\nnew \\Kit\\Row;\n";
    let files = [
        ("lib/composer.json", other),
        ("lib/src/Row.php", "<?php\nnamespace Kit;\nclass Row {}\n"),
        ("app/composer.json", kit),
        ("app/go.php", user),
    ];
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "app/go.php", user, "|Row"), ask(&now, "lib/src/Row.php", files[1].1, "class |Row"));
    let now = Fixture::new(&[files[0], files[1], files[3]]).now();
    assert_ne!(ask(&now, "app/go.php", user, "|Row"), ask(&now, "lib/src/Row.php", files[1].1, "class |Row"));
}

#[test]
fn a_clause_for_a_namespace_leads_to_no_file() {
    let user = "<?php\nuse App\\Kit as K;\nuse App\\Kit\\Row;\nuse Far\\Lib;\nnew K\\Row; new Lib\\Tool; new Row;\n";
    let files = [("kit.php", "<?php\nnamespace App\\Kit;\nclass Row {}\n"), ("user.php", user)];
    let now = Fixture::new(&files).now();
    let file = super::support::file_id(&now, "user.php");
    let facts = now.facts(file).unwrap();
    let kinds = facts.imports.iter().map(|(_, import)| (&*import.from, import.kind == ImportKind::Around));
    let named: Vec<_> = kinds.filter(|(_, is_around)| !is_around).map(|(from, _)| from).collect();
    // The classes behind the two namespaces are needed, and so is the one that has its own clause.
    assert_eq!(named, ["App\\Kit\\Row", "App\\Kit\\Row", "Far\\Lib\\Tool"]);
}

#[test]
fn the_code_of_a_trait_asks_the_classes_that_take_it() {
    let code = "$this->name; $this->suffix(); self::UNIT; static::make();";
    let named = format!("<?php\nnamespace Lib;\ntrait Named {{ public function label() {{ {code} $any->name; }} }}\n");
    let members = "public $name; private function suffix() {} const UNIT = 1; static function make() {}";
    let row = format!("<?php\nnamespace App;\nuse Lib\\Named as Label;\nclass Row {{ use Label; {members} }}\n");
    let asked = [
        ("$this->|name", "|$name"),
        ("$this->|suffix", "function |suffix"),
        ("self::|UNIT", "const |UNIT"),
        ("static::|make", "function |make"),
    ];
    // Another class of the same members that does not take the trait is no answer.
    let decoy = format!("<?php\nnamespace App;\nclass Apart {{ {members} }}\n");
    let heir = "<?php\nnamespace App;\nclass Line { use Between; }\ntrait Between { use \\Lib\\Named; }\n";
    let below = "<?php\nnamespace App;\nclass Low extends Row { use \\Lib\\Named; }\n";
    for other in ["<?php\n", &decoy, heir, below] {
        let files = [("row.php", &*row), ("other.php", other), ("named.php", &*named)];
        for (quote, declared) in asked {
            check(&files, &[(quote, "likely", declared)]);
            let (sites, is_complete) = listed(&files, "row.php", declared);
            assert!(sites == 1 && !is_complete, "{declared} beside {other}: {sites}");
            // A new name is refused, and only goes to what is certain.
            let now = Fixture::new(&files).now();
            let renamed = rename_references(&now, declared_in(&now, "row.php", &row, declared), "other", 1);
            assert!(renamed.sites.is_empty() && !renamed.is_complete(), "{declared} beside {other}");
        }
        check(&files, &[("$any->|name", "UnknownReceiver", "")]);
    }
    // Nobody knows for which of two classes the code runs.
    let second = format!("<?php\nnamespace App;\nclass Second {{ use \\Lib\\Named; {members} }}\n");
    let files = [("row.php", &*row), ("second.php", &*second), ("named.php", &*named)];
    for (quote, declared) in asked {
        check(&files, &[(quote, "MayBeHidden", "")]);
        assert_eq!(listed(&files, "row.php", declared), (0, false), "{declared}");
    }
    // A class that takes the trait later changes the answer.
    let mut project = Fixture::new(&[("row.php", &*row), ("named.php", &*named)]);
    let now = project.edit("second.php", Some(&second));
    assert_ne!(everything(&now), everything(&Fixture::new(&[("row.php", &*row), ("named.php", &*named)]).now()));
    assert_eq!(everything(&now), everything(&project.fresh()));
    let now = project.edit("second.php", None);
    assert_eq!(everything(&now), everything(&project.fresh()));
    // What the trait has itself comes first, and so does what it asks for.
    let own = named.replace("trait Named {", "trait Named { public $name; abstract function suffix();");
    let files = [("row.php", &*row), ("named.php", &*own)];
    check(&files, &[("$this->|name", "", "public |$name; abstract"), ("$this->|suffix", "", "abstract function |suffix")]);
}
