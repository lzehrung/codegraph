//! Where a function writes its variables, before any rule reads it.
//!
//! A function has one variable for each spelling, whatever the blocks in it. A reader is shown the first place that gives
//! it a value. Code above that place can still mean it, as in a loop, so all writes have to be known first.

use std::ops::Range;

use tree_sitter::Node;

use crate::engine::facts::{parts, DeclId, TermId};
use crate::engine::name::{HashedMap, HashedSet};

/// Something that gives a variable a value.
pub(super) struct Write {
    /// The start of the variable.
    pub at: usize,
    /// From where on it has the value.
    pub from: usize,
    /// The block around it. Nobody knows whether it ran behind that.
    pub block: Range<usize>,
    /// Whether it is a statement of its own and not a part of a condition.
    pub is_statement: bool,
    /// What it holds then, once the rules have read that.
    pub value: Option<TermId>,
    /// The variable with just that value, as a reader sees it, and where nothing else can have changed it.
    pub narrowed: Option<DeclId>,
    pub settled: Option<DeclId>,
}

/// What one function says about its variables.
#[derive(Default)]
pub(super) struct Slots<'s> {
    /// The place that a reader is shown, and from where on it counts.
    pub anchors: HashedMap<&'s str, (usize, usize)>,
    pub writes: HashedMap<&'s str, Vec<Write>>,
    /// The ones of the file that a function takes: `global $rows`.
    pub globals: HashedSet<&'s str>,
    /// Those that code names in a text: `compact("rows")`.
    pub spelled: HashedSet<&'s str>,
    /// Whether code finds variables by names that nobody can read.
    pub is_computed: bool,
    /// Whether the code of another file runs with the variables of this function.
    pub has_include: bool,
    /// The places that hand a variable to a function, which can take it by reference and change it.
    passes: HashedMap<&'s str, Vec<usize>>,
    /// Those with a second name, or with a value from another call of the function: `&$row`, `static $row`.
    shared: HashedSet<&'s str>,
    loops: Vec<Range<usize>>,
    has_jumps: bool,
}

/// Variables that the language fills by itself.
pub(crate) fn is_given(name: &str) -> bool {
    matches!(
        name,
        "argc" | "argv" | "GLOBALS" | "_SERVER" | "_ENV" | "_GET" | "_POST" | "_REQUEST" | "_FILES" | "_COOKIE" | "_SESSION"
    )
}

/// The name of a variable without its sign.
pub(super) fn plain<'s>(source: &'s str, node: Node) -> &'s str {
    source[node.byte_range()].trim_start_matches('$')
}

/// What `"${name}"` names.
pub(super) fn in_braces(node: Node) -> Option<Node> {
    parts(node).next().filter(|inner| node.kind() == "dynamic_variable_name" && inner.kind() == "name")
}

impl<'s> Slots<'s> {
    /// Whether a function takes the variable before a place.
    pub(super) fn is_passed_before(&self, name: &str, at: usize) -> bool {
        self.shared.contains(name) || self.passes.get(name).is_some_and(|passes| passes[0] < at)
    }

    /// Whether the value that a write gives is certainly the one at a place behind it in the same block.
    pub(super) fn is_settled(&self, name: &str, write: &Write, at: usize) -> bool {
        if self.is_computed || self.has_include || self.has_jumps || self.shared.contains(name) {
            return false;
        }
        let passes = self.passes.get(name).map_or(&[][..], |passes| &passes[..]);
        let next = passes.partition_point(|pass| *pass < write.from);
        if passes.get(next).is_some_and(|pass| *pass < at) {
            return false;
        }
        // What stands further down runs before the place if a loop comes back to it, and not to the write.
        let writes = self.writes.get(name).into_iter().flatten().rev().take_while(|other| other.from > at);
        let mut later = writes.map(|other| other.at).chain(passes[next..].iter().copied()).peekable();
        if later.peek().is_none() {
            return true;
        }
        let later: Vec<_> = later.collect();
        let first = self.loops.partition_point(|each| each.start < write.at);
        let around = self.loops[first..].iter().take_while(|each| each.start < at).find(|each| each.contains(&at));
        around.is_none_or(|around| !later.iter().any(|other| around.contains(other)))
    }

