//! What a list or a hash holds, and what a method hands to its block. The terms only say where it comes from:
//! `resolve/ruby_lists.rs` works out the rest.

use super::*;

/// How many values of a written list anybody looks at.
const MAX_HELD: usize = 16;

/// Methods that put what they get into the list before the dot.
const FILLING: [&str; 6] = ["add", "append", "prepend", "push", "store", "unshift"];

/// Methods of a test library that make an object of the class that a symbol names.
const FACTORIES: [&str; 5] = ["build", "build_list", "build_stubbed", "create", "create_list"];

impl Ruby<'_, '_, '_> {
    /// `[Row.new]`, `{ first: Row.new }`
    pub(super) fn list(&mut self, node: Node, class: &'static str) -> TermId {
        let mut held = Vec::new();
        for part in parts(node) {
            let term = if part.kind() == "pair" { self.pair(part) } else { self.node(part) };
            let is_known = term != Builder::unknown() && !part.kind().ends_with("splat_argument");
            if is_known && held.len() < MAX_HELD {
                held.push(term);
            }
        }
        if held.is_empty() { self.core(class) } else { self.list_of(class, &held) }
    }

    /// A list of these. It is written like a call of the class, as `Array(row)`.
    fn list_of(&mut self, class: &'static str, held: &[TermId]) -> TermId {
        let (callee, args) = (self.core(class), self.b.list(held));
        self.b.term(Term::Call { callee, args })
    }

    /// `rows[0]`, and `rows[1..]`, which gives a list again.
    pub(super) fn element(&mut self, node: Node) -> TermId {
        let object = node.child_by_field_name("object");
        let (mut of, mut keys) = (Builder::unknown(), Vec::new());
        for part in parts(node) {
            let term = self.node(part);
            if Some(part) == object {
                of = term;
            } else {
                keys.push(part.kind());
            }
        }
        self.part_of(of, if keys.len() == 1 && keys[0] != "range" { Part::Value } else { Part::Each })
    }

    /// One of the values that a list holds, or a list of some of them.
    pub(super) fn part_of(&mut self, of: TermId, part: Part) -> TermId {
        if of == Builder::unknown() {
            return of;
        }
        let callee = self.b.term(Term::Element { of, part });
        self.b.term(Term::Call { callee, args: List::default() })
    }

    /// What the method of a call hands to its block at a place.
    pub(super) fn handed(&mut self, at: usize) -> TermId {
        self.around.callee.map_or(Builder::unknown(), |callee| self.part_of(callee, Part::Nth(at as u32)))
    }

    /// `rows << row`, `rows[:first] = row`: the variable holds a list of such values, if it holds a list at all.
    pub(super) fn fill(&mut self, list: Node, value: TermId) {
        if value == Builder::unknown() {
            return;
        }
        match list.kind() {
            "identifier" if self.b.declaring_scope(self.b.text(list)).is_some() => {
                let (variable, filled) = (self.variable(list), self.list_of("<<", &[value]));
                self.give(variable, filled);
            }
            "instance_variable" => {
                if let Some((class, _)) = self.object(false) {
                    let filled = self.list_of("<<", &[value]);
                    self.filled.push((path_of(class, Name::new(self.b.text(list))), filled));
                }
            }
            _ => {}
        }
    }

    /// The same for a call: `rows.push(row)`.
    pub(super) fn filled_by(&mut self, word: &str, list: Option<Node>, given: Option<TermId>) {
        if let (Some(list), Some(given)) = (list.filter(|_| FILLING.contains(&word)), given) {
            self.fill(list, given);
        }
    }

    /// What the tests of a Rails application get by a symbol: `create(:user)`, `users(:david)`.
    pub(super) fn test_data(&mut self, word: &str, arguments: Option<Node>) -> Option<TermId> {
        let mut given = parts(arguments?);
        let name = given.next().filter(|first| first.kind() == "simple_symbol").map(|first| self.b.text(first))?;
        if FACTORIES.contains(&word) {
            let one = self.model(&camel(name.trim_start_matches(':')));
            return Some(if word.ends_with("list") { self.list_of("Array", &[one]) } else { one });
        }
        let is_group = given.next().is_none() && word.ends_with('s') && !word.ends_with("ss");
        is_group.then(|| self.model(&camel(&singular(word))))
    }

    /// A value of the class with this path, or of one below it.
    fn model(&mut self, path: &str) -> TermId {
        let path = path.split("::").filter(|part| !part.is_empty());
        let path = path.fold(ROOT_PATH, |around, name| of_values(path_of(around, Name::new(name))));
        let class = self.b.term(Term::Space(path));
        self.kind_of(class)
    }

    /// What an association of Rails gives: `has_many :rows, class_name: "Row"`.
    pub(super) fn associated(&mut self, name: &str, class: Option<&str>, is_many: bool) -> TermId {
        let usual = || camel(&if is_many { singular(name) } else { name.into() });
        let one = self.model(&class.map_or_else(usual, String::from));
        if is_many { self.list_of("Relation", &[one]) } else { one }
    }

    /// What a `scope` gives: a list of values of the class that is asked for it, which can stand below the one around it.
    pub(super) fn own_list(&mut self) -> TermId {
        let class = self.around.class;
        let class = if self.around.is_for_includers { of_values(path_of(class, Name::new(CLASS_METHODS))) } else { class };
        let asked = self.b.term(Term::This { class, instance: false });
        let one = self.kind_of(asked);
        self.list_of("Relation", &[one])
    }
}

/// `order_line` is written `OrderLine` as a class.
fn camel(name: &str) -> String {
    let mut is_first = true;
    let each = name.chars().filter_map(|each| {
        let is_start = std::mem::replace(&mut is_first, each == '_');
        (each != '_').then(|| if is_start { each.to_ascii_uppercase() } else { each })
    });
    each.collect()
}

fn singular(name: &str) -> String {
    match name {
        _ if name.ends_with("ies") => format!("{}y", &name[..name.len() - 3]),
        _ if ["sses", "shes", "ches", "xes"].iter().any(|end| name.ends_with(end)) => name[..name.len() - 2].into(),
        _ => name.strip_suffix('s').unwrap_or(name).into(),
    }
}
