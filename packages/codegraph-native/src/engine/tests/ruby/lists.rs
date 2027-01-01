//! What a list holds, what a method hands to its block, and the methods that words of libraries make. Each form stands beside
//! something of the same name that it does not mean.

use super::super::support::{ask, file_id, offset_of, Fixture};
use super::check;

const KIT: &str = "class Row
  def size = 1
  def self.recent = 2
end
class Decoy
  def size = 3
end
";
const ROW: &str = "one of kit.rb:2:7 size";
const OPEN: &str = "Unresolved(UnknownReceiver)";

fn sizes(forms: &[(&str, &str)]) {
    for (text, expected) in forms {
        let (before, after) = text.rsplit_once("~").unwrap();
        let main = format!("{before}{after}\n");
        let now = Fixture::new(&[("kit.rb", KIT), ("main.rb", &main)]).now();
        let line = before.rsplit('\n').next().unwrap();
        // The mark of a quote is a bar, which also stands around the parameters of a block.
        let quote = line.rsplit('|').next().unwrap();
        assert_eq!(ask(&now, "main.rb", &main, &format!("{quote}|{after}\n")).join(" and "), *expected, "{text}");
    }
}

#[test]
fn a_block_gets_what_the_list_holds() {
    let both = "one of kit.rb:2:7 size + kit.rb:6:7 size";
    sizes(&[
        ("[Row.new].each { |row| row.~size }", ROW),
        ("rows = [Row.new, Row.new]\nrows.each { |row| row.~size }", ROW),
        ("rows = [Row.new, Decoy.new]\nrows.each { |row| row.~size }", both),
        ("rows = [Row.new]\nrows.each_with_index { |row, at| row.~size }", ROW),
        ("rows = [Row.new]\nrows.each_with_index { |row, at| at.~size }", OPEN),
        ("rows = [Row.new]\nrows.each { |other; row| row.~size }", OPEN),
        ("rows = [Row.new]\nrows.each { it.~size }", ROW),
        ("rows = [Row.new]\nrows.inject { |sum, row| row.~size }", ROW),
        ("rows = []\nrows << Row.new\nrows.each { |row| row.~size }", ROW),
        ("rows = []\nrows.push(Row.new)\nrows.last.~size", ROW),
        ("rows = given\nrows << Row.new\nrows.first.~size", OPEN),
        ("for row in [Row.new] do row.~size end", ROW),
        ("Row.new.tap { |row| row.~size }", "kit.rb:2:7 size"),
        ("class Own; def tap = yield(Decoy.new); end\nOwn.new.tap { |row| row.~size }", OPEN),
        ("given.each { |row| row.~size }", OPEN),
        ("[1].each { |row| row.~size }", OPEN),
    ]);
}

#[test]
fn a_list_gives_one_of_its_values_or_another_list() {
    sizes(&[
        ("rows = [Row.new]\nrows[0].~size", ROW),
        ("rows = [Row.new]\nrows[0..1].first.~size", ROW),
        ("rows = [Row.new]\nrows[0..1].~size", OPEN),
        ("rows = [Row.new]\nrows.first(2).~size", OPEN),
        ("rows = [Row.new]\nrows.select { |row| row }.sort_by { |row| row }.first.~size", ROW),
        ("[1].map { Row.new }.first.~size", ROW),
        ("[Decoy.new].map { |old| Row.new }.each { |row| row.~size }", ROW),
        ("(given + [Row.new]).first.~size", OPEN),
        ("([Row.new] + given).first.~size", ROW),
        ("rows = { first: Row.new }\nrows[:first].~size", ROW),
        ("rows = { first: Row.new }\nrows.fetch(:first).~size", ROW),
        ("rows = { first: Row.new }\nrows.each { |key, row| row.~size }", ROW),
        ("rows = { first: Row.new }\nrows.each { |key, row| key.~size }", OPEN),
        ("rows = { first: Row.new }\nrows.values.first.~size", ROW),
        ("rows = {}\nrows[:first] = Row.new\nrows[:first].~size", ROW),
        // The project can add to a class of Ruby itself.
        ("class Array; def size = 1; end\n[Row.new].~size", "main.rb:1:18 size"),
        ("[Row.new].~size", "External"),
    ]);
    let main = "class Box
  def initialize = @rows = []
  def add = @rows << Row.new
  def all = @rows
  def go = @rows.first.size
end
Box.new.all.each { |row| row.size }
";
    check(&[("kit.rb", KIT)], main, &[("first.|size", ROW), ("row.|size", ROW)]);
}