    /// Reads the code of one function, or what stands outside of all of them.
    pub(super) fn of<'t>(source: &'s str, code: impl Iterator<Item = Node<'t>>, is_file: bool) -> Self {
        let mut scan = Scan { source, is_file, slots: Self::default(), loose: Vec::new() };
        for node in code {
            // The statements of a file are one block.
            scan.node(node, if is_file { 0..source.len() } else { node.byte_range() }, false);
        }
        let Scan { mut slots, loose, .. } = scan;
        // A list only says where a variable comes from that nothing else gives a value.
        for (name, at, from) in loose {
            slots.anchors.entry(name).or_insert((at, from));
        }
        slots.writes.values_mut().for_each(|writes| writes.sort_by_key(|write| write.at));
        slots.passes.values_mut().for_each(|passes| passes.sort_unstable());
        slots
    }
}

struct Scan<'s> {
    source: &'s str,
    is_file: bool,
    slots: Slots<'s>,
    loose: Vec<(&'s str, usize, usize)>,
}

impl<'s> Scan<'s> {
    fn write(&mut self, node: Node, from: usize, block: &Range<usize>, is_statement: bool) {
        let write = Write { at: node.start_byte(), from, block: block.clone(), is_statement, value: None, narrowed: None, settled: None };
        self.slots.writes.entry(plain(self.source, node)).or_default().push(write);
    }

    fn anchor(&mut self, node: Node, from: usize) {
        let name = plain(self.source, node);
        if name != "this" && !is_given(name) {
            self.slots.anchors.entry(name).or_insert((node.start_byte(), from));
        }
    }

    /// `[$first, [$second]] = rows()`
    fn taken(&mut self, list: Node, from: usize, block: &Range<usize>) {
        for part in parts(list) {
            if part.kind() == "variable_name" {
                self.write(part, from, block, false);
                self.loose.push((plain(self.source, part), part.start_byte(), from));
            } else if matches!(part.kind(), "list_literal" | "by_ref" | "array_creation_expression" | "array_element_initializer" | "pair") {
                self.taken(part, from, block);
            }
        }
    }

    /// Gives the variable, or those in the list, at `node` a value.
    fn given(&mut self, node: Node, from: usize, block: &Range<usize>, is_statement: bool) {
        match node.kind() {
            "variable_name" => {
                self.anchor(node, from);
                self.write(node, from, block, is_statement);
            }
            "by_ref" | "pair" => parts(node).for_each(|part| self.given(part, from, block, is_statement)),
            "list_literal" | "array_creation_expression" => self.taken(node, from, block),
            _ => {}
        }
    }

    fn children(&mut self, node: Node, block: &Range<usize>) {
        let is_statement = node.kind() == "expression_statement";
        for part in parts(node) {
            // Without braces, one statement is the whole block.
            let is_body = Some(part) == node.child_by_field_name("body");
            self.node(part, if is_body { part.byte_range() } else { block.clone() }, is_statement);
        }
    }

