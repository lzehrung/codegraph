//! What `super` runs, and in which order the modules above a class are asked.

use super::super::support::{ask, listed_as, declared_in, Fixture};
use super::check;
use crate::engine::answers::{references, Purpose};

#[test]
fn super_runs_the_next_method_of_the_name() {
    let main = "class Base
  def run = 1
  def self.make = 2
  def initialize = 3
  attr_writer :size
end
module Loud
  def run = super
  def alone = super
end
class Box < Base
  include Loud
  def run; super; end
  def self.make = super()
  def initialize(a) = super()
  def size=(value); super; end
  def to_s = super
  def go = [1].each { super() }
end
class Decoy; def run = 9; def alone = 8; end
";
    check(&[], main, &[
        ("run; |super", "main.rb:8:7 run"),
        ("run = |super", "main.rb:2:7 run"),
        ("make = |super", "main.rb:3:12 make"),
        ("(a) = |super", "main.rb:4:7 initialize"),
        ("(value); |super", "main.rb:5:16 size"),
        ("to_s = |super", "External"),
        ("{ |super", "External"),
        // Only Ruby knows who else includes the module.
        ("alone = |super", "Unresolved(MayBeHidden)"),
    ]);
    // `super` spells no name, so the list of the method is the one of its name.
    let now = Fixture::new(&[("main.rb", main)]).now();
    let target = declared_in(&now, "main.rb", main, "def |run = 1");
    assert_eq!(listed_as(&now, &references(&now, target, Purpose::Read, 1)), Vec::<String>::new());
}

#[test]
fn super_outside_of_a_known_class_stays_open() {
    let main = "def go = super\nclass Box < pick; def run = super; end\nClass.new { define_method(:run) { super() } }\n";
    let found = |quote: &str| ask(&Fixture::new(&[("main.rb", main)]).now(), "main.rb", main, quote).join("");
    assert!(["go = |super", "run = |super", "{ |super"].iter().all(|quote| found(quote).starts_with("Unresolved")));
}

const SHARED: &str = "module Shared\n  def label = 1\nend\nmodule Feature\n  include Shared\n  def label = 2\nend\n";

/// What `label` means at the end of each text, which stands in a file beside the two modules.
fn labels(forms: &[(&str, &str)]) {
    for (text, expected) in forms {
        let main = format!("{text}\n");
        let now = Fixture::new(&[("kit.rb", SHARED), ("main.rb", &main)]).now();
        assert_eq!(ask(&now, "main.rb", &main, &format!("{}|label\n", &text[text.rfind(['.', '\n']).unwrap() + 1..text.len() - 5])).join(" "), *expected, "{text}");
    }
}

#[test]
fn a_module_that_is_above_already_is_not_added_again() {
    labels(&[
        ("class Box; include Feature; include Shared; end\nBox.new.label", "kit.rb:6:7 label"),
        ("class Box; include Shared; include Feature; end\nBox.new.label", "kit.rb:6:7 label"),
        ("class Base; include Shared; def label = 3; end\nclass Box < Base; include Shared; end\nBox.new.label", "main.rb:1:33 label"),
        ("class Base; include Shared; def label = 3; end\nclass Box < Base; prepend Shared; end\nBox.new.label", "kit.rb:2:7 label"),
        ("class Box; extend Feature; extend Shared; end\nBox.label", "kit.rb:6:7 label"),
        ("class Box; def self.label = 3; class << self; prepend Shared; end; end\nBox.label", "kit.rb:2:7 label"),
    ]);
}

#[test]
fn a_constant_follows_the_same_order() {
    let kit = "module Shared; SIZE = 1; end\nmodule Feature; include Shared; SIZE = 2; end\nmodule Other; SIZE = 3; end\n";
    for (clauses, expected) in [
        ("include Feature; include Shared", "kit.rb:2:33 SIZE"),
        ("include Feature; include Other", "kit.rb:3:15 SIZE"),
        ("include Other if ENV['A']", "one of kit.rb:3:15 SIZE"),
    ] {
        let main = format!("class Box; {clauses}; def go = SIZE; end\n");
        let now = Fixture::new(&[("kit.rb", kit), ("main.rb", &main)]).now();
        assert_eq!(ask(&now, "main.rb", &main, "go = |SIZE").join(" "), expected, "{clauses}");
    }
}

