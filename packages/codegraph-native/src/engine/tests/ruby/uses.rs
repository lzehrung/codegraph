//! Who uses a declaration, and what keeps a list from being complete.

use super::super::support::{listed_as, declared_in, Fixture};
use crate::engine::answers::{definition, references, rename_references, Answer, Purpose};
use crate::engine::tables::FileId;

/// The places of the uses of what stands behind `|` in `first`, a file of its own beside `main.rb`, then the doubts.
fn listed(first: &str, main: &str) -> Vec<String> {
    let source = first.replacen('|', "", 1);
    let (before, behind) = first.split_once('|').unwrap();
    let now = Fixture::new(&[("kit.rb", &source), ("main.rb", main)]).now();
    let target = declared_in(&now, "kit.rb", &source, &format!("{before}|{behind}"));
    listed_as(&now, &references(&now, target, Purpose::Read, 1))
}

fn is_open(list: &[String]) -> bool {
    list.iter().any(|each| !each.contains(".rb:") || each.contains(' ') && each.split(' ').count() > 2)
}

#[test]
fn a_call_can_run_a_method_of_another_name() {
    let set_up = "class Box; def |initialize(a) = a; end\nclass Lid; def initialize = 1; end\n";
    assert_eq!(listed(set_up, "Box.new(1)\nLid.new\nHash.new\n"), ["main.rb:1:5 new"]);
    assert!(is_open(&listed(set_up, "given.new(1)\n")));
    let field = "class Box; attr_accessor :|size; end\nclass Lid; attr_accessor :size; end\n";
    assert_eq!(listed(field, "Box.new.size = 1\nLid.new.size = 2\n"), ["main.rb:1:9 size"]);
    assert!(is_open(&listed(field, "given.size = 1\n")));
    // `size += 1` reads and writes.
    let writer = "class Box\n  def size = 1\n  def |size=(value); end\nend\n";
    assert_eq!(listed(writer, "Box.new.size += 1\nBox.new.size\n"), ["main.rb:1:9 size"]);
}

#[test]
fn a_key_can_name_a_parameter_of_whatever_is_called() {
    let method = "class Box; def go(|size:, by: 1) = by; end\nclass Lid; def go(size:) = size; end\n";
    assert_eq!(listed(method, "size = 1\nBox.new.go(size: size)\nLid.new.go(size: 2)\n"), ["main.rb:2:12 size"]);
    // Alone it is the variable as well.
    assert_eq!(listed(method, "size = 1\nBox.new.go(size:)\n"), ["main.rb:2:12 size"]);
    assert!(is_open(&listed(method, "given.go(size: 1)\n")));
    let set_up = "class Box; def initialize(|size:) = 1; end\n";
    assert!(is_open(&listed(set_up, "given.new(size: 1)\n")));
}

#[test]
fn one_object_has_one_variable_of_a_name() {
    let class = "class Box; def go = @|size = 1; end\n".replace("@|", "|@");
    let other = |main: &str| is_open(&listed(&class, main));
    assert!(other("class Low < Box; def to = @size = 2; end\n"));
    assert!(other("module Kit; def to = @size = 2; end\nclass Low < Box; include Kit; end\n"));
    assert!(!other("class Lid; def to = @size = 2; end\n"));
    assert!(!other("class Low < Box; def self.to = @size = 2; end\n"));
}

#[test]
fn others_can_use_what_nobody_here_can_see() {
    // A gem fills the module, or includes it.
    assert!(is_open(&listed("module |Kit; SIZE = 1; end\n", "Kit::GONE\n")));
    assert_eq!(listed("module |Kit; SIZE = 1; end\n", "Kit::SIZE\n"), ["main.rb:1:1 Kit"]);
    let both = "class Box; attr_accessor :|size; end\n";
    assert_eq!(listed(both, "class Box; def grow = self.size += 1; end\n"), ["main.rb:1:28 size"]);
    let module = "module Kit; def |size = 1; end\n";
    assert!(is_open(&listed(module, "Gem.include(Kit)\n")));
    assert!(!is_open(&listed(module, "class Box; include Kit; def go = size; end\n")));
    assert!(!is_open(&listed("module Kit; def self.|size = 1; end\n", "Kit.size\n")));
}

