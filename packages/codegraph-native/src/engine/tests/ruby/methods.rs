//! Which method a call means in Ruby files. Each form stands beside a method of the same name that it does not mean.

use super::super::support::{ask, uses_of, Fixture};
use super::check;
use crate::engine::answers::Purpose;

/// The places that use what is declared at the character behind `|`, or can use it. Every list is open so far.
fn used(files: &[(&str, &str)], path: &str, quote: &str) -> Vec<String> {
    let now = Fixture::new(files).now();
    let source = files.iter().find(|(each, _)| *each == path).unwrap().1;
    let mut found = uses_of(&now, path, source, quote, Purpose::Read);
    // The doubt about the list itself stands at the declaration.
    let before = &source[..source.find(&quote.replace('|', "")).unwrap() + quote.find('|').unwrap()];
    let own = format!("{path}:{}:{} ", before.matches('\n').count() + 1, before.len() - before.rfind('\n').map_or(0, |at| at + 1) + 1);
    found.retain(|each| !each.contains(&own));
    found.into_iter().map(|each| each.replace("OpenUse(SeveralMembers)", "can be").replace("OpenUse(Unsupported)", "can be")).collect()
}

#[test]
fn a_call_on_self_asks_the_class_then_what_it_includes_then_the_class_above() {
    let kit = "module Loud; def shout = 1; def name = 2; def rank = 3; end
module Late; def rank = 4; end
class Base; def name = 5; def size = 6; def self.make = 7; end
class Other; def size = 8; def far = 9; end
";
    let main = "class Box < Base
  include Loud
  include Late
  def size = 1
  def go
    size
    self.name
    shout(1)
    rank
    far
    [1].each { |each| size }
  end
  def self.go = [make, size, new]
end
";
    check(&[("kit.rb", kit)], main, &[
        ("\n    |size\n", "main.rb:4:7 size"),
        ("self.|name", "kit.rb:1:33 name"),
        ("|shout(1)", "kit.rb:1:18 shout"),
        // The module that is included last comes first.
        ("\n    |rank", "kit.rb:2:18 rank"),
        ("\n    |far", "External"),
        ("| |size }", "main.rb:4:7 size"),
        // The class itself has other methods than its objects.
        ("[|make", "kit.rb:3:50 make"),
        ("make, |size", "External"),
        (", |new]", "External"),
    ]);
}

#[test]
fn prepend_comes_first_and_extend_is_for_the_class() {
    let main = "module Loud; def name = 1; def make = 2; end
class Box
  prepend Loud
  extend Loud
  def name = 3
  def go = name
  def self.go = [name, make]
end
class Lid
  extend Loud
  def name = 4
  def go = [name, make]
end
Box.name
Lid.make
Lid.gone
";
    check(&[], main, &[
        ("def go = |name", "main.rb:1:18 name"),
        ("self.go = [|name", "main.rb:1:18 name"),
        ("name, |make]\nend\nclass Lid", "main.rb:1:32 make"),
        ("def go = [|name", "main.rb:11:7 name"),
        ("[name, |make]\nend\nBox", "External"),
        ("Box.|name", "main.rb:1:18 name"),
        ("Lid.|make", "main.rb:1:32 make"),
        ("Lid.|gone", "External"),
    ]);
}

#[test]
fn a_class_has_its_methods_from_every_file_and_the_last_definition_of_one_counts() {
    let first = "class Box; def size = 1; def name = 2; end\ndef helper = 1\n";
    let second = "class Box; def name = 3; end\ndef helper = 2\n";
    let main = "class Box
  def go = [size, name, twice, once, helper, own]
  def twice = 1
  def twice = 2
  if RUBY
    def once = 1
  else
    def once = 2
  end
end
def own = 1
";
    check(&[("first.rb", first), ("second.rb", second)], main, &[
        ("[|size", "first.rb:1:16 size"),
        // Nobody says here which file runs last.
        (", |name", "one of first.rb:1:30 name + second.rb:1:16 name"),
        (", |twice", "main.rb:4:7 twice"),
        (", |once", "one of main.rb:6:9 once + main.rb:8:9 once"),
        (", |helper", "one of first.rb:2:5 helper + second.rb:2:5 helper"),
        (", |own]", "main.rb:11:5 own"),
    ]);
    // A file with a method of its own outside of every class most likely means that one.
    let now = Fixture::new(&[("first.rb", "def run = 1\nrun\n"), ("second.rb", "def run = 2\n")]).now();
    assert_eq!(ask(&now, "first.rb", "def run = 1\nrun\n", "\n|run"), ["first.rb:1:5 run"]);
}

