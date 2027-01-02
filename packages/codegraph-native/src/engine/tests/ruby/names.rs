//! What a name means in Ruby files. Each form stands beside something of the same name that it does not mean.

use super::super::support::{ask, file_id, Fixture};
use super::check;
use crate::engine::facts::{is_own_file, DeclKind};

#[test]
fn a_variable_begins_at_its_first_write_and_stays_in_its_method() {
    let main = "row = 1
def size; row; end
class Box
  row = 2
  row += 1
  def fill(row, by = row, *rest, key: by, **more, &block)
    [row, by, rest, key, more, block]
  end
end
later
later = 3
later
row = later
";
    check(&[], main, &[
        // Neither a method nor a class sees the variable of the file.
        ("def size; |row", "External"),
        ("|row += 1", "main.rb:4:3 row"),
        ("by = |row", "main.rb:6:12 row"),
        ("key: |by", "main.rb:6:17 by"),
        ("[|row", "main.rb:6:12 row"),
        ("|rest, key, more", "main.rb:6:28 rest"),
        ("|key, more", "main.rb:6:34 key"),
        ("|more, block]", "main.rb:6:45 more"),
        ("|block]", "main.rb:6:52 block"),
        // Before its first write, the word is a call.
        ("end\n|later\n", "External"),
        ("3\n|later", "main.rb:11:1 later"),
        ("|row = later", "main.rb:1:1 row"),
    ]);
}

#[test]
fn a_block_sees_the_variables_around_it_and_keeps_its_own() {
    let main = "total = 0
rows.each do |row, (left, *right), at: 1; total|
  total = row + left + right + at
  inner = total
end
rows.each { |row| total += row; inner }
adds = ->(row) { total + row }
rows.map { it + _1 }
total -1
";
    check(&[], main, &[
        ("  |total = row", "main.rb:2:43 total"),
        ("+ |left", "main.rb:2:21 left"),
        ("+ |right", "main.rb:2:28 right"),
        ("+ |at", "main.rb:2:36 at"),
        ("| |total += row", "main.rb:1:1 total"),
        ("+= |row", "main.rb:6:14 row"),
        ("; |inner", "Unresolved(UnknownReceiver)"),
        ("{ |total + row", "main.rb:1:1 total"),
        ("+ |row }", "main.rb:7:11 row"),
        ("{ |it +", "NotAReference"),
        // No call with the argument `-1`.
        ("|total -1", "main.rb:1:1 total"),
    ]);
}