#[test]
fn of_several_writes_the_nearest_one_is_shown() {
    let main = "def go(row)\n  row\n  row = 1\n  row += 2\n  [row, @near]\nend\ndef to\n  @near = 3\n  @near = 4\n  @near\nend\n";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let shown = |line: u32, column: u32| match definition(&now, FileId(0), line, column) {
        Answer::Found(to, ..) | Answer::Likely(to, _) => {
            let facts = now.facts(to.file).unwrap();
            main[..facts.decls[to.decl].span.start as usize].lines().count()
        }
        other => panic!("{other:?}"),
    };
    assert_eq!([shown(2, 3), shown(3, 3), shown(4, 3), shown(5, 4)], [1, 3, 3, 3]);
    // A value is worked out before the variable has it.
    let own = Fixture::new(&[("own.rb", "def go(size)\n  size = size + 1\nend\n")]).now();
    let Answer::Found(before, ..) = definition(&own, FileId(0), 2, 10) else { panic!("no answer") };
    assert_eq!(own.facts(FileId(0)).unwrap().decls[before.decl].span.start, 7);
    // So are all values of a list, before the first variable has its own.
    let swap = Fixture::new(&[("swap.rb", "def go(first, second)\n  first, (second, *) = second, first\n  first\nend\n")]).now();
    let start = |line, column| match definition(&swap, FileId(0), line, column) {
        Answer::Found(to, ..) => swap.facts(FileId(0)).unwrap().decls[to.decl].span.start,
        other => panic!("{other:?}"),
    };
    assert_eq!([start(2, 24), start(2, 32), start(2, 3), start(2, 11), start(3, 3)], [14, 7, 24, 32, 24]);
    // Another method says nothing about the order.
    assert_eq!([shown(5, 9), shown(8, 3), shown(9, 3), shown(10, 3)], [8, 8, 9, 9]);
    // Whichever is asked for, the list is that of the variable.
    let list = |quote| listed_as(&now, &references(&now, declared_in(&now, "main.rb", main, quote), Purpose::Read, 1));
    let all = ["main.rb:2:3 row", "main.rb:3:3 row", "main.rb:4:3 row", "main.rb:5:4 row"];
    assert_eq!([list("|row)"), list("|row = 1")], [all, all]);
}

/// What stands against a new name for what stands behind `|` in the first file.
fn against(files: &[(&str, &str)], new_name: &str) -> Vec<String> {
    let (path, first) = files[0];
    let source = first.replacen('|', "", 1);
    let all: Vec<_> = std::iter::once((path, &*source)).chain(files[1..].iter().copied()).collect();
    let now = Fixture::new(&all).now();
    let mut found = rename_references(&now, declared_in(&now, path, &source, first), new_name, 1);
    found.sites.clear();
    listed_as(&now, &found)
}

fn is_safe(text: &str, new_name: &str) -> bool {
    against(&[("main.rb", text)], new_name).is_empty()
}

#[test]
fn a_method_keeps_its_name_if_somebody_else_has_or_calls_it() {
    let base = "class Base\n  def |title = 1\n  def show = title\nend\n";
    assert!(is_safe(base, "fresh"));
    for below in ["def title = 2", "attr_reader :title", "def fresh = 2"] {
        assert!(!is_safe(&format!("{base}class Low < Base; {below}; end\n"), "fresh"), "{below}");
    }
    // Another class, the level of the class, and what another module extends.
    for other in ["class Lid; def title = 2; end", "class Low < Base; def self.title = 2; end", "class Base; extend Gem; end"] {
        assert!(is_safe(&format!("{base}{other}\n"), "fresh"), "{other}");
    }
    assert!(!is_safe("class Cli < Gem\n  def |title = 1\nend\n", "fresh"));
    assert!(!is_safe("class Box\n  def |to_s = '1'\nend\n", "fresh"));
    assert!(!is_safe("class Box\n  def |title = 1\n  def go = send('title')\nend\n", "fresh"));
    assert!(!is_safe("class Box\n  attr_reader :|title\nend\n", "fresh"));
    // A variable of the new name hides the method.
    assert!(!is_safe("class Box\n  def |title = 1\n  def go(fresh) = title\nend\n", "fresh"));
    // And a variable with the name of a method that the code calls.
    assert!(!is_safe("class Box\n  def fresh = 1\n  def go(|size) = [size, fresh]\nend\n", "fresh"));
    // `size += 1` runs two methods.
    assert!(!is_safe("class Box\n  def |size = 1\n  def size=(to); end\n  def go = self.size += 1\nend\n", "fresh"));
}

