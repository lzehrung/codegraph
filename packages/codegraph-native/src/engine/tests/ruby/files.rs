//! On which files a Ruby file depends: those that it loads, and those with what its names mean.

use super::super::support::{depends, file_id, Fixture};
use crate::engine::answers::ruby::exported_as;
use crate::engine::answers::{Declared, graph, EdgeLabel, Extent};
use crate::engine::resolve::ImportTarget;

const KIT: &str = "$level = 1\nmodule Kit\n  def self.go = 1\nend\n";

/// Every file can open a module. What a name is used for says which part of it counts.
#[test]
fn a_file_depends_on_the_part_that_it_uses() {
    let user = |text: &str| {
        let part = |name: &str| format!("module Kit\n  class {name}\n    SIZE = 1\n    def self.make = 1\n  end\nend\n");
        let [base, near, far] = ["Base", "Near", "Far"].map(part);
        let files = [
            ("kit.rb", KIT),
            ("base.rb", &base),
            ("near.rb", &near),
            ("far.rb", &far),
            ("priced.rb", "module Priced\n  def total = 1\nend\n"),
            ("priced/tax.rb", "module Priced\n  class Tax\n  end\nend\n"),
            ("only.rb", "module Only\n  class Part\n  end\nend\n"),
            ("lost.rb", "class Lost < StandardError; end\n"),
            ("kept.rb", "class Kept < StandardError\n  class Part; end\nend\n"),
            ("given.rb", "module Given\n  module ClassMethods\n  end\nend\n"),
            // A gem has the module, and the project adds to it.
            ("patch.rb", "module Gem\n  def self.near = 1\nend\n"),
            ("patch/more.rb", "module Gem\n  def self.far = 1\nend\n"),
            ("user.rb", text),
        ];
        depends(&Fixture::new(&files), "user.rb")
    };
    let forms: [(&str, &[&str]); 16] = [
        ("Kit::Base", &["base.rb Base"]),
        ("Kit::Base::SIZE", &["base.rb SIZE"]),
        ("class Kit::Mine\nend\n", &[]),
        ("module Kit\n  class Mine < Near\n  end\nend\n", &["near.rb Near"]),
        ("Kit.go", &["kit.rb go"]),
        // A gem can have the method, so all that is known is which part can.
        ("Kit.gone", &["kit.rb Kit"]),
        ("class Box\n  include Priced\nend\n", &["priced.rb Priced"]),
        ("def run = total", &[]),
        ("p Only", &[]),
        ("raise Lost", &["lost.rb Lost"]),
        ("raise Kept", &["kept.rb Kept"]),
        ("class Box\n  include Given\nend\n", &["given.rb Given"]),
        ("class Mine < Only::Part\nend\n", &["only.rb Part"]),
        ("class Mine < Gem::Box\nend\n", &[]),
        ("Gem.near", &["patch.rb near"]),
        ("$level", &[]),
    ];
    for (text, expected) in forms {
        assert_eq!(user(text), expected, "{text}");
    }
}

/// However many files open a module, a use of it makes no more than a few edges.
#[test]
fn twice_the_parts_give_twice_the_edges() {
    let edges = |count: usize| {
        let text = |at: usize| {
            let next = (at + 1) % count;
            format!("module Kit\n  SIZE{at} = 1\n  class A{at} < Kit::A{next}\n    include Kit\n    def go = Kit.go\n  end\nend\n")
        };
        let texts: Vec<_> = (0..count).map(|at| (format!("a{at}.rb"), text(at))).collect();
        let files: Vec<_> = texts.iter().map(|(path, text)| (&**path, &**text)).chain([("kit.rb", KIT)]).collect();
        let project = Fixture::new(&files);
        texts.iter().map(|(path, _)| depends(&project, path).len()).sum::<usize>()
    };
    let [once, twice] = [40, 80].map(edges);
    assert!(once <= 40 * 5 && twice <= once * 2 + 5, "{once} edges, then {twice}");
}

#[test]
fn a_file_depends_on_what_it_requires() {
    let project = |text: &str| {
        let files = [
            ("lib/kit.rb", ""),
            ("lib/kit/box.rb", ""),
            ("lib/kit/json.rb", text),
            ("lib/json.rb", "require 'json'"),
            ("spec/helper.rb", ""),
            ("spec/kit/box_spec.rb", text),
            ("tools/lib/tool.rb", ""),
            ("tools/run.rb", text),
        ];
        Fixture::new(&files)
    };
    let forms: [(&str, &str, &[&str]); 12] = [
        ("lib/kit/json.rb", "require_relative 'box'", &["lib/kit/box.rb"]),
        ("lib/kit/json.rb", "require_relative '../kit.rb'", &["lib/kit.rb"]),
        ("lib/kit/json.rb", "require_relative 'gone'", &[]),
        ("lib/kit/json.rb", "require 'kit/box'", &["lib/kit/box.rb"]),
        ("lib/kit/json.rb", "autoload :Box, 'kit/box'", &["lib/kit/box.rb"]),
        // Only the directories of the load path count, and never the file itself.
        ("lib/kit/json.rb", "require 'box'", &[]),
        ("lib/kit/json.rb", "require 'json'", &["lib/json.rb"]),
        ("lib/json.rb", "", &[]),
        ("spec/kit/box_spec.rb", "require 'helper'\nrequire 'kit'", &["spec/helper.rb", "lib/kit.rb"]),
        ("tools/run.rb", "require 'tool'", &["tools/lib/tool.rb"]),
        // Nobody knows what these load.
        ("lib/kit/json.rb", "require \"kit/#{name}\"\nrequire name\nloader.require 'kit/box'", &[]),
        ("lib/kit/json.rb", "load 'kit/box.rb'", &["lib/kit/box.rb"]),
    ];
    for (path, text, expected) in forms {
        assert_eq!(loads(&project(text), path), expected, "{path}: {text}");
    }
}

