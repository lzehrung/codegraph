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