#[test]
fn a_likely_answer_rules_nobody_out() {
    let kit = "class Box; def |size = 1; end\nclass Lid; def size = 2; end\n";
    assert!(is_safe(&format!("{kit}Lid.new.size\n"), "fresh"));
    // Most likely a lid, but nobody knows what the other way gives.
    for other in [
        "row = Lid.new\nrow = given\nrow.size",
        "def go(row = Lid.new) = row.size",
        "[Lid.new, given].first.size",
        "row = Lid.new\nbinding.local_variable_set(:row, given)\nrow.size",
        "Lid.const_set(:PART, given)\nclass Lid; def go = PART.size; end",
        "class Low < SimpleDelegator; end\nLow.new(given).size",
        "class Low; def method_missing(name) = given.send(name); end\nLow.new.size",
    ] {
        assert!(!is_safe(&format!("{kit}{other}\n"), "fresh"), "{other}");
    }
    // A relation has what the class has that includes the module.
    let scopes = "module Mail; included { scope :open, -> { 1 }; scope :|due, -> { 2 } }; end\nclass User; include Mail; end\n";
    let due = listed(scopes, "User.open.due\n");
    assert!(is_open(&due) && due.iter().any(|each| each.contains("main.rb:1:11")), "{due:?}");
    // Which of two definitions counts is open, but it is one of them.
    let twice = "class Lid; def size = 3 if ENV['A']; end\nclass Lid; def size = 4 if ENV['B']; end\nLid.new.size\n";
    assert!(is_safe(&format!("{kit}{twice}"), "fresh"));
    // Every object has what stands outside of all classes.
    assert!(!is_safe(&format!("{kit}def size = 3\n"), "fresh"));
    assert!(!is_safe("class Box; def |tap = 1; end\nBox.new.tap\n", "fresh"));
    assert!(is_safe("require_relative 'title'\nclass Box; def |title = 1; end\nBox.new.title\n", "fresh"));
    assert!(!is_safe("require_relative 'title'\nclass Box; def |title = 1; end\nBox.new.send('title')\n", "fresh"));
    // A library has the class already, and nobody here sees who calls its methods.
    assert!(!is_safe("class Box; def |size = 1; end\ngo(1 1)\nBox.new.size\n", "fresh"));
    let library = "class HTTP; def |start = 1; end\n";
    assert!(is_safe(library, "fresh"));
    assert!(!is_safe(&format!("require 'net/http'\n{library}"), "fresh"));
    for text in ["send('size')", "%w[size].map { public_send(_1) }"] {
        assert!(!is_safe(&format!("{kit}{text}\n"), "fresh"), "{text}");
        assert!(!is_safe(&format!("def |size = 1\n{text}\n"), "fresh"), "{text}");
    }
}

#[test]
fn a_method_that_a_mixin_calls_keeps_its_uses() {
    // `evaluate_branch_nodes` and `calculate_node` of RuboCop: the module calls what it takes from whoever includes it.
    let module = "module Discount\n  def |calculate(node) = evaluate(node)\n  def evaluate(node) = super\nend\n";
    let class = "class Size\n  prepend Discount\n  def go = visit { |child| calculate(child) }\n  def visit = yield(1)\n  \
        def calculate(node) = evaluate(node)\n  def evaluate(node) = 1\nend\n";
    assert_eq!(listed(module, class), ["main.rb:3:28 calculate"]);
    let evaluate = module.replace('|', "").replacen("def evaluate", "def |evaluate", 1);
    assert_eq!(listed(&evaluate, class), ["kit.rb:2:25 evaluate", "main.rb:5:25 evaluate"]);
}

#[test]
fn keys_can_reach_a_method_without_a_call_that_spells_them() {
    let go = "def go(|size:) = size\n";
    assert!(is_safe(&format!("{go}go(size: 1)\ndef to(size:) = size\nto(**all)\n"), "fresh"));
    for other in ["go(**all)", "def to(...) = go(...)", "def to(**all) = go(**all)", "alias to go", "send(:go, size: 1)"] {
        assert!(!is_safe(&format!("{go}{other}\n"), "fresh"), "{other}");
    }
    let class = "class Box\n  def initialize(|size:) = @size = size\nend\n";
    assert!(is_safe(&format!("{class}Box.new(size: 1)\n"), "fresh"));
    for other in ["def self.make(...) = new(...)", "class << self; alias make new; end"] {
        assert!(!is_safe(&format!("{class}class Box; {other}; end\n"), "fresh"), "{other}");
    }
    assert!(!is_safe(&format!("{class}class Low < Box; def initialize(size:) = super(size:); end\n"), "fresh"));
    let second = format!("{class}class Box; class << self; alias make new; end; end\nBox.make(size: 1)\n");
    assert!(is_open(&listed(&second, "")));
    // The name of the variable says which part of the value it gets.
    for text in ["in {|size:} then size", "in {by: |size} then size"] {
        assert_eq!(is_safe(&format!("case given\n{text}\nend\n"), "fresh"), text.contains("by"), "{text}");
    }
    assert!(!is_safe("|size = 1\n{ size: }\n", "fresh"));
    assert!(!is_safe("|year = 1\n/(?<year>a)/ =~ given\n", "fresh"));
}