#[test]
fn the_level_of_the_class_has_every_way_to_write_it() {
    let main = "module Kit
  module_function
  def pour = 1
end
module Mime
  def type = 1
  module_function :type
end
module Own
  extend self
  def pour = 2
  def go = pour
end
module Rails
  class_methods do
    def find = 3
  end
end
module Plain; extend ActiveSupport::Concern
  module ClassMethods; def seek = 4; end
end
module Deep; extend ActiveSupport::Concern
  include Late
end
module Late; extend ActiveSupport::Concern; module ClassMethods; def late = 6; end; end
class Box
  include Rails
  include Plain
  include Deep
  class << self
    attr_accessor :size
    def make = size
    alias build make
  end
  def self.size!; self.size = 1; end
  def size = 5
  def go = self.class.make
end
Kit.pour; Mime.type; Own.pour; Box.find; Box.seek; Box.late; Box.build; Box.size
";
    check(&[], main, &[
        ("Kit.|pour", "main.rb:3:7 pour"),
        ("Mime.|type", "main.rb:6:7 type"),
        ("Own.|pour", "main.rb:11:7 pour"),
        ("def go = |pour", "main.rb:11:7 pour"),
        ("Box.|find", "main.rb:16:9 find"),
        ("Box.|seek", "main.rb:20:28 seek"),
        ("Box.|late", "main.rb:25:70 late"),
        ("Box.|build", "main.rb:33:11 build"),
        ("alias build |make", "main.rb:32:9 make"),
        ("Box.|size", "main.rb:31:20 size"),
        ("make = |size", "main.rb:31:20 size"),
        ("self.|size = 1", "main.rb:31:20 size"),
        ("self.class.|make", "main.rb:32:9 make"),
    ]);
}

#[test]
fn a_word_makes_readers_and_writers_and_the_symbol_declares_them() {
    let main = "class Box
  attr_reader :size, :name
  attr_writer :lid
  attr_accessor :row, \"text\"
  attr_reader *%i[deep wide]
  alias_method :width, :size
  define_method(:pour) { size }
  def name=(value); @name = value; end
  def lid = @lid
  def go
    self.name = [size, name, lid]
    self.lid = 1
    self.row = row
    self.row ||= text
    self.size = 2
    [deep, width, pour]
  end
end
";
    check(&[], main, &[
        ("[|size, name", "main.rb:2:16 size"),
        ("size, |name, lid", "main.rb:2:23 name"),
        // A writer of its own is another method than the reader.
        ("self.|name =", "main.rb:8:7 name"),
        ("name, |lid]", "main.rb:9:7 lid"),
        ("self.|lid = 1", "main.rb:3:16 lid"),
        ("self.|row = row", "main.rb:4:18 row"),
        ("row = |row", "main.rb:4:18 row"),
        ("self.|row ||=", "main.rb:4:18 row"),
        ("= |text\n", "main.rb:4:24 text"),
        ("self.|size = 2", "External"),
        ("[|deep", "main.rb:5:19 deep"),
        ("deep, |width", "main.rb:6:17 width"),
        (":width, :|size", "main.rb:2:16 size"),
        ("|pour]", "main.rb:7:18 pour"),
        ("{ |size }", "main.rb:2:16 size"),
    ]);
}

