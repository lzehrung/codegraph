//! Of what class a value is, and what a call names besides its method. Each form stands beside something of the same name
//! that it does not mean.

use super::super::support::{ask, Fixture};
use super::check;

const KIT: &str = "class Row
  def size = 1
  def twin = self
  def self.build = new
  def self.made(flag)
    row = Row.new
    return row if flag
    nil
  end
end
class Deep < Row
  def size = 2
end
class Decoy
  def size = 3
end
";
const ROW: &str = "kit.rb:2:7 size";
const DEEP: &str = "kit.rb:12:7 size";
const DECOY: &str = "kit.rb:15:7 size";

/// What the name behind the last `|` of a text means.
fn meant(text: &str) -> String {
    let (before, after) = text.rsplit_once('|').unwrap();
    let main = format!("{before}{after}\n");
    let line = before.rsplit('\n').next().unwrap().rsplit('|').next().unwrap();
    let now = Fixture::new(&[("kit.rb", KIT), ("main.rb", &main)]).now();
    ask(&now, "main.rb", &main, &format!("{line}|{after}\n")).join(" and ")
}

fn sizes(forms: &[(&str, &str)]) {
    for (text, expected) in forms {
        assert_eq!(meant(text), *expected, "{text}");
    }
}

#[test]
fn a_value_is_of_the_class_that_every_way_gives() {
    let both = format!("one of {ROW} + {DECOY}");
    let likely = format!("one of {ROW}");
    sizes(&[
        ("Row.new.|size", ROW),
        ("Row.new(1) { 2 }.|size", ROW),
        ("Row.new&.|size", ROW),
        ("row = Row.new\nrow.|size", ROW),
        ("row = nil\nrow = Row.new if flag\nrow.|size", ROW),
        ("row = flag ? Row.new : nil\nrow.|size", ROW),
        ("row = if flag then Row.new else Decoy.new end\nrow.|size", &both),
        ("row = case flag when 1 then Row.new else Row.new end\nrow.|size", ROW),
        ("row = begin Row.new rescue nil end\nrow.|size", ROW),
        ("row ||= Row.new\nrow.|size", ROW),
        ("(flag && Row.new || Row.new).|size", ROW),
        ("left, row = Decoy.new, Row.new\nrow.|size", ROW),
        ("left, row = pair\nrow.|size", "Unresolved(UnknownReceiver)"),
        ("FIRST = Row.new\nFIRST.|size", ROW),
        ("(rows[:first] ||= Row.new).|size", &likely),
        // Another way gives another value.
        ("row = Row.new\nlist.each { row = Decoy.new }\nrow.|size", &format!("one of {DECOY} + {ROW}")),
        ("row = Row.new\nrow = given\nrow.|size", &likely),
        ("row = Row.new\nrow += 1\nrow.|size", &likely),
        ("def go(row = Row.new) = row.|size", &likely),
        ("def go(row: Row.new) = row.|size", &likely),
        ("def go(row) = row.|size", "Unresolved(UnknownReceiver)"),
        ("row = nil\nrow.|size", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_call_gives_what_the_method_has_at_its_ends() {
    let both = format!("one of {ROW} + {DECOY}");
    sizes(&[
        ("Row.build.|size", ROW),
        // The class that is asked makes the object, and not the one with the method.
        ("Deep.build.|size", DEEP),
        ("Deep.new.twin.|size", DEEP),
        ("Row.new.twin.twin.|size", ROW),
        // The method calls another one, and the class below has its own.
        ("class Row; def go = part; def part = Row.new; end\nclass Deep; def part = Decoy.new; end\nDeep.new.go.|size", DECOY),
        ("module Making; def make = new; end\nclass Row; extend Making; end\nRow.make.|size", ROW),
        ("def give = Decoy.new\nclass Row; def go = give; end\nRow.new.go.|size", DECOY),
        ("Row.made(1).|size", ROW),
        ("def make = Row.new\nmake.|size", ROW),
        ("def make = Row.new\ndef make = Decoy.new\nmake.|size", &both),
        ("def make\n  if flag\n    Row.new\n  else\n    raise 'none'\n  end\nend\nmake.|size", ROW),
        ("def make = Gem.make\nmake.|size", "Unresolved(UnknownReceiver)"),
        ("Gem.make.|size", "Unresolved(UnknownReceiver)"),
        ("Row.new.dup.|size", ROW),
        // This class makes something else.
        ("class Odd < Row; def self.new = Decoy.build; end\nOdd.new.|size", "Unresolved(UnknownReceiver)"),
        ("class Odd < Row; def self.new = Decoy.new; end\nOdd.new.|size", DECOY),
        // A text is one of Ruby, and the project can add to it.
        ("'text'.|size", "External"),
        ("class String; def size = 1; end\n'text'.|size", "main.rb:1:19 size"),
    ]);
    // Two files have the method, and a run says which one counts.
    let more = ("more.rb", "class Row; def self.build = Decoy.new; end\n");
    check(&[("kit.rb", KIT), more], "Row.build.size\n", &[("build.|size", &both)]);
}

#[test]
fn what_others_change_is_only_likely() {
    let likely = format!("one of {ROW}");
    let loud = "module Loud; def size = 4; end\n";
    sizes(&[
        // An object gets a method of its own.
        ("row = Row.new\ndef row.size = 5\nrow.|size", &likely),
        ("row = Row.new\nrow.define_singleton_method(:size) { 5 }\nrow.twin.|size", &likely),
        ("row = Row.new\nrow.extend(Loud)\nrow.|size", &likely),
        ("row = Row.new\nclass << row; def size = 5; end\nrow.|size", &likely),
        ("row = Row.new\nother.extend(Loud)\nrow.|size", ROW),
        // So does a class, from outside.
        ("Row.prepend(Loud)\nRow.new.|size", &likely),
        ("Row.send(:include, Loud)\nRow.new.|size", &likely),
        ("Row.class_eval { def size = 5 }\nRow.new.|size", &likely),
        ("module Kit; Row.define_method(:size) { 5 }; end\nRow.new.|size", &likely),
        ("Row.singleton_class.prepend(Loud)\nRow.build.|size", &likely),
        ("Decoy.prepend(Loud)\nRow.new.|size", ROW),
        ("class Kid < Row; undef size; end\nKid.new.|size", &likely),
        ("class Kid < Row; undef other; end\nKid.new.|size", ROW),
        ("Row.define_method(:other) { 5 }\nRow.new.|size", ROW),
        ("Row.define_method(name) { 5 }\nRow.new.|size", &likely),
        // Of an object, this is no word of Ruby.
        ("class Row; def go = expect(self).to(include(Loud)); end\nRow.new.|size", ROW),
        ("class Row; def go = extend(Loud); end\nRow.new.|size", &likely),
        // A class that extends it has what it is sure of itself.
        ("class Kid < Row; def size = 5; end\nRow.prepend(Loud)\nKid.new.|size", "main.rb:1:22 size"),
        // One that only one build of the program opens.
        ("if flag\n  class Row; def size = 5; end\nend\nRow.new.|size", "one of main.rb:2:18 size + kit.rb:2:7 size"),
    ]);
    // A constant is no method.
    check(&[], "class Row; PART = 1; def go = PART; end\nRow.prepend(Loud)\n", &[("go = |PART", "main.rb:1:12 PART")]);
    let box_ = "class Box; attr_reader :row; def initialize = @row = Row.new; end\n";
    let set = |name| meant(&format!("{loud}{box_}box = Box.new\nbox.instance_variable_set(:{name}, 1)\nBox.new.row.|size"));
    assert_eq!((set("@row"), set("@other")), (likely, ROW.into()));
}

#[test]
fn a_block_can_end_the_call_with_another_value() {
    sizes(&[
        ("Row.new.tap { break Decoy.new }.|size", "Unresolved(UnknownReceiver)"),
        ("Row.new { |row| break if row }.|size", ROW),
        ("class Row; define_method(:made) { next Decoy.new if flag; Row.new }; end\nRow.new.made.|size", &format!("one of {ROW} + {DECOY}")),
        ("class Row; define_method(:made) { list.each { next Decoy.new }; Row.new }; end\nRow.new.made.|size", ROW),
        ("def make\n  return 1, 2 if flag\n  Row.new\nend\nmake.|size", &format!("one of {ROW}")),
        // A pattern writes the variables that it names.
        ("row = Row.new\n/(?<row>a)/ =~ text\nrow.|size", &format!("one of {ROW}")),
        ("row = Row.new\n/(?<other>a)/ =~ text\nrow.|size", ROW),
        ("class Row; def go(text) = /(?<size>a)/ =~ text && |size; end", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_variable_of_an_object_holds_what_every_method_writes() {
    let likely = format!("one of {ROW}");
    let both = format!("one of {ROW} + {DECOY}");
    let forms: [(&str, &str); 8] = [
        ("def initialize = @row = Row.new\ndef go = @row.|size", ROW),
        ("def row = @row ||= Row.new\ndef go = row.|size", ROW),
        ("attr_reader :row\ndef initialize = @row = Row.new\ndef go = row.|size", ROW),
        ("attr_accessor :row\ndef initialize = @row = Row.new\ndef go = @row.|size", &likely),
        ("def initialize(row) = @row = row\ndef go = @row.|size", "Unresolved(UnknownReceiver)"),
        ("def one = @row = Row.new\ndef two = @row = Decoy.new\ndef go = @row.|size", &both),
        // The class has a variable of its own.
        ("@row = Decoy.new\ndef initialize = @row = Row.new\ndef go = @row.|size", ROW),
        ("@row = Decoy.new\ndef initialize = @row = Row.new\ndef self.go = @row.|size", DECOY),
    ];
    for (body, expected) in forms {
        assert_eq!(meant(&format!("class Box\n{body}\nend")), expected, "{body}");
    }
    // A class below writes it as well.
    let main = "class Base\n  def initialize = @row = Row.new\n  def go = @row.size\nend\n";
    let below = ("below.rb", "class Below < Base; def turn = @row = Decoy.new; end\n");
    check(&[("kit.rb", KIT), below], main, &[("@row.|size", &both)]);
}

#[test]
fn a_handler_gets_the_class_or_one_below_it() {
    let main = "class Lost < StandardError; def why = 1; end
class Gone < Lost; def why = 2; end
class Other; def why = 3; end
begin
rescue Gone => near
  near.why
rescue Lost => error
  error.why
rescue => any
  any.why
end
";
    check(&[], main, &[
        ("near.|why", "main.rb:2:24 why"),
        ("error.|why", "one of main.rb:1:33 why + main.rb:2:24 why"),
        ("any.|why", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_struct_has_a_method_for_each_field() {
    let main = "Item = Struct.new(:name, :price) do
  def label = name
end
Point = Data.define(:name)
class Page < Struct.new(:name); end
class Decoy; attr_reader :name; end
item = Item.new('a', 1)
item.price = item.name
Point.new(name: 1).name
Page.new(1).name
";
    check(&[], main, &[
        ("label = |name", "main.rb:1:20 name"),
        ("= item.|name", "main.rb:1:20 name"),
        ("item.|price", "main.rb:1:27 price"),
        ("(name: 1).|name", "main.rb:4:22 name"),
        ("(1).|name", "main.rb:5:26 name"),
    ]);
}

#[test]
fn a_key_names_the_parameter_of_the_method_that_is_called() {
    let main = "class Shop
  def initialize(size:, open: true) = @size = size
  def sell(price:, tax: 0, **rest) = price
  def self.sell(price:) = price
  def plain(row) = row
end
class Decoy; def sell(price:) = price; end
shop = Shop.new(size: 1)
shop.sell(price: 1, tax: 2, other: 3)
Shop.sell(price: 1)
shop.plain(price: 1)
given.sell(price: 1)
Gem.sell(price: 1)
shop.sell({ price: 1 })
";
    check(&[], main, &[
        ("new(|size", "main.rb:2:18 size"),
        ("shop.sell(|price: 1, tax", "main.rb:3:12 price"),
        (", |tax: 2", "main.rb:3:20 tax"),
        ("|other: 3", "External"),
        ("Shop.sell(|price", "main.rb:4:17 price"),
        ("plain(|price", "External"),
        ("given.sell(|price", "Unresolved(UnknownReceiver)"),
        ("Gem.sell(|price", "External"),
        ("{ |price", "Unresolved(UnknownReceiver)"),
    ]);
}

#[test]
fn a_symbol_names_what_the_word_before_it_says() {
    let main = "module Kit
  LIMIT = 1
  private_constant :LIMIT
  autoload :Part, 'part'
end
class Box
  LIMIT = 2
  def self.size = 1
  def size = 2
  def go = [send(:size), respond_to?(:size), given.send(:size), other(:size)]
  private :size
  private_class_method :size
  before_action :size, only: :go
  unknown_word :size
end
Box.new.public_send(:size)
Box.public_send(:size)
Kit.const_defined?(:LIMIT)
";
    let part = ("part.rb", "module Kit; class Part; end; end\n");
    check(&[part], main, &[
        ("constant :|LIMIT", "main.rb:2:3 LIMIT"),
        ("autoload :|Part", "part.rb:1:19 Part"),
        ("[send(:|size", "main.rb:9:7 size"),
        ("respond_to?(:|size", "main.rb:9:7 size"),
        ("given.send(:|size", "Unresolved(UnknownReceiver)"),
        ("other(:|size", "Unresolved(UnknownReceiver)"),
        ("private :|size", "main.rb:9:7 size"),
        ("class_method :|size", "main.rb:8:12 size"),
        ("before_action :|size", "one of main.rb:9:7 size"),
        ("only: :|go", "Unresolved(UnknownReceiver)"),
        ("unknown_word :|size", "Unresolved(UnknownReceiver)"),
        ("defined?(:|LIMIT", "Unresolved(UnknownReceiver)"),
        ("new.public_send(:|size", "one of main.rb:9:7 size"),
        ("Box.public_send(:|size", "one of main.rb:8:12 size"),
    ]);
}

#[test]
fn a_method_can_belong_to_one_object() {
    let main = "class Box
  def set
    def self.open = 1
    open
  end
  def Box.make = 2
  def go = [open, make]
  def self.go = [open, make]
end
class << Gem.kit
  def near = 3
  def far = [near, gone]
end
def Lid.make = 4
class Lid; def self.go = make; end
def near = 5
";
    check(&[], main, &[
        ("1\n    |open", "main.rb:3:14 open"),
        ("go = [open, |make]\n  def", "External"),
        ("self.go = [open, |make", "main.rb:6:11 make"),
        ("self.go = [|open", "External"),
        ("far = [|near", "main.rb:11:7 near"),
        ("near, |gone", "Unresolved(Unsupported)"),
        ("self.go = |make", "main.rb:14:9 make"),
    ]);
}

#[test]
fn a_block_that_a_class_hands_on_can_run_for_an_object() {
    let main = "class Page
  def self.kept(*names) = super(*names, if: proc { fresh? && kind })
  def self.kind = 1
  def fresh? = 2
  def kind = 3
end
";
    check(&[], main, &[("{ |fresh?", "one of main.rb:4:7 fresh?"), ("&& |kind", "main.rb:3:12 kind")]);
}

/// Ruby has said for each of these who has `size`: the object, the class, or only the class above.
#[test]
fn a_word_says_who_has_the_method_and_which_name_it_gives() {
    let base = "class Base; def size = 1; def self.size = 2; end\n";
    let above = ["main.rb:1:17 size", "main.rb:1:36 size"];
    for (words, of_object, of_class) in [
        ("define_singleton_method(:size) { 5 }", false, true),
        ("def_single_delegator :lid, :wide, :size", false, true),
        ("def_single_delegator 'lid', 'wide', 'size'", false, true),
        ("single_delegate [:size, :wide] => :lid", false, true),
        ("def_delegator :lid, :wide, :size", true, false),
        ("def_delegator 'lid', :wide, :size", true, false),
        ("def_delegator 'lid', 'wide', 'size'", true, false),
        ("def_delegator 'lid', :size, :wide", false, false),
        ("instance_delegate [:wide, 'size'] => :lid", true, false),
        ("instance_delegate :size => :lid", true, false),
        ("attr_reader :\"size\"", true, false),
    ] {
        let head = "class Box < Base; ";
        let text = format!("{base}{head}{words}; end\nBox.new.size\nBox.size\n");
        let own = format!("main.rb:2:{} size", head.len() + words.find("size").unwrap() + 1);
        let find = |quote: &str| ask(&Fixture::new(&[("main.rb", &text)]).now(), "main.rb", &text, quote);
        assert_eq!(find("new.|size"), [if of_object { &own } else { above[0] }], "{words}");
        assert_eq!(find("Box.|size"), [if of_class { &own } else { above[1] }], "{words}");
    }
    // Code works the name out, so each one is possible.
    for words in ["attr_reader(*NAMES)", "delegate(*NAMES, to: :lid)", "def_delegators :lid, *NAMES", "instance_delegate NAMES => :lid", "attr_reader \"si#{'ze'}\""] {
        let text = format!("{base}class Box < Base; {words}; end\nBox.new.size\n");
        let found = ask(&Fixture::new(&[("main.rb", &text)]).now(), "main.rb", &text, "new.|size");
        assert_eq!(found, [format!("one of {}", above[0])], "{words}");
    }
}