#[test]
fn a_text_below_a_method_belongs_to_it() {
    let list = |main: &str| {
        let (source, now) = (main.replacen('|', "", 1), Fixture::new(&[("main.rb", &main.replacen('|', "", 1))]).now());
        listed_as(&now, &references(&now, declared_in(&now, "main.rb", &source, main), Purpose::Read, 1))
    };
    assert_eq!(list("def go(|size) = <<~TEXT\n  #{size}\nTEXT\n"), ["main.rb:2:5 size"]);
    // What follows on the line is read before the text.
    let block = "|size = 2\nrows.map do\n  size + _1\nend\nrows.map { <<~TEXT }.join(size)\n  #{size}\nTEXT\n";
    assert_eq!(list(block), ["main.rb:3:3 size", "main.rb:5:27 size", "main.rb:6:5 size"]);
    let own = "size = 2\nrows.map { <<~TEXT if |near = _1 }.join(size)\n  #{near}\nTEXT\n";
    assert_eq!(list(own), ["main.rb:3:5 near"]);
}

#[test]
fn a_keyword_is_a_name_for_whoever_calls() {
    assert!(is_safe("class Box\n  def go(|size:) = size\n  def to = go(size: 1)\nend\n", "fresh"));
    assert!(!is_safe("class Box\n  def go(|size:) = size\nend\nclass Low < Box; def go(size:) = 2; end\n", "fresh"));
    assert!(!is_safe("class Box\n  def go(|size:) = super\nend\n", "fresh"));
    assert!(!is_safe("class Box\n  def initialize(|size:) = @size = size\nend\nclass Low < Box\n  def initialize(size:) = super\nend\n", "fresh"));
    assert!(!is_safe("def go(|size:) = size\nall = { size: 1 }\ngo(**all)\n", "fresh"));
    // Alone it is a keyword of the call as well.
    assert!(!is_safe("class Box\n  def go(size:) = size\n  def to(|size) = go(size:)\nend\n", "fresh"));
    assert!(is_safe("class Box\n  def to(|size) = [size, { by: size }]\nend\n", "fresh"));
    assert!(!is_safe("def go(|size) = ERB.new('').result(binding)\n", "fresh"));
    assert!(!is_safe("def go(|size) = size\n", "Fresh"));
}

#[test]
fn a_word_can_read_the_variable_of_an_object() {
    let class = "class Box\n  def set = |@size = 1\n  def get = @size\nend\n";
    assert!(is_safe(class, "@fresh"));
    assert!(!is_safe(class, "fresh"));
    for other in ["attr_reader :size", "def go = instance_variable_get(:@size)", "include Gem"] {
        assert!(!is_safe(&format!("{class}class Box; {other}; end\n"), "@fresh"), "{other}");
    }
}

#[test]
fn a_file_can_promise_a_constant() {
    let plan = ("app/plan.rb", "class |Plan; end\n");
    assert_eq!(against(&[plan], "Fresh"), ["FileName app/plan.rb"]);
    assert!(against(&[plan, ("main.rb", "require_relative 'app/plan'\nPlan\n")], "Fresh").is_empty());
    assert!(against(&[("test/plan.rb", "class |Plan; end\n")], "Fresh").is_empty());
    assert!(against(&[("app/plan.rb", "|PLAN = 1\n")], "FRESH").is_empty());
    assert_eq!(against(&[("main.rb", "module |Plan; end\n"), ("app/plan/row.rb", "class Plan::Row; end\n")], "Fresh"), ["FileName app/plan/row.rb"]);
    let symbol = "class Box\n  |LIMIT = 1\n  private_constant :LIMIT\nend\n";
    assert!(is_safe(symbol, "FRESH"));
    assert!(!is_safe("class |Plan; end\nhas_one :plan, class_name: 'Plan'\n", "Fresh"));
    assert!(!is_safe("class Box\n  |LIMIT = 1\nend\nclass Low < Box; LIMIT = 2; end\n", "FRESH"));
    assert!(!is_safe("class |String; end\n", "Fresh"));
    assert!(!is_safe("class Gem::|Plan; end\n", "Fresh"));
}