/// The files to which the loads of a file lead.
fn loads(project: &Fixture, path: &str) -> Vec<String> {
    let now = project.now();
    let targets = &now.imports(file_id(&now, path)).unwrap().targets;
    let files = targets.iter().filter_map(|target| if let ImportTarget::File(file) = target { Some(*file) } else { None });
    files.map(|file| now.file(file).path["/p/".len()..].to_string()).collect()
}

#[test]
fn others_know_a_class_by_the_names_around_it() {
    let main = "module Kit
  class Deep::Box
    LIMIT = 1
    def size = 1
  end
  Row = Struct.new(:size)
end
";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let facts = now.facts(file_id(&now, "main.rb")).unwrap();
    let names: Vec<_> = facts.decls.ids().filter_map(|id| exported_as(facts, id)).collect();
    assert_eq!(names, ["Kit", "Kit::Deep::Box", "Kit::Deep::Box::LIMIT", "Kit::Row"]);
}

#[test]
fn the_graph_says_which_modules_a_class_takes_in() {
    let main = "module Kit; end\nclass Base; end\nclass Box < Base\n  include Kit\n  extend Kit\n  prepend Kit\nend\n";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let labels: Vec<_> = graph.edges.iter().filter(|edge| edge.label != EdgeLabel::MemberOf).map(|edge| edge.label).collect();
    assert_eq!(labels, [EdgeLabel::Extends, EdgeLabel::Mixin, EdgeLabel::Mixin, EdgeLabel::Mixin]);
}

#[test]
fn an_object_that_is_made_belongs_to_its_class_and_runs_its_set_up() {
    let main = "class Plain; end\nclass Kit::Row; def initialize(a) = a; end\ndef go = [Plain.new, Kit::Row.new(1)]\n";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let name = |at: Declared| now.facts(at.file).unwrap().text(at.get(&now).unwrap().name);
    let edges: Vec<_> = graph.edges.iter().filter(|edge| edge.label != EdgeLabel::MemberOf).map(|edge| (name(edge.to), edge.label)).collect();
    assert_eq!(edges, [("Plain", EdgeLabel::Instantiates), ("Row", EdgeLabel::Instantiates), ("initialize", EdgeLabel::Calls)]);
}

#[test]
fn a_comment_documents_what_stands_below_it() {
    let main = "# frozen_string_literal: true\n# About it\nclass Box\n  # Its size\n  def size = 1 # no more\n  def wide = 2\n\
                # Its lid\n  attr_reader :lid\n  # Made\n  def self.make = 3\nend\n";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let facts = now.facts(file_id(&now, "main.rb")).unwrap();
    let docs: Vec<_> = facts.decls.iter().map(|(_, decl)| (facts.text(decl.name), decl.doc.as_deref())).collect();
    let methods = [("size", Some("Its size")), ("wide", None), ("lid", Some("Its lid")), ("make", Some("Made"))];
    let expected = [&[("Box", Some("About it"))], &methods[..]].concat();
    assert_eq!(docs, expected);
}

/// The edges that stand for a name in a function: where from, what to and how.
fn steps(main: &str) -> Vec<String> {
    let now = Fixture::new(&[("main.rb", main)]).now();
    let graph = graph(&now, now.listed(), Extent::All, 1);
    let name = |at: Declared| now.facts(at.file).unwrap().text(at.get(&now).unwrap().name).to_string();
    let edges = graph.edges.iter().filter(|edge| edge.label != EdgeLabel::MemberOf);
    let mut found: Vec<_> = edges.map(|edge| format!("{} {:?} {}", name(edge.from), edge.label, name(edge.to))).collect();
    found.extend(graph.outer_calls.iter().map(|call| format!("outside {}", name(call.to))));
    found
}

#[test]
fn a_word_that_names_a_method_does_not_run_it() {
    let class = |body: &str| format!("class Price\n  def amount = 1\n  {body}\nend\n");
    for body in ["private :amount", "module_function :amount", "alias_method :total, :amount", "alias total amount", "before_action :amount"] {
        assert_eq!(steps(&class(body)), Vec::<String>::new(), "{body}");
    }
    for word in ["respond_to?", "method", "public_method"] {
        assert_eq!(steps(&class(&format!("def check = {word}(:amount)"))), ["check Uses amount"], "{word}");
    }
    for word in ["send", "public_send"] {
        assert_eq!(steps(&class(&format!("def check = {word}(:amount)"))), ["check Calls amount"], "{word}");
    }
}

#[test]
fn a_method_that_hands_calls_on_makes_the_call() {
    let main = |words: &str| format!("class Box; def size = 1; end\nclass Lid\n  def box = Box.new\n  {words}\nend\n");
    let made = |words: &str| steps(&main(words)).into_iter().filter(|step| step.ends_with(" size")).collect::<Vec<_>>();
    assert_eq!(made("delegate :size, to: :box"), ["size Calls size"]);
    assert_eq!(made("delegate :size, to: :box, prefix: true"), ["box_size Calls size"]);
    assert_eq!(made("def_delegator :box, :size, :wide"), ["wide Calls size"]);
}

#[test]
fn a_prefix_is_a_part_of_the_name_that_others_see() {
    let main = "class Contact\n  delegate :phone, to: :office, prefix: true\n  delegate :phone, to: :home, prefix: :own\nend\n";
    let now = Fixture::new(&[("main.rb", main)]).now();
    let facts = now.facts(file_id(&now, "main.rb")).unwrap();
    let names: Vec<_> = facts.decls.iter().map(|(_, decl)| facts.text(decl.name)).collect();
    assert_eq!(names, ["Contact", "office_phone", "own_phone"]);
}
