/** Characters of a word that count as one token. */
const WORD_PIECE_LENGTH = 8;

/** Classes of ASCII codes: word characters (letters, digits, `_`) and whitespace; the rest is punctuation. */
const WORD = 1;
const WHITESPACE = 2;
const ASCII_CLASSES = new Uint8Array(128);
for (const [first, last] of [
  ["0", "9"],
  ["A", "Z"],
  ["a", "z"],
  ["_", "_"],
] as const) {
  ASCII_CLASSES.fill(WORD, first.charCodeAt(0), last.charCodeAt(0) + 1);
}
for (const char of " \t\n\v\f\r") ASCII_CLASSES[char.charCodeAt(0)] = WHITESPACE;

const UNICODE_WHITESPACE = /\s/u;
const NON_WHITESPACE = /\S/u;

/**
 * After this many ASCII whitespace characters in a row, such as blank lines, a regular expression finds the next
 * character that is not whitespace, so the loop does not visit each one.
 */
const LONG_WHITESPACE_RUN = 32;

/**
 * Codegraph's default token count, an estimate of what model tokenizers count for source code: a word of ASCII letters,
 * digits and underscores counts one token for every 8 characters, and every other character except whitespace counts
 * one token. A character outside ASCII counts on its own, which overcounts words in alphabets such as Cyrillic.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  let wordLength = 0;
  let whitespaceRun = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 128) {
      wordLength = 0;
      whitespaceRun = 0;
      // A surrogate pair is one character, and no whitespace lies outside the Basic Multilingual Plane.
      if (text.codePointAt(index)! > 0xffff) index++;
      else if (UNICODE_WHITESPACE.test(text[index]!)) continue;
      tokens++;
      continue;
    }
    const charClass = ASCII_CLASSES[code];
    if (charClass === WORD) {
      whitespaceRun = 0;
      if (wordLength % WORD_PIECE_LENGTH === 0) tokens++;
      wordLength++;
      continue;
    }
    wordLength = 0;
    if (charClass === WHITESPACE) {
      if (++whitespaceRun === LONG_WHITESPACE_RUN) {
        const skipped = text.slice(index + 1).search(NON_WHITESPACE);
        if (skipped < 0) break;
        index += skipped;
        whitespaceRun = 0;
      }
      continue;
    }
    whitespaceRun = 0;
    tokens++;
  }
  return tokens;
}