#[test]
fn a_method_that_ruby_calls_itself_keeps_its_name() {
    for name in ["dig", "each", "to_s", "call", "begin", "message", "read", "matches?", "pretty_print", "_dump"] {
        assert!(!is_safe(&format!("class Box; def |{name} = 1; end\n"), "fresh"), "{name}");
    }
    assert!(is_safe("class Box; def |digs = 1; end\n", "fresh"));
}

#[test]
fn a_word_that_hands_calls_on_uses_the_method_of_the_other_object() {
    let account = "class Account; def |tier = 1; end\nclass Other; def tier = 2; end\n";
    for (words, column) in [
        ("delegate :tier, to: :account", 11),
        ("delegate :tier, to: :@account", 11),
        ("delegate :tier, to: :account, prefix: true", 11),
        ("def_delegators :account, :tier", 27),
        ("def_delegator :account, :tier, :plan", 26),
        ("def_delegator 'account', 'tier', 'plan'", 27),
        ("def_delegator 'account', :tier, :plan", 27),
        ("def_delegator :account, :tier, 'plan'", 26),
        ("instance_delegate [:tier] => :account", 21),
        ("instance_delegate 'tier' => 'account'", 20),
        ("delegate :tier, :to => 'account'", 11),
    ] {
        let user = format!("class User\n{words}\ndef initialize = @account = Account.new\ndef account = Account.new\nend\n");
        assert_eq!(listed(account, &user), [format!("main.rb:2:{column} tier")], "{words}");
        // The method of the user would change its name as well.
        let now = Fixture::new(&[("kit.rb", &account.replace('|', "")), ("main.rb", &user)]).now();
        let target = declared_in(&now, "kit.rb", &account.replace('|', ""), "Account; def |tier");
        let found = rename_references(&now, target, "fresh", 1);
        assert_eq!(found.obstacles.is_empty() && found.doubts.is_empty(), words.contains("def_delegator ") && !words.contains("'tier'"), "{words}");
    }
    // Nobody knows what this one gives.
    assert!(is_open(&listed(account, "class User; delegate :tier, to: :account; end\n")));
}

#[test]
fn a_key_in_quotes_is_a_keyword() {
    let method = "def go(|width:) = width\n";
    for call in ["go(\"width\": 1)\n", "go('width': 1)\n", "go(:width => 1)\n"] {
        assert_eq!(listed(method, call), ["kit.rb:1:18 width", "main.rb:1:5 width"], "{call}");
    }
    assert!(is_open(&listed(method, "row = { \"width\": 1 }\ngo(**row)\n")));
    assert_eq!(listed(method, "go(1 => 2, \"width\" => 1)\n"), ["kit.rb:1:18 width"]);
}

#[test]
fn a_text_can_be_the_path_of_a_constant() {
    let kit = "module Report; |MODE = 1; end\n";
    for text in ["Object.const_get('Report::MODE')", "Report.const_get(:MODE)", "has_one :a, class_name: \"::MODE\"", "go(name: 'A::MODE::B')"] {
        assert!(is_open(&listed(kit, &format!("{text}\n"))), "{text}");
    }
    for text in ["'Report::MODES'", "'The MODE'", "'report::MODE'", "'Report::MODE '"] {
        assert!(!is_open(&listed(kit, &format!("{text}\n"))), "{text}");
    }
}

#[test]
fn a_class_attribute_belongs_to_the_class_and_to_its_objects() {
    let base = "class Base; def size = 1; def self.size = 2; end\n";
    for word in ["class_attribute :|size, default: 1", "cattr_accessor :|size", "mattr_accessor :|size"] {
        let text = format!("class Box < Base\n{word}\nend\n");
        let uses = listed(&text, &format!("{base}Box.size\nBox.new.size\nBox.new.size = 2\n"));
        assert_eq!(uses, ["main.rb:2:5 size", "main.rb:3:9 size", "main.rb:4:9 size"], "{word}");
    }
    assert!(is_open(&listed("class Box < Base; class_attribute :|size, instance_reader: false; end\n", &format!("{base}Box.new.size\n"))));
}

