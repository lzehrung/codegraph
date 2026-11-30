/**
 * Returns whether identifier equality needs Unicode processing. Java also sends C0
 * controls through its normalization path because some are identifier-ignorable.
 * UTF-16 code units answer exactly what code points would: every code point above
 * U+007F has a code unit above 0x7F (both halves of a surrogate pair, a lone surrogate),
 * and a C0 control is a single code unit.
 */
export function hasNonAsciiCodePoint(value: string, includeC0Controls = false): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit > 0x7f || (includeC0Controls && codeUnit <= 0x1f)) return true;
  }
  return false;
}

/**
 * ECMAScript identifier syntax, including ZWNJ and ZWJ continuation characters. Import
 * extraction requires this exact language-conforming grammar.
 */
export const ECMASCRIPT_IDENTIFIER_SOURCE = String.raw`[$_\p{ID_Start}](?:[$_\p{ID_Continue}]|\u200c|\u200d)*`;

/**
 * Bloom-filter tokenization deliberately accepts a superset of every supported identifier
 * grammar: false positives only add verification work, while false negatives can hide a
 * reference. It includes all non-ASCII code points for PHP's unrestricted high bytes; Java's
 * Sc/Pc starts and Mn/Mc/Cf plus identifier-ignorable controls; C# Cf parts; ECMAScript's
 * $/ZWNJ/ZWJ; Python and Rust XID characters; and Go/Kotlin letters, digits, and underscores.
 * Plain ID_Start/ID_Continue drops PHP's non-ID characters, Java Sc/Pc starts and Mn/Mc/Cf/C0
 * parts, and C# Cf parts, so it is not safe here.
 */
export const BLOOM_FILTER_IDENTIFIER_SOURCE = String.raw`[A-Za-z0-9_$\u0000-\u0008\u000E-\u001B\u007F-\u009F\u200C\u200D\u0080-\u{10FFFF}]+`;

/**
 * Non-ASCII code points that end a name where a grammar reads them as whitespace or a line break: Unicode White_Space,
 * and the zero-width U+200B, U+2060, and U+FEFF that the JavaScript, TypeScript, and Python grammars skip. A filter
 * stores the pieces of a token split at these in addition to the whole token.
 */
export const BLOOM_FILTER_SEPARATOR_SOURCE = String.raw`[\u0085\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]`;

/** Unicode XID identifiers, with underscores permitted at every position. */
export const XID_IDENTIFIER_SOURCE = String.raw`[_\p{XID_Start}][_\p{XID_Continue}]*`;

/** Python identifiers use normalized Unicode XID properties (PEP 3131). */
export const PYTHON_IDENTIFIER_SOURCE = XID_IDENTIFIER_SOURCE;

/**
 * PHP identifiers permit ASCII letters/underscore or any byte from 0x80-0xff at every
 * position (non-ASCII bytes are unrestricted), with ASCII digits allowed only after the
 * first character.
 */
export const PHP_IDENTIFIER_SOURCE = String.raw`[A-Za-z_\u{80}-\u{10FFFF}][A-Za-z0-9_\u{80}-\u{10FFFF}]*`;

/**
 * Java identifier-ignorable characters: formatting characters plus the ISO control
 * ranges accepted by Character.isIdentifierIgnorable.
 */
export const JAVA_IDENTIFIER_IGNORABLE_SOURCE = String.raw`\p{Cf}\u0000-\u0008\u000E-\u001B\u007F-\u009F`;

/** C# formatting characters permitted in identifier-part-character. */
export const CSHARP_IDENTIFIER_FORMAT_SOURCE = String.raw`\p{Cf}`;

/** Source spellings that cannot always be excluded by one normalized identifier Bloom probe. */
export const UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN = "__codegraph_unprobeable_identifier__";
const UNPROBEABLE_IDENTIFIER_PATTERN = /\p{Cf}|\\[uU]/u;
export function hasUnprobeableIdentifierSpelling(source: string): boolean {
  return UNPROBEABLE_IDENTIFIER_PATTERN.test(source);
}

const CSHARP_IDENTIFIER_FORMAT_PATTERN = new RegExp(`[${CSHARP_IDENTIFIER_FORMAT_SOURCE}]`, "gu");

/**
 * C# identifier equality: a verbatim `@` prefix and formatting characters (Cf) do not change
 * the identifier, so `@P` and `P` name the same namespace, type, or member.
 */
export function normalizeCsharpIdentifier(name: string): string {
  const withoutVerbatimPrefix = name.startsWith("@") ? name.slice(1) : name;
  return hasNonAsciiCodePoint(withoutVerbatimPrefix)
    ? withoutVerbatimPrefix.replace(CSHARP_IDENTIFIER_FORMAT_PATTERN, "")
    : withoutVerbatimPrefix;
}

/** Normalizes each dotted segment of a C# namespace or type path; a `global::` prefix is kept. */
export function normalizeCsharpQualifiedName(text: string): string {
  const compact = text.replace(/\s+/gu, "");
  const globalPrefix = compact.startsWith("global::") ? "global::" : "";
  const body = compact.slice(globalPrefix.length);
  if (!body) return globalPrefix;
  return globalPrefix + body.split(".").map(normalizeCsharpIdentifier).join(".");
}

/** Kotlin backticks quote one identifier; they are not part of its case-sensitive identity. */
export function normalizeKotlinIdentifier(name: string): string {
  return name.length >= 2 && name.startsWith("`") && name.endsWith("`") ? name.slice(1, -1) : name;
}

/** Swift backticks delimit an identifier but do not change its case-sensitive identity. */
export function normalizeSwiftIdentifier(name: string): string {
  return name.length >= 2 && name.startsWith("`") && name.endsWith("`") ? name.slice(1, -1) : name;
}

/** Normalize the individual identifier segments of a JVM package or import path. */
export function normalizeKotlinQualifiedName(name: string): string {
  return name.includes("`") ? name.split(".").map(normalizeKotlinIdentifier).join(".") : name;
}

/**
 * Go identifiers (`unicode_letter`/`unicode_digit` in the Go spec's `identifier` production)
 * permit a Unicode letter (Lu/Ll/Lt/Lm/Lo) or underscore at every position; continuation
 * additionally allows decimal digits (Nd). Letter-numbers (Nl), other number categories
 * (No), and combining marks are not part of the Go grammar.
 */
export const GO_IDENTIFIER_SOURCE = String.raw`[\p{L}_][\p{L}\p{Nd}_]*`;

/**
 * ASCII-only case fold for a PHP identifier. PHP resolves class, interface, trait, and
 * function names case-insensitively but only across the ASCII range; non-ASCII bytes in a
 * PHP identifier are passed through unchanged. Shared by PHP name comparison and by the
 * bloom filter, which stores both a PHP file's raw identifier spellings and their folded
 * form so a case-variant reference can still be probed with a single folded lookup.
 */
export function foldPhpIdentifierCase(value: string): string {
  let folded = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    folded += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[index]!;
  }
  return folded;
}

/** Decode escapes within an already parsed ECMAScript private identifier token. */
export function ecmaPrivateNameKey(name: string): string {
  if (!name.includes("\\")) return name;
  return name.replace(
    /\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/gu,
    (escape: string, braced?: string, fixed?: string) => {
      const hex = braced ?? fixed;
      if (!hex) return escape;
      const codePoint = Number.parseInt(hex, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : escape;
    },
  );
}