#[test]
fn a_clause_in_a_branch_proves_nothing() {
    let (own, above) = ("one of main.rb:1:16 label", "one of kit.rb:2:7 label");
    for word in ["if ENV['A']", "unless $b", "while pick"] {
        labels(&[
            (&format!("class Box; def label = 3; prepend Shared {word}; end\nBox.new.label"), above),
            (&format!("class Box; include Shared {word}; end\nBox.new.label"), above),
            (&format!("class Box; extend Shared {word}; end\nBox.label"), above),
            // What comes before it is certain.
            (&format!("class Box; def label = 3; include Shared {word}; end\nBox.new.label"), "main.rb:1:16 label"),
        ]);
    }
    labels(&[
        ("class Box; def label = 3; case pick when 1 then prepend Shared; end; end\nBox.new.label", above),
        ("class Box; def label = 3; begin; prepend Shared; rescue; end; end\nBox.new.label", above),
        ("class Box; def label = 3; def self.go; prepend Shared; end; end\nBox.new.label", own),
        ("class Box; def label = 3; on_linux { prepend Shared }; end\nBox.new.label", own),
    ]);
}

#[test]
fn class_methods_need_a_reason_to_reach_the_class() {
    let feature = |reason: &str| format!("module Kit; {reason}; module ClassMethods; def label = 4; end; end\n");
    let box_ = "class Base; def self.label = 3; end\nclass Box < Base; include Kit; end\nBox.label";
    let (base, kit) = ("main.rb:2:22 label", |reason: &str| format!("main.rb:1:{} label", 40 + reason.len()));
    labels(&[(&format!("{}{box_}", feature("SIZE = 1")), base)]);
    for reason in ["extend ActiveSupport::Concern", "def self.included(base) = base.extend(ClassMethods)", "def self.included(to); to.send(:extend, ClassMethods); end"] {
        labels(&[(&format!("{}{box_}", feature(reason)), &kit(reason))]);
    }
    // A module that is no such concern keeps what another one gives it.
    let nested = "module Late; extend ActiveSupport::Concern; module ClassMethods; def label = 5; end; end\nmodule Kit; include Late; end\n";
    labels(&[(&format!("{nested}{box_}"), "main.rb:3:22 label")]);
    for reason in ["extend Gem::Concern", "def self.included(base) = base.prepend(Other)", "def self.included(to); to.extend(ClassMethods) if $a; end"] {
        let found = feature(reason);
        let main = format!("{found}{box_}\n");
        let now = Fixture::new(&[("main.rb", &main)]).now();
        assert!(ask(&now, "main.rb", &main, "\nBox.|label")[0].starts_with("one of "), "{reason}");
    }
}

#[test]
fn the_class_itself_has_constants_of_its_own() {
    let main = "MODE = 0
class Box
  MODE = 1
  class << self
    MODE = 2
    LID = 3
    def go = [MODE, LID, Box::MODE]
  end
  def go = [MODE]
end
class << Box
  TOP = 4
  def more = TOP
end
Box.more; Box::MODE
";
    check(&[], main, &[
        ("go = [|MODE, LID", "main.rb:5:5 MODE"),
        ("MODE, |LID", "main.rb:6:5 LID"),
        ("LID, Box::|MODE", "main.rb:3:3 MODE"),
        ("go = [|MODE]", "main.rb:3:3 MODE"),
        ("more = |TOP", "main.rb:12:3 TOP"),
        ("Box.|more", "main.rb:13:7 more"),
        ("Box::|MODE\n", "main.rb:3:3 MODE"),
    ]);
}