#[test]
fn a_text_names_a_method_where_a_symbol_does() {
    let kit = "class Box; def |size = 1; end\n";
    for text in ["Box.new.try('size')", "Box.new.send(\"size\")", "Box.instance_method('size')", "Box.instance_method(:size)", "class Box; private 'size'; end"] {
        assert_eq!(listed(kit, &format!("{text}\n")).len(), 1, "{text}");
    }
    let main = "class Lid < Box; before_action 'size'; end\n";
    assert!(is_open(&listed(kit, main)));
    assert!(is_open(&listed("class Box; def |size = 1; def run(name) = public_send(name); end\nBox.new.run('size')\n", "")));
    assert!(!is_open(&listed(kit, "puts 'size'\n")));
}

#[test]
fn a_computed_name_keeps_the_names_of_the_class() {
    let kit = "class Box; def |size = 1; end\n";
    for text in ["class Box; def run(name) = public_send(name); end", "Box.new.send(pick)", "class Low < Box; def run(name) = try(name); end", "class Low < Box; end; Low.new.method(\"a#{1}\")"] {
        assert!(!is_safe(&format!("{kit}{text}\n"), "fresh"), "{text}");
    }
    for text in ["pick.public_send(name)", "class Other; def run(name) = send(name); end", "class Box; def self.run(name) = send(name); end", "Box.new.respond_to?(name)"] {
        assert!(is_safe(&format!("{kit}{text}\n"), "fresh"), "{text}");
    }
    assert!(!is_safe("def go(|size) = local_variables\n", "fresh"));
}

#[test]
fn a_removed_constant_leaves_every_list_of_its_name_open() {
    let limits = "module Limits; |CAPACITY = 1; end\nclass Trial; include Limits; CAPACITY = 2; end\n";
    let removed = "Trial.send(:remove_const, :CAPACITY)\nTrial::CAPACITY\n";
    assert!(is_open(&listed(limits, removed)));
    assert!(!is_open(&listed(limits, "Trial::CAPACITY\n")));
}

#[test]
fn a_constant_of_self_is_a_use_of_every_class_below() {
    let base = |more: &str| format!("class Root; SIZE = 2; def self.size = {more}SIZE; end\nclass Leaf < Root; |SIZE = 3; end\n");
    assert!(is_open(&listed(&base("self::"), "")));
    assert!(!is_open(&listed(&base(""), "")));
}

#[test]
fn a_variable_only_takes_the_place_of_a_word_alone() {
    let class = |call: &str| format!("class Page\n  def |title = 1\n  def show(label) = {call}\nend\n");
    for call in ["self.title", "Page.new.title", "title()", "title(1)"] {
        assert!(is_safe(&class(call), "label"), "{call}");
    }
    for call in ["title", "title -1", "[label, title]"] {
        assert!(!is_safe(&class(call), "label"), "{call}");
    }
}

#[test]
fn a_prefix_keeps_the_name_of_the_object_in_the_methods() {
    let user = |more: &str| format!("class User\n  def |account = Account.new\n  delegate :tier, to: :account{more}\nend\n");
    assert!(is_safe(&user(""), "fresh"));
    assert!(!is_safe(&user(", prefix: true"), "fresh"));
    assert!(is_safe(&user(", prefix: :own"), "fresh"));
}

#[test]
fn a_symbol_can_name_a_constant_for_whoever_gets_it() {
    assert!(is_open(&listed("class |Missing; end\n", "Object.const_missing(:Missing)\n")));
    assert!(!is_open(&listed("class |Missing; end\n", "Object.const_missing(:missing)\n")));
}

#[test]
fn undef_uses_the_method_that_it_removes() {
    let found = listed("class Tools\n  def |size = 1\n  alias copy size\n  undef size\nend\n", "");
    assert!(is_open(&found), "{found:?}");
}

#[test]
fn a_pattern_writes_a_variable_that_it_names() {
    assert!(is_open(&listed("|size = 1\n/(?<size>\\d+)/ =~ 'a'\nputs size\n", "")));
    assert!(!is_open(&listed("|size = 1\n/(?<wide>\\d+)/ =~ 'a'\nputs size\n", "")));
}

#[test]
fn a_method_of_one_object_or_of_all_has_users_that_nobody_lists() {
    assert!(is_open(&listed("class Kit; end\nrow = Kit\ndef row.|size = 1\n", "Kit.size\n")));
    let kit = "module Kit; def |size = 1; end\nclass Box; include Kit; end\n";
    assert!(is_open(&listed(kit, "include Kit\nputs size\n")));
    assert!(!is_open(&listed(kit, "Box.new.size\n")));
}