#[test]
fn a_block_can_run_for_somebody_else() {
    let main = "class Box
  before { size }
  before { make }
  def size = 1
  def self.make = 2
  def both = 3
  def self.both = 4
  before { both }
  before { gone }
  def yields; yield; end
  def hands(&block) = other.instance_exec(&block)
  def go
    yields { size }
    hands { size }
    outside { size }
    loop { size }
    other.each { size }
    other.instance_eval { size }
    outside { gone }
    loop { gone }
    -> { size + gone }
  end
  it { def helper = 1; helper }
end
";
    check(&[], main, &[
        // For an object of the class, and else for the class.
        ("before { |size", "main.rb:4:7 size"),
        ("before { |make", "main.rb:5:12 make"),
        ("before { |both", "one of main.rb:6:7 both + main.rb:7:12 both"),
        ("before { |gone", "Unresolved(UnknownReceiver)"),
        ("yields { |size", "main.rb:4:7 size"),
        ("hands { |size", "one of main.rb:4:7 size"),
        ("outside { |size", "one of main.rb:4:7 size"),
        ("loop { |size", "main.rb:4:7 size"),
        ("each { |size", "main.rb:4:7 size"),
        ("instance_eval { |size", "Unresolved(UnknownReceiver)"),
        ("outside { |gone", "Unresolved(UnknownReceiver)"),
        ("loop { |gone", "Unresolved(UnknownReceiver)"),
        ("-> { |size", "main.rb:4:7 size"),
        ("size + |gone", "Unresolved(UnknownReceiver)"),
        ("= 1; |helper", "main.rb:23:12 helper"),
    ]);
}