#[test]
fn a_definition_can_stand_in_another_module_than_its_text_says() {
    let found = |main: &str| ask(&Fixture::new(&[("main.rb", main)]).now(), "main.rb", main, "= Kit::|Item").join("");
    for text in [
        "module Kit; end\nOther = Kit\nclass Other::Item; end\ngo = Kit::Item\n",
        "module Kit; end\nmodule Shop; class Kit::Item; end; end\ngo = Kit::Item\n",
        "module Kit; end\nOther = Kit\nclass Other::Item; end\nclass Item; end\nmodule Kit; go = Kit::Item; end\n",
    ] {
        assert!(found(text).starts_with("Unresolved"), "{text}: {}", found(text));
    }
    let apart = "module Kit; end\nmodule Shop; module Kit; end; class Kit::Item; end; end\ngo = Kit::Item\n";
    assert_eq!(found(apart), "External");
}

#[test]
fn a_private_method_is_out_of_reach_for_others() {
    let main = "class Box
  def size = 1
  def near = self.size
  private
  def far = 2
  attr_reader :lid
  def initialize = 3
  public
  def wide = far
  private def deep = 4
  def high = self.deep
  def flat = 5
  private :flat
  def self.low = 6
  private_class_method :low
end
Box.new.far; Box.new.size; Box.new.wide; Box.new.deep; Box.new.lid; Box.new.flat; Box.low
Box.new.send(:far); Box.new.public_send(:far)
";
    check(&[], main, &[
        ("new.|far", "one of main.rb:5:7 far"),
        ("new.|size", "main.rb:2:7 size"),
        ("new.|wide", "main.rb:9:7 wide"),
        ("new.|deep", "one of main.rb:10:15 deep"),
        ("new.|lid", "one of main.rb:6:16 lid"),
        ("new.|flat", "one of main.rb:12:7 flat"),
        ("Box.|low", "one of main.rb:14:12 low"),
        ("wide = |far", "main.rb:5:7 far"),
        ("self.|deep", "main.rb:10:15 deep"),
        ("send(:|far", "main.rb:5:7 far"),
        ("public_send(:|far", "one of main.rb:5:7 far"),
    ]);
}

#[test]
fn a_module_has_only_the_functions_that_it_names() {
    let main = "module Base; def before = 0; def other = 0; end
module Kit
  extend Base
  def before = 1
  module_function
  def after = 2
end
module Lid
  extend Base
  def size = 3
  def other = 4
  module_function :size
  def size = 5
end
Kit.before; Kit.after; Lid.size; Lid.other
";
    check(&[], main, &[
        ("Kit.|before", "main.rb:1:18 before"),
        ("Kit.|after", "main.rb:6:7 after"),
        ("Lid.|size", "main.rb:10:7 size"),
        ("Lid.|other", "main.rb:1:34 other"),
    ]);
}

#[test]
fn what_others_do_to_a_class_leaves_its_methods_only_likely() {
    let box_ = "class Box; def size = 1; def other = 2; end\n";
    let size = |text: &str| {
        let main = format!("{box_}{text}\nBox.new.size\nBox.new.other\n");
        let now = Fixture::new(&[("main.rb", &main)]).now();
        ["new.|size", "new.|other"].map(|quote| !ask(&now, "main.rb", &main, quote)[0].starts_with("one of"))
    };
    for text in [
        "module Fine; refine Box do; def size = 3; end; end",
        "Box.alias_method(:size, :other)",
        "Box.__send__('alias_method', :size, :other)",
        "Box.send(:remove_method, :size)",
        "Box.define_method(:size) { 3 }",
    ] {
        assert_eq!(size(text), [false, true], "{text}");
    }
    for text in ["class Box; %w[size].each { |name| define_method(name) { 3 } }; end", "Box.define_method(pick) { 3 }", "class Box; alias_method pick, :other; end"] {
        assert_eq!(size(text), [false, false], "{text}");
    }
    assert_eq!(size("class Box; define_method(:third) { 3 }; end"), [true, true]);
    let limit = "class Base; SIZE = 1; end\nclass Box < Base; SIZE = 2; end\nBox.send(:remove_const, :SIZE)\nBox::SIZE\n";
    assert!(ask(&Fixture::new(&[("main.rb", limit)]).now(), "main.rb", limit, "Box::|SIZE")[0].starts_with("one of"));
    let bare = "def size = 1\nclass Box < BasicObject; def method_missing(*) = 2; def go = size; end\n";
    assert!(ask(&Fixture::new(&[("main.rb", bare)]).now(), "main.rb", bare, "go = |size")[0].starts_with("Unresolved"));
}

