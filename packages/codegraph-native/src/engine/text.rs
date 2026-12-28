//! Positions in JavaScript terms: UTF-16 offsets, 1-based lines and 1-based UTF-16 columns.
//!
//! Tree-sitter counts bytes. Every offset is converted once, while facts are built, so nothing after that
//! needs the source text to answer a question about positions.

/// A half-open range of UTF-16 offsets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Span {
    pub start: u32,
    pub end: u32,
}

impl Span {
    pub(crate) fn contains(self, other: Span) -> bool {
        self.start <= other.start && other.end <= self.end
    }

    pub(crate) fn overlaps(self, other: Span) -> bool {
        self.start < other.end && other.start < self.end
    }
}

/// UTF-16 units in a slice of UTF-8 bytes. A continuation byte adds nothing and a four-byte character is a surrogate
/// pair, so the count needs no decoding and a slice may start or end inside a character.
fn units(bytes: &[u8]) -> u32 {
    bytes.iter().map(|&byte| u32::from(byte & 0xC0 != 0x80) + u32::from(byte >= 0xF0)).sum()
}

/// Converts byte offsets of one source to UTF-16 offsets. ASCII text, the ordinary case, needs no table.
pub(crate) struct Utf16Offsets<'s> {
    source: &'s [u8],
    /// Units before each block of `BLOCK` bytes; empty for ASCII text.
    checkpoints: Vec<u32>,
}

const BLOCK: usize = 64;

impl<'s> Utf16Offsets<'s> {
    pub(crate) fn new(source: &'s str) -> Self {
        let bytes = source.as_bytes();
        let mut checkpoints = Vec::new();
        if !bytes.is_ascii() {
            let mut total = 0;
            for block in bytes.chunks(BLOCK) {
                checkpoints.push(total);
                total += units(block);
            }
            checkpoints.push(total);
        }
        Self { source: bytes, checkpoints }
    }

    pub(crate) fn at(&self, byte: usize) -> u32 {
        if self.checkpoints.is_empty() {
            return byte as u32;
        }
        let block = byte / BLOCK;
        self.checkpoints[block] + units(&self.source[block * BLOCK..byte])
    }
}

/// The UTF-16 offset at which each line starts. `\n`, `\r\n` and a lone `\r` end a line, as they do for the TypeScript
/// side (`collectLineStartOffsets`) and in editors.
#[derive(Clone, Debug, Default)]
pub(crate) struct LineStarts {
    starts: Box<[u32]>,
    len: u32,
}

impl LineStarts {
    pub(crate) fn new(source: &str, offsets: &Utf16Offsets) -> Self {
        let bytes = source.as_bytes();
        let ends_line = |at: &usize| bytes[*at] == b'\n' || bytes[*at] == b'\r' && bytes.get(at + 1) != Some(&b'\n');
        let starts = (0..bytes.len()).filter(ends_line).map(|at| offsets.at(at + 1));
        Self { starts: std::iter::once(0).chain(starts).collect(), len: offsets.at(source.len()) }
    }

    /// The offsets and the length, from which [`Self::from_parts`] makes the same again.
    pub(crate) fn parts(&self) -> (Vec<u32>, u32) {
        (self.starts.to_vec(), self.len)
    }

    pub(crate) fn from_parts(starts: Vec<u32>, len: u32) -> Self {
        Self { starts: starts.into(), len }
    }

    /// The length of the text, which is also the offset of its end.
    pub(crate) fn len(&self) -> u32 {
        self.len
    }

    pub(crate) fn line_and_column(&self, offset: u32) -> (u32, u32) {
        let line = self.starts.partition_point(|&start| start <= offset);
        (line as u32, offset - self.starts[line - 1] + 1)
    }

    /// The offset of a 1-based line and column, or nothing when the text has no such place.
    pub(crate) fn offset(&self, line: u32, column: u32) -> Option<u32> {
        let row = usize::try_from(line).ok()?.checked_sub(1)?;
        let offset = self.starts.get(row)?.checked_add(column.checked_sub(1)?)?;
        let end = self.starts.get(row + 1).copied().unwrap_or(self.len + 1);
        (offset < end).then_some(offset)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_positions_after_wide_characters_and_carriage_returns() {
        // "e-acute" is one unit in two bytes, the emoji two units in four bytes.
        let source = "a\u{e9}\u{1f600}b\r\ncd";
        let offsets = Utf16Offsets::new(source);
        let lines = LineStarts::new(source, &offsets);
        let at = |needle: &str| offsets.at(source.find(needle).unwrap());
        assert_eq!(lines.line_and_column(at("b")), (1, 5));
        assert_eq!(lines.line_and_column(at("cd")), (2, 1));
        assert_eq!(lines.offset(2, 2), Some(at("cd") + 1));
        assert_eq!((lines.offset(1, 8), lines.offset(3, 1), lines.offset(0, 1)), (None, None, None));
    }

    #[test]
    fn a_lone_carriage_return_ends_a_line() {
        let source = "const x = '\u{1d11e}';\rconst y = x;\r\n\ny";
        let offsets = Utf16Offsets::new(source);
        let lines = LineStarts::new(source, &offsets);
        let at = |needle: &str| lines.line_and_column(offsets.at(source.find(needle).unwrap()));
        assert_eq!((at("y ="), at("\ny")), ((2, 7), (3, 1)));
        assert_eq!(lines.offset(4, 1), Some(offsets.at(source.len() - 1)));
    }

    #[test]
    fn agrees_with_a_direct_count_beyond_one_block() {
        let source = "x\u{e9}y\u{1f600}\n".repeat(50);
        let offsets = Utf16Offsets::new(&source);
        for (byte, _) in source.char_indices() {
            assert_eq!(offsets.at(byte) as usize, source[..byte].encode_utf16().count());
        }
    }
}