#[test]
fn of_several_writes_the_last_one_before_the_use_comes_first() {
    let shown = |text: &str| {
        let main = format!("{text}\n");
        ask(&Fixture::new(&[("kit.rb", KIT), ("main.rb", &main)]).now(), "main.rb", &main, "row.|size").join("")
    };
    assert_eq!(shown("row = Row.new\nrow = Decoy.new\nrow.size"), "one of kit.rb:6:7 size + kit.rb:2:7 size");
    assert_eq!(shown("row = Decoy.new\nrow = Row.new\nrow.size\nrow = Decoy.new"), "one of kit.rb:2:7 size + kit.rb:6:7 size");
}

#[test]
fn a_word_of_a_library_makes_methods() {
    let main = "class Order < ApplicationRecord
  belongs_to :row
  has_many :rows, -> { recent }, dependent: :destroy
  has_many :parts, class_name: 'Row'
  scope :late, -> { where(late: true) }
  delegate :name, :size, to: :row
  delegate :price, to: :row, prefix: true
  def_delegators :@rows, :first, :last
  def_delegator :@rows, :count, :total
  def_node_matcher :late?, '(send)'
  def go = [row.size, rows.first.size, parts.each { |part| part.size }, name, total, late?, price]
  def self.go = [late, late.late, where(1).first.total, rows]
end
class Decoy; def name = 1; def total = 2; def late? = 3; end
Order.find(1).total
Order.late.recent
";
    check(&[("kit.rb", KIT)], main, &[
        ("go = [|row", "main.rb:2:15 row"),
        ("row.|size", ROW),
        ("first.|size", ROW),
        ("part.|size", ROW),
        (", |name, total", "main.rb:6:13 name"),
        ("name, |total", "main.rb:9:34 total"),
        ("total, |late?", "main.rb:10:21 late?"),
        ("|price]", "External"),
        ("go = [|late", "main.rb:5:10 late"),
        ("late.|late", "one of main.rb:5:10 late"),
        ("first.|total", "one of main.rb:9:34 total"),
        ("|rows]\n", "External"),
        ("find(1).|total", "one of main.rb:9:34 total"),
        ("Order.late.|recent", "External"),
    ]);
    let test = "create(:row).size\nbuild_list(:row, 2).first.size\nrows(:first).size\ngiven(:first).size\n";
    let kit = [("kit.rb", KIT)];
    check(&kit, test, &[("(:row).|size", ROW), ("first.|size", ROW), ("rows(:first).|size", ROW), ("given(:first).|size", OPEN)]);
}

#[test]
fn a_scope_gives_values_of_the_class_that_is_asked() {
    let main = "module Mail
  included do
    scope :open, -> { where(a: 1) }
    scope :due, -> { where(b: 1) }
  end
end
class User; include Mail; scope :old, -> { 1 }; end
class Guest < User; scope :new_ones, -> { 1 }; end
class Lid; def self.due = 1; def self.new_ones = 2; end
User.open.due
Guest.old.new_ones
";
    check(&[], main, &[
        ("User.open.|due", "one of main.rb:4:12 due"),
        ("Guest.old.|new_ones", "one of main.rb:8:28 new_ones"),
    ]);
}

#[test]
fn the_only_method_of_a_name_is_the_likely_one() {
    let main = "def go(given) = [given.recent, given.only_here, given.size, given.name, given.gone, @only_here]
class Box; def only_here = 1; def name = 2; end
class Other; def self.kept = given.only_here; end
";
    let now = Fixture::new(&[("kit.rb", KIT), ("main.rb", main)]).now();
    let likely = |quote: &str| {
        let file = file_id(&now, "main.rb");
        let id = now.facts(file).unwrap().uses_at(offset_of("main.rb", main, quote)).next().unwrap();
        assert!(ask(&now, "main.rb", main, quote)[0].starts_with("Unresolved"), "{quote}");
        now.likely(file, id).map(|found| super::super::support::describe(&now, file, found))
    };
    assert_eq!(likely("given.|recent").as_deref(), Some("kit.rb:3:12 recent"));
    assert_eq!(likely("given.|only_here").as_deref(), Some("main.rb:2:16 only_here"));
    // Two classes have the one, everybody has the other, and nobody the third.
    assert_eq!((likely("given.|size"), likely("given.|name"), likely("given.|gone")), (None, None, None));
}
