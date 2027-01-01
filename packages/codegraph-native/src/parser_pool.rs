use napi::bindgen_prelude::Result;
#[cfg(test)]
use std::cell::Cell;
use std::cell::RefCell;
use std::collections::HashMap;
use tree_sitter::{Language, Parser, Point, Range, Tree};

struct ParserPool {
    parsers: HashMap<String, Parser>,
}

impl ParserPool {
    fn new() -> Self {
        Self {
            parsers: HashMap::new(),
        }
    }

    fn get_or_create(&mut self, language_id: &str, language: &Language) -> Result<&mut Parser> {
        if self.parsers.contains_key(language_id) {
            return Ok(self.parsers.get_mut(language_id).unwrap());
        }
        let mut parser = Parser::new();
        parser
            .set_language(language)
            .map_err(|err| napi::Error::from_reason(format!("Failed to set parser language: {err}")))?;
        self.parsers.insert(language_id.to_string(), parser);
        Ok(self.parsers.get_mut(language_id).unwrap())
    }
}

thread_local! {
    static PARSER_POOL: RefCell<ParserPool> = RefCell::new(ParserPool::new());
}

#[cfg(test)]
thread_local! {
    static PARSE_INVOCATIONS: Cell<usize> = const { Cell::new(0) };
}

pub(crate) fn parse_source(source: &str, language_id: &str, language: &Language) -> Result<Tree> {
    #[cfg(test)]
    PARSE_INVOCATIONS.with(|count| count.set(count.get() + 1));
    PARSER_POOL.with(|pool| {
        let mut pool = pool.borrow_mut();
        let parser = pool.get_or_create(language_id, language)?;
        parser
            .parse(source, None)
            .ok_or_else(|| napi::Error::from_reason("Failed to parse source".to_string()))
    })
}

/// Parses a part of one line, as if nothing stood around it. Every place in the tree is the one in the whole text.
pub(crate) fn parse_range(
    source: &str,
    range: std::ops::Range<usize>,
    start: Point,
    language_id: &str,
    language: &Language,
) -> Result<Tree> {
    let end_point = Point {
        column: start.column + range.len(),
        ..start
    };
    let part = Range {
        start_byte: range.start,
        end_byte: range.end,
        start_point: start,
        end_point,
    };
    PARSER_POOL.with(|pool| {
        let mut pool = pool.borrow_mut();
        let parser = pool.get_or_create(language_id, language)?;
        let tree = parser
            .set_included_ranges(&[part])
            .ok()
            .and_then(|()| parser.parse(source, None));
        // Without any, the parser reads all of a text again.
        let _ = parser.set_included_ranges(&[]);
        tree.ok_or_else(|| napi::Error::from_reason("Failed to parse source".to_string()))
    })
}

/// Parses some ranges of a text as one, behind words that are not in it: `select ` in front of an expression. Every byte in
/// the tree is the one in the whole text. The rows are not.
pub(crate) fn parse_parts(
    source: &str,
    head: &str,
    ranges: &[std::ops::Range<usize>],
    language_id: &str,
    language: &Language,
) -> Option<Tree> {
    let start = ranges.first()?.start;
    let from = start.checked_sub(head.len())?;
    let point = |byte| Point { row: 0, column: byte };
    let part = |range: &std::ops::Range<usize>| {
        let start_byte = if range.start == start { from } else { range.start };
        Range { start_byte, end_byte: range.end, start_point: point(start_byte), end_point: point(range.end) }
    };
    let parts: Vec<_> = ranges.iter().map(part).collect();
    let mut read = |at: usize, _: Point| match at {
        _ if at < start => &head.as_bytes()[at.max(from) - from..],
        _ => &source.as_bytes()[at.min(source.len())..],
    };
    PARSER_POOL.with(|pool| {
        let mut pool = pool.borrow_mut();
        let parser = pool.get_or_create(language_id, language).ok()?;
        let is_set = parser.set_included_ranges(&parts).is_ok();
        let tree = if is_set { parser.parse_with_options(&mut read, None, None) } else { None };
        let _ = parser.set_included_ranges(&[]);
        tree
    })
}

#[cfg(test)]
pub(crate) fn reset_parse_invocations_for_tests() {
    PARSE_INVOCATIONS.with(|count| count.set(0));
}

#[cfg(test)]
pub(crate) fn parse_invocations_for_tests() -> usize {
    PARSE_INVOCATIONS.with(Cell::get)
}