#[test]
fn every_form_that_gives_a_value_declares_the_variable() {
    let main = "first, (second, *others), @third = list
begin
rescue Error => error
  error
end
for left, right in pairs do left; end
case value
in {name:, size: [width, *rest] => whole} if name
  [name, width, rest, whole]
in Row(at) | ^first
  at
end
value => {found:}
found
text = <<~TEXT + other
  #{first} #{unseen = second}
TEXT
unseen
{first:, other:}
{ first => { left: 1 } }
";
    check(&[], main, &[
        ("  |error", "main.rb:3:17 error"),
        ("do |left", "main.rb:6:5 left"),
        ("if |name", "main.rb:8:5 name"),
        ("|width, rest", "main.rb:8:19 width"),
        ("|rest, whole", "main.rb:8:27 rest"),
        ("|whole]", "main.rb:8:36 whole"),
        ("^|first", "main.rb:1:1 first"),
        ("  |at\n", "main.rb:10:8 at"),
        ("}\n|found", "main.rb:13:11 found"),
        ("#{|first}", "main.rb:1:1 first"),
        ("= |second}", "main.rb:1:9 second"),
        ("TEXT\n|unseen", "main.rb:16:14 unseen"),
        // Without a value, a key stands for the variable of the name.
        ("{|first:", "main.rb:1:1 first and Unresolved(UnknownReceiver)"),
        ("|other:}", "External and Unresolved(UnknownReceiver)"),
        ("|first =>", "main.rb:1:1 first"),
        ("|left: 1", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_constant_is_looked_for_in_the_modules_around_then_above_the_innermost_then_at_the_top() {
    let kit = "module Tools; LIMIT = 3; FAR = 4; end
class Base; LIMIT = 5; DEEP = 6; end
LIMIT = 0; WIDE = 7; FAR = 8
module Kit; SIZE = 1; end
";
    let main = "module Kit
  class Box < Base
    include Tools
    [SIZE, LIMIT, DEEP, WIDE, Box, ::LIMIT, Kit::SIZE, Gone]
  end
  module Deep
    class Low; [LIMIT, SIZE, FAR]; end
  end
end
class Kit::Lid
  [SIZE, WIDE, Lid]
end
";
    check(&[("kit.rb", kit)], main, &[
        ("[|SIZE, LIMIT", "kit.rb:4:13 SIZE"),
        ("SIZE, |LIMIT", "kit.rb:1:15 LIMIT"),
        ("|DEEP, WIDE", "kit.rb:2:24 DEEP"),
        ("|WIDE, Box", "kit.rb:3:12 WIDE"),
        ("WIDE, |Box", "main.rb:2:9 Box"),
        ("::|LIMIT", "kit.rb:3:1 LIMIT"),
        ("Kit::|SIZE", "kit.rb:4:13 SIZE"),
        // Nobody in the project has it, so it comes from a gem or from Ruby.
        ("|Gone]", "External"),
        // What the class around includes is no constant for a class further in.
        ("[|LIMIT, SIZE", "kit.rb:3:1 LIMIT"),
        ("LIMIT, |SIZE, FAR", "kit.rb:4:13 SIZE"),
        ("|FAR]", "kit.rb:3:22 FAR"),
        // `class Kit::Lid` stands in no `module Kit`.
        ("[|SIZE, WIDE", "External"),
        ("|Lid]", "External"),
    ]);
}

#[test]
fn each_part_of_a_module_and_each_value_of_a_constant_counts() {
    let kit = "class Box; end\nBox::LID = 1\nMODE = 1\n";
    let main = "class Box < Other; LID; end
MODE = 2 unless defined?(MODE)
Point = Struct.new(:left) do
  SIDE = 1
  def far(by) = @far = by
end
class Point; def near = @far; end
Alias = Box
[Alias::LID, Point, SIDE]
case left when Box, ::Box then 1 end
";
    check(&[("kit.rb", kit)], main, &[
        ("class |Box", "main.rb:1:7 Box"),
        ("; |LID", "kit.rb:2:6 LID"),
        ("when |Box", "main.rb:1:7 Box + kit.rb:1:7 Box"),
        ("::|Box", "main.rb:1:7 Box + kit.rb:1:7 Box"),
        ("(|MODE", "kit.rb:3:1 MODE + main.rb:2:1 MODE"),
        ("Alias::|LID", "kit.rb:2:6 LID"),
        ("LID, |Point", "main.rb:3:1 Point + main.rb:7:7 Point"),
        // The block makes a class, and its constants belong to what is written around it.
        ("|SIDE]", "main.rb:4:3 SIDE"),
        ("near = |@far", "main.rb:5:17 @far"),
    ]);
}

#[test]
fn a_method_and_a_constant_of_one_name_are_two_things() {
    let main = "class Row; end\ndef Row(of) = of\nRow.new\nRow(1)\n";
    check(&[], main, &[("\n|Row.new", "main.rb:1:7 Row"), ("\n|Row(1)", "main.rb:2:5 Row")]);
}

#[test]
fn the_variable_of_an_object_belongs_to_its_class_and_those_above() {
    let kit = "class Base\n  def initialize; @name = 1; @@count = 0; end\n  @name = 2\nend\n";
    let main = "class Box < Base
  @kept = {}
  def read = [@name, @kept, @@count, @late, @gone]
  def write; @late ||= 1; @late = 2; end
  def self.all = [@kept, @@count, @late]
  class << self
    def each = @kept
  end
  before { @near = @late }
  def near = @near
end
class Other; def read = [@name, @late]; end
@name = 3
puts @name, $level, $stdout
$level = 4
def log = $level
";
    check(&[("kit.rb", kit)], main, &[
        ("[|@name, @kept", "kit.rb:2:19 @name"),
        // The class has a variable of its own under the name.
        ("|@kept, @@count, @late, @gone", "Unresolved(NoSuchMember)"),
        ("|@@count, @late, @gone", "kit.rb:2:30 @@count"),
        ("|@late, @gone", "main.rb:4:14 @late"),
        ("|@gone", "Unresolved(NoSuchMember)"),
        ("|@late = 2", "main.rb:4:14 @late"),
        ("all = [|@kept", "main.rb:2:3 @kept"),
        ("|@@count, @late]\n  class", "kit.rb:2:30 @@count"),
        ("|@late]\n  class", "Unresolved(NoSuchMember)"),
        ("each = |@kept", "main.rb:2:3 @kept"),
        ("near = |@near", "main.rb:9:12 @near"),
        ("@near = |@late", "main.rb:4:14 @late"),
        ("read = [|@name, @late]; end", "Unresolved(NoSuchMember)"),
        ("puts |@name", "main.rb:13:1 @name"),
        ("|$level, $stdout", "main.rb:15:1 $level"),
        ("|$stdout", "External"),
        ("log = |$level", "main.rb:15:1 $level"),
    ]);
}

#[test]
fn nobody_owns_the_variables_of_a_block_that_runs_elsewhere() {
    let main = "class Box
  def fill = @size = 1
  other.instance_eval { @size }
  class_eval { @size = 2 }
  def other.size = @size
end
";
    check(&[], main, &[
        ("{ |@size }", "Unresolved(UnknownReceiver)"),
        ("other.size = |@size", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_module_that_only_stands_in_front_of_others_is_one_all_the_same() {
    let kit = "class Kit::Deep::Box; LID = 1; end\nclass Kit::Deep::Far::Low; end\nclass Deep::Box; end\n";
    let main = "module Kit
  class User < Deep::Box
    [Deep::Box, Kit::Deep::Far::Low, ::Deep::Box, LID, Deep::Gone, Gone::Box]
  end
end
class Own < Kit::Deep::Box; LID; end
";
    check(&[("kit.rb", kit)], main, &[
        ("[Deep::|Box", "kit.rb:1:18 Box"),
        ("Far::|Low", "kit.rb:2:23 Low"),
        ("::Deep::|Box, LID", "kit.rb:3:13 Box"),
        ("|LID, Deep", "kit.rb:1:23 LID"),
        ("Deep::|Gone", "External"),
        ("Gone::|Box", "External"),
        ("|LID; end", "kit.rb:1:23 LID"),
    ]);
}

#[test]
fn a_text_that_the_parser_lost_gives_its_methods_to_nobody() {
    // Nothing stands behind `&`, which hands the block on.
    let line = "tag.div class: \"x\", &";
    let whole = format!("class Kit\n  def show(&)\n    {line}\n  end\n  def fill = @size = 1\nend\n");
    let branches = format!(
        "class Kit\n  def show(width, &)\n    if width\n      {line}\n    else\n      {line}\n    end\n  end\n  \
         def fill\n    @size = 1\n  end\nend\n"
    );
    // Without one of its words `end` the class falls apart.
    let torn = "class Kit\n  def show\n    if width\n      1\n  end\n  def fill\n    @size = 1\n  end\nend\n";
    let main = "def near = @size\n@size = 2\n";
    let files = [("whole.rb", &whole[..]), ("branches.rb", &branches), ("torn.rb", torn), ("main.rb", main)];
    let now = Fixture::new(&files).now();
    let of_file = |path: &str| {
        let facts = now.facts(file_id(&now, path)).unwrap();
        let methods = facts.decls.iter().filter(|(_, decl)| decl.kind == DeclKind::Function);
        methods.map(|(_, decl)| is_own_file(decl.container)).collect::<Vec<_>>()
    };
    assert_eq!((of_file("whole.rb"), of_file("branches.rb")), (vec![false, false], vec![false, false]));
    assert_eq!(of_file("torn.rb"), [true, true]);
    // The variable of nobody is none of the program's own object.
    assert_eq!(ask(&now, "main.rb", main, "near = |@size"), ["main.rb:2:1 @size"]);
}

#[test]
fn a_part_that_nobody_can_read_leaves_the_rest_as_it_is() {
    let main = "class Box\n  SIDE = 1\n  def f(\n  end\nend\nclass Lid; SIZE = 1; def go = [SIZE, Box]; end\n";
    let found = |quote: &str| ask(&Fixture::new(&[("main.rb", main)]).now(), "main.rb", main, quote);
    assert_eq!(found("[|SIZE, Box"), ["main.rb:6:12 SIZE"]);
}

#[test]
fn a_constant_at_the_top_is_only_likely_in_a_module_that_others_fill() {
    let kit = "module Kit\n  VERB = 1\n  def self.go = [SIZE, VERB, Kit::VERB]\nend\nSIZE = 2\n";
    let asked = |main: &str, quote: &str| ask(&Fixture::new(&[("kit.rb", kit), ("main.rb", main)]).now(), "kit.rb", kit, quote);
    // The project declares whatever it reads from the module, also one that only stands in front of another name.
    let whole = "Kit::VERB\nclass Kit::Deep::Box; end\nKit::Deep\nSIZE\nOther::GONE\n";
    assert_eq!(asked(whole, "[|SIZE"), ["kit.rb:5:1 SIZE"]);
    let filled = "Kit::GONE\nSIZE\n";
    assert_eq!(asked(filled, "[|SIZE"), ["one of kit.rb:5:1 SIZE"]);
    assert_eq!(asked(filled, "|VERB, Kit"), ["kit.rb:2:3 VERB"]);
    assert_eq!(asked(filled, ", |Kit::VERB"), ["kit.rb:1:8 Kit"]);
    // What stands above the module gives it the constant. The rule asks no further, so this one counts as filled too.
    let base = "class Base; DEEP = 1; end\nclass Low < Base; def go = SIZE; end\nLow::DEEP\nSIZE = 2\n";
    check(&[], base, &[("Low::|DEEP", "main.rb:1:13 DEEP"), ("= |SIZE", "one of main.rb:4:1 SIZE")]);
    // Nothing stands around this one.
    check(&[("kit.rb", kit)], filled, &[("\n|SIZE", "kit.rb:5:1 SIZE"), ("Kit::|GONE", "External")]);
}

#[test]
fn a_module_that_another_file_names_has_what_stands_above_it() {
    let kit = "class Base; class Part; def size = 1; end; end\nclass Kit < Base; end\nclass Lid < Kit::Part; end\n";
    check(&[("kit.rb", kit)], "class Low < Lid; def go = size; end\nKit::Part\n", &[
        ("go = |size", "kit.rb:1:29 size"),
        ("Kit::|Part", "kit.rb:1:19 Part"),
    ]);
}

#[test]
fn a_module_leads_to_its_part_in_the_file_first() {
    let part = |name: &str| format!("module Kit\n  {name} = 1\nend\n");
    let (one, two) = (part("ONE"), part("TWO"));
    let nests = "module Kit\n  class Deep; end\nend\n";
    let main = "module Kit\n  THREE = 1\nend\nKit.go\n";
    let first = |files: &[(&str, &str)], text: &str| {
        let all: Vec<_> = files.iter().copied().chain([("main.rb", text)]).collect();
        ask(&Fixture::new(&all).now(), "main.rb", text, "|Kit.go").join(" ")
    };
    let all = [("a.rb", nests), ("b.rb", &*one), ("z.rb", &*two)];
    assert!(first(&all, main).contains("main.rb:1:8 Kit"), "{}", first(&all, main));
    assert!(first(&all, main).split("main.rb").next().unwrap().len() < 10, "{}", first(&all, main));
    // Elsewhere one with members of its own says more than one that only holds others.
    let elsewhere = first(&all, "Kit.go\n");
    assert!(elsewhere.find("b.rb") < elsewhere.find("a.rb"), "{elsewhere}");
}

#[test]
fn a_variable_before_a_bracket_or_a_sign_is_no_call() {
    let main = "def size(at = 0) = at\ndef go(size, at)\n  [size [at], size -at, size *at, size(at), size, (size !at)]\nend\ndef far(at) = [size([at]), size [at]]\n";
    let (method, variable) = ("main.rb:1:5 size", "main.rb:2:8 size");
    check(&[], main, &[
        ("  [|size [at]", variable),
        ("|size -at", variable),
        ("|size *at", variable),
        ("|size(at)", method),
        ("size(at), |size", variable),
        ("(|size !at)", method),
        ("= [|size([at])", method),
        ("]), |size [at]", method),
    ]);
}

#[test]
fn of_several_definitions_the_one_of_a_required_file_comes_first() {
    let part = "class Box\n  def size = 1\nend\n";
    let main = "require_relative 'real'\nBox.new.size\n";
    let of_real = "real.rb:1:7 Box + decoy.rb:1:7 Box";
    check(&[("decoy.rb", part), ("real.rb", part)], main, &[("|Box.new", of_real), ("new.|size", "one of real.rb:2:7 size + decoy.rb:2:7 size")]);
}