#[test]
fn a_name_below_a_module_from_further_out_is_looked_up_there() {
    let real = "module Root; module Inner; module Lib; SIZE = 1; end; end; end\n";
    let decoy = "module Outer; module Lib; SIZE = 2; end; end\n";
    let main = "module Outer\n  module Root::Inner\n    Lib::SIZE\n  end\n  module Inner; HERE = 3; end\n  Inner::HERE\nend\n";
    let files = [("real.rb", real), ("decoy.rb", decoy)];
    // `Outer` has no `Root`, so the code stands in the module of the other file. The `Inner` beside it is another one.
    check(&files, main, &[("|Lib::SIZE", "real.rb:1:35 Lib"), ("Lib::|SIZE", "real.rb:1:40 SIZE"), ("Inner::|HERE", "main.rb:5:17 HERE")]);
}

#[test]
fn a_protected_method_answers_objects_of_its_class_only() {
    let class = "class Box; def size = 1; protected :size\n  def same?(other) = Box.new.size; end\n";
    let low = "class Low < Box; def go = Box.new.size; end\nclass Lid; def go = Box.new.size; end\nBox.new.size\n";
    let main = format!("{class}{low}");
    let now = Fixture::new(&[("main.rb", &main)]).now();
    let found = |quote: &str| ask(&now, "main.rb", &main, quote).join(" ");
    assert_eq!(found("(other) = Box.new.|size"), "main.rb:1:16 size");
    assert_eq!(found("Low < Box; def go = Box.new.|size"), "main.rb:1:16 size");
    assert_eq!(found("Lid; def go = Box.new.|size"), "one of main.rb:1:16 size");
    assert_eq!(found("end\nBox.new.|size"), "one of main.rb:1:16 size");
}

#[test]
fn a_constant_of_self_can_be_that_of_a_class_below() {
    let main = "class Root; SIZE = 2; def self.size = self::SIZE; def go = self.class::SIZE; end\nclass Leaf < Root; SIZE = 3; end\n";
    check(&[], main, &[("self::|SIZE", "one of main.rb:1:13 SIZE"), ("class::|SIZE", "one of main.rb:1:13 SIZE")]);
    let alone = main.replace("; SIZE = 3", "");
    check(&[], &alone, &[("self::|SIZE", "main.rb:1:13 SIZE"), ("class::|SIZE", "main.rb:1:13 SIZE")]);
}

#[test]
fn the_methods_of_a_class_can_come_from_two_places() {
    let kit = "module Kit; module_function; def size = 1; end\n";
    let main = "module Kit; def self.size = 2; end\nKit.size\n";
    let now = Fixture::new(&[("kit.rb", kit), ("main.rb", main)]).now();
    let found = ask(&now, "main.rb", main, "\nKit.|size").join(" ");
    assert!(found.starts_with("one of ") && found.contains("kit.rb:1:34 size") && found.contains("main.rb:1:22 size"), "{found}");
    // What the class has is no method of the object that holds its methods.
    let main = "def size = 1\nclass Box\n  def self.size = 2\n  class << self\n    size\n    def go = size\n  end\n  define_singleton_method(:new) { nil }\n  def run = 1\nend\nBox.new.run\n";
    check(&[], main, &[("go = |size", "main.rb:3:12 size"), ("new.|run", "Unresolved(UnknownReceiver)")]);
    let found = ask(&Fixture::new(&[("main.rb", main)]).now(), "main.rb", main, "self\n    |size").join(" ");
    assert!(!found.contains("main.rb:3:12"), "{found}");
}