#[test]
fn a_group_of_tests_is_a_class_below_the_group_around_it() {
    let main = "def shared = 0
describe \"a box\" do
  let(:box) { size }
  let(:size) { 1 }
  let(:row) { 1 }
  def fill = box
  it { [box, lid, shared, expect] }
  context \"with a lid\" do
    let(:lid) { size }
    let(:row) { 2 }
    before { @lid = lid }
    it { [size, row, fill, @lid] }
  end
  it { row }
end
RSpec.describe \"another\" do
  let(:size) { 3 }
  it { [size, box] }
end
";
    check(&[], main, &[
        ("let(:box) { |size", "main.rb:4:8 size"),
        ("fill = |box", "main.rb:3:8 box"),
        ("[|box, lid", "main.rb:3:8 box"),
        // Only the group further in has it.
        ("box, |lid", "one of main.rb:9:10 lid"),
        ("|shared, expect", "main.rb:1:5 shared"),
        ("|expect]", "Unresolved(UnknownReceiver)"),
        ("[|size, row", "main.rb:4:8 size"),
        ("size, |row", "main.rb:10:10 row"),
        ("row, |fill", "main.rb:6:7 fill"),
        ("fill, |@lid", "main.rb:11:14 @lid"),
        // Each group runs the tests of the one around it with what it has itself.
        ("it { |row }", "one of main.rb:5:8 row + main.rb:10:10 row"),
        ("[|size, box", "main.rb:17:8 size"),
        ("size, |box]", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_module_asks_whoever_includes_it() {
    let kit = "module Loud\n  def go = [name, gone, @size, own]\n  def own = 1\nend\nmodule Quiet; def go = [name, puts]; end\n";
    let box_ = "class Base; def name = 1; end\nclass Box < Base; include Loud; def initialize = @size = 1; end\n";
    let asked = |files: &[(&str, &str)], quote: &str| ask(&Fixture::new(files).now(), "kit.rb", kit, quote);
    let one = [("kit.rb", kit), ("box.rb", box_)];
    assert_eq!(asked(&one, "Loud\n  def go = [|name"), ["one of box.rb:1:17 name"]);
    assert_eq!(asked(&one, "|gone"), ["Unresolved(MayBeHidden)"]);
    assert_eq!(asked(&one, "|@size"), ["one of box.rb:2:50 @size"]);
    assert_eq!(asked(&one, "|own]"), ["kit.rb:3:7 own"]);
    // Nobody includes this one.
    assert_eq!(asked(&one, "Quiet; def go = [|name"), ["Unresolved(MayBeHidden)"]);
    let two = [one[0], one[1], ("lid.rb", "class Lid; include Loud; def name = 2; def own = 3; end\n")];
    assert_eq!(asked(&two, "Loud\n  def go = [|name"), ["one of lid.rb:1:30 name + box.rb:1:17 name"]);
    assert_eq!(asked(&two, "|own]"), ["one of kit.rb:3:7 own + lid.rb:1:44 own"]);
}

#[test]
fn a_call_above_belongs_to_the_method_of_every_class_below() {
    let base = "class Reader
  def go = extract
  def self.build = kind
end
class Text < Reader; def extract = 1; def self.kind = 2; end
class Page < Text; def extract = 3; end
class Image < Reader; def extract = 4; def kind = 5; end
class Other; def extract = 6; def go = extract; end
class Lone < Reader; def alone = 7; end
class Pair < Reader; def alone = 8; def run = alone; end
";
    let at = |quote: &str| used(&[("main.rb", base)], "main.rb", quote);
    for class in ["Text < Reader; def |extract", "Page < Text; def |extract", "Image < Reader; def |extract"] {
        assert_eq!(at(class), ["can be main.rb:2:12 extract"], "{class}");
    }
    // The class above only calls its own, and so does each of two classes beside each other.
    assert_eq!(at("Other; def |extract"), ["main.rb:8:40 extract"]);
    assert_eq!(at("Lone < Reader; def |alone"), Vec::<String>::new());
    assert_eq!(at("Pair < Reader; def |alone"), ["main.rb:10:47 alone"]);
    // The class itself and its objects are two levels.
    assert_eq!(at("def self.|kind"), ["can be main.rb:3:20 kind"]);
    assert_eq!(at("extract = 4; def |kind"), Vec::<String>::new());
}

#[test]
fn a_receiver_that_nobody_knows_leaves_the_call_open() {
    let main = "class Box; def only_one = 1; def go(row) = [row.only_one, @lid.only_one, make.only_one]; end\n";
    check(&[], main, &[
        ("row.|only_one", "Unresolved(UnknownReceiver)"),
        ("@lid.|only_one", "Unresolved(UnknownReceiver)"),
        ("make.|only_one", "Unresolved(UnknownReceiver)"),
    ]);
    // Code works out what the class includes, and it can have the name as well.
    let main = "class Base; def size = 1; end\nclass Box < Base; include(pick); def lid = 2; def go = [size, lid, gone]; end\n";
    check(&[], main, &[
        ("[|size", "one of main.rb:1:17 size"),
        (", |lid", "main.rb:2:38 lid"),
        (", |gone", "Unresolved(Unsupported)"),
    ]);
    // One that a gem brings is no doubt about what the project has.
    let main = "class Base; def size = 1; end\nclass Box < Base; include Gem::Kit; def go = size; end\n";
    check(&[], main, &[("go = |size", "main.rb:1:17 size")]);
}

#[test]
fn a_class_below_can_stand_in_another_file_and_under_a_longer_name() {
    let base = "class Kit::Out::Base < Gem::Base\n  def go = started(1)\n  def self.build = kind\nend\n";
    let text = "class Kit::Out::Text < Kit::Out::Base\n  def self.build = 1\n  private\n    def started(row) = row\n  def self.kind = 2\nend\n";
    let kit = "module Kit; end\n";
    let page = "class Kit::Out::Page < Kit::Out::Base\n  def started(row) = 1\nend\n";
    let now = Fixture::new(&[("base.rb", base), ("kit.rb", kit), ("page.rb", page), ("text.rb", text)]).now();
    assert_eq!(ask(&now, "base.rb", base, "|started"), ["one of page.rb:2:7 started + text.rb:4:9 started"]);
    assert_eq!(ask(&now, "base.rb", base, "= |kind"), ["one of text.rb:5:12 kind"]);
}

#[test]
fn a_method_of_the_object_outside_of_every_class_is_for_every_file_there() {
    let kit = "def self.setup = 1\nclass Box; def go = setup; end\n";
    let main = "setup\nclass Lid\n  include Kit::Gone\n  def go = setup\nend\n";
    check(&[("kit.rb", kit)], main, &[("|setup\nclass", "kit.rb:1:10 setup"), ("go = |setup", "External"), ("Kit::|Gone", "External")]);
}

#[test]
fn new_leads_to_what_sets_the_object_up() {
    let main = "class Base; def initialize(a) = @a = a; end
class Box < Base
  def self.build = new(1)
  def twin = self.class.new(2)
end
class Lid < Box; def initialize = super(3); end
class Odd; def initialize; end; def self.new = 1; end
class Bare; end
class Odder < Base; class << self; alias build new; end; end
Box.new(1); Odd.new; Bare.new; Gone.new; Lid.new
";
    check(&[], main, &[
        ("Box.|new", "main.rb:1:17 initialize"),
        ("Odd.|new", "main.rb:7:42 new"),
        ("Bare.|new", "External"),
        ("alias build |new", "External"),
        ("Gone.|new", "External"),
        ("Lid.|new", "main.rb:6:22 initialize"),
        ("build = |new", "one of main.rb:1:17 initialize + main.rb:6:22 initialize"),
        ("class.|new", "one of main.rb:1:17 initialize + main.rb:6:22 initialize"),
    ]);
}

#[test]
fn a_block_can_go_on_to_another_method_of_the_project() {
    let main = "# A comment does not move the calls.
class Page
  def size = 1
  def near(&block) = [run(1, &block), 2]
  def run(_) = yield
  def twice(&block) = block ? near(&block) : twice(&block)
  def far(&block) = gone(&block)
  def foreign(&block) = given.near(&block)
  def go
    near { size }
    twice { size }
    far { size }
    foreign { size }
  end
end
";
    check(&[], main, &[
        ("near { |size", "main.rb:3:7 size"),
        ("twice { |size", "main.rb:3:7 size"),
        ("far { |size", "one of main.rb:3:7 size"),
        // As `rows.each { size }` does.
        ("foreign { |size", "main.rb:3:7 size"),
    ]);
}

#[test]
fn a_block_of_a_module_can_define_for_whoever_includes_it() {
    let main = "module Mail
  included do
    scope :open, -> { 1 }
    def self.all = 2
    def one = 3
  end
end
class User; include Mail; end
class Lid; end
User.open
User.all
User.new.one
Mail.open
Lid.open
";
    check(&[], main, &[
        ("User.|open", "main.rb:3:12 open"),
        ("User.|all", "main.rb:4:14 all"),
        ("new.|one", "main.rb:5:9 one"),
        ("Mail.|open", "External"),
        ("Lid.|open", "External"),
    ]);
}

#[test]
fn a_second_name_is_that_of_the_method_from_before() {
    let main = "class Mail
  def deliver = 1
  alias_method :original, :deliver
  alias second deliver
  def deliver = original
  alias_method :last, :deliver
end
Mail.new.original
";
    let before = "main.rb:2:7 deliver";
    let forms = [("original, :|deliver", before), ("second |deliver", before), ("last, :|deliver", "main.rb:5:7 deliver")];
    check(&[], main, &forms);
    // Another file can have replaced it by then.
    let other = ("other.rb", "class Mail; def deliver = 3; end\n");
    check(&[other], main, &[("original, :|deliver", "one of main.rb:2:7 deliver")]);
    // The one that is copied comes from a gem, from above or from another file, and only the later one is here.
    let later = "class Mail < Base\n  alias_method :original, :deliver\n  def deliver = original\nend\n";
    check(&[], later, &[("original, :|deliver", "Unresolved(UnknownReceiver)")]);
    let list = used(&[("main.rb", later)], "main.rb", "def |deliver");
    assert!(list.iter().any(|each| each.contains("main.rb:2:28")), "{list:?}");
}

/// Who declares the name decides which classes below are looked at, however it gets there.
#[test]
fn a_class_below_can_get_the_method_in_many_ways() {
    let base = "class Base\n  def go = size\n  def size = 1\nend\nmodule Kit; def size = 2; end\n";
    let both = |line: u32, column: u32| format!("one of main.rb:3:7 size + main.rb:{line}:{column} size");
    let forms = [
        ("class Low < Base; def size = 3; end", both(6, 23)),
        ("class Low < Base; attr_reader :size; end", both(6, 32)),
        ("class Low < Base; include Kit; end", both(5, 17)),
        ("module Mid; include Kit; end\nclass Low < Base; include Mid; end", both(5, 17)),
        ("class Low < Base; include(Module.new { def size = 3 }); end", both(6, 44)),
        // It comes after the class, or belongs to another one.
        ("class Base; include Kit; end", "main.rb:3:7 size".into()),
        ("class Top; include Kit; end\nclass Lid; def size = 4; end\nclass Low < Base; def self.size = 5; end", "main.rb:3:7 size".into()),
    ];
    for (more, expected) in &forms {
        let main = format!("{base}{more}\n");
        assert_eq!(ask(&Fixture::new(&[("main.rb", &main)]).now(), "main.rb", &main, "go = |size").join(" and "), *expected, "{more}");
    }
}