    fn node(&mut self, node: Node, block: Range<usize>, is_statement: bool) {
        let end = node.end_byte();
        match node.kind() {
            // A reference lets the closure give the variable another value at any time.
            "anonymous_function" => {
                let clause = parts(node).find(|part| part.kind() == "anonymous_function_use_clause");
                for reference in clause.into_iter().flat_map(parts).filter(|part| part.kind() == "by_ref") {
                    parts(reference).for_each(|name| self.write(name, name.end_byte(), &block, false));
                    self.share(reference);
                }
                return;
            }
            "arrow_function" | "function_definition" | "class_declaration" | "interface_declaration" | "trait_declaration"
            | "enum_declaration" => return,
            "anonymous_class" => {
                let arguments = parts(node).filter(|part| part.kind() == "arguments");
                return arguments.for_each(|part| self.node(part, block.clone(), false));
            }
            "by_ref" => self.share(node),
            "argument" => {
                if let Some(value) = parts(node).last().filter(|value| value.kind() == "variable_name") {
                    self.slots.passes.entry(plain(self.source, value)).or_default().push(value.start_byte());
                }
            }
            "goto_statement" => self.slots.has_jumps = true,
            "assignment_expression" | "reference_assignment_expression" => {
                if node.kind() == "reference_assignment_expression" {
                    self.share(node);
                }
                if let Some(left) = node.child_by_field_name("left") {
                    self.given(left, end, &block, is_statement);
                }
                let other = node.child_by_field_name("right").filter(|right| right.kind() == "variable_name");
                if let Some(other) = other.filter(|_| node.kind() == "reference_assignment_expression") {
                    self.write(other, end, &block, false);
                }
            }
            "augmented_assignment_expression" | "update_expression" => {
                let of = node.child_by_field_name("left").or(node.child_by_field_name("argument"));
                if let Some(of) = of.filter(|of| of.kind() == "variable_name") {
                    self.write(of, end, &block, false);
                }
            }
            "unset_statement" => {
                parts(node).filter(|part| part.kind() == "variable_name").for_each(|part| self.write(part, end, &block, false));
            }
            "foreach_statement" => {
                let body = node.child_by_field_name("body");
                let block = body.map_or(block.clone(), |body| body.byte_range());
                // It has the value as soon as the body runs.
                for part in parts(node).skip(1).filter(|part| Some(*part) != body) {
                    self.given(part, part.start_byte(), &(part.start_byte()..block.end), true);
                }
            }
            "static_variable_declaration" | "catch_clause" => {
                if node.kind() == "static_variable_declaration" {
                    self.share(node);
                }
                if let Some(name) = node.child_by_field_name("name") {
                    let block = if node.kind() == "catch_clause" { node.byte_range() } else { block.clone() };
                    self.given(name, name.end_byte(), &block, true);
                }
            }
            "global_declaration" => {
                let names = parts(node).filter(|part| part.kind() == "variable_name").map(|part| plain(self.source, part));
                self.slots.globals.extend(names);
            }
            "dynamic_variable_name" => self.slots.is_computed |= in_braces(node).is_none(),
            "include_expression" | "include_once_expression" | "require_expression" | "require_once_expression" => {
                self.slots.has_include = true;
            }
            "function_call_expression" => self.call(node),
            _ => {}
        }
        if matches!(node.kind(), "for_statement" | "foreach_statement" | "while_statement" | "do_statement") {
            self.slots.loops.push(node.byte_range());
        }
        let is_block = matches!(node.kind(), "compound_statement" | "colon_block" | "case_statement" | "default_statement");
        let block = if is_block { node.byte_range() } else { block };
        self.children(node, &block);
    }

    /// The variables of a node can change through another name.
    fn share(&mut self, node: Node) {
        let names = parts(node).filter(|part| part.kind() == "variable_name").map(|part| plain(self.source, part));
        self.slots.shared.extend(names);
    }

    /// Functions that find variables by their names.
    fn call(&mut self, node: Node) {
        let Some(function) = node.child_by_field_name("function") else { return };
        let name = self.source[function.byte_range()].trim_start_matches('\\').to_ascii_lowercase();
        match &*name {
            "extract" | "parse_str" | "get_defined_vars" | "eval" => self.slots.is_computed = true,
            "compact" => {
                for argument in node.child_by_field_name("arguments").into_iter().flat_map(parts) {
                    let value = parts(argument).last().filter(|value| matches!(value.kind(), "string" | "encapsed_string"));
                    match value.and_then(|value| text_in(self.source, value)) {
                        Some(name) => {
                            self.slots.spelled.insert(name);
                        }
                        None => self.slots.is_computed = true,
                    }
                }
            }
            _ => {}
        }
    }
}

/// What stands between the quotes of a string in which the parser sees one piece of text.
pub(super) fn text_in<'s>(source: &'s str, string: Node) -> Option<&'s str> {
    let mut inside = parts(string);
    let only = inside.next().filter(|only| only.kind() == "string_content")?;
    inside.next().is_none().then(|| &source[only.byte_range()])
}
