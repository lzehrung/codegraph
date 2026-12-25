/** Text-level scanners for call-compatibility signature/argument extraction. */
export type BalancedRange = {
  start: number;
  end: number;
  inner: string;
};

export type AngleMode = "always" | "type-context";

export function findOpeningParen(source: string, startIndex: number): number {
  if (startIndex < 0 || startIndex >= source.length) {
    return -1;
  }
  return source.indexOf("(", startIndex);
}

/**
 * The index after the string or comment that starts at `index`, or `index` when none does. An unclosed comment gives
 * -1, and an unclosed string an index past the end of the text.
 */
export function skipStringOrComment(text: string, index: number): number {
  const commentEnd = findCommentEnd(text, index);
  if (commentEnd !== null) return commentEnd;
  const quote = text[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return index;
  for (let current = index + 1; current < text.length; current += 1) {
    if (text[current] === "\\") current += 1;
    else if (text[current] === quote) return current + 1;
  }
  return text.length + 1;
}

/** Open parentheses, brackets and braces around a scan position. */
export class DelimiterDepths {
  private parens = 0;
  private brackets = 0;
  private braces = 0;

  get topLevel(): boolean {
    return !this.parens && !this.brackets && !this.braces;
  }

  /** Counts `char` when it is a delimiter (true); null when it closes one that was never opened. */
  read(char: string | undefined): boolean | null {
    switch (char) {
      case "(":
        this.parens += 1;
        return true;
      case "[":
        this.brackets += 1;
        return true;
      case "{":
        this.braces += 1;
        return true;
      case ")":
        this.parens -= 1;
        return this.parens < 0 ? null : true;
      case "]":
        this.brackets -= 1;
        return this.brackets < 0 ? null : true;
      case "}":
        this.braces -= 1;
        return this.braces < 0 ? null : true;
      default:
        return false;
    }
  }
}

export function findSignatureOpeningParen(source: string, startIndex: number): number {
  if (startIndex < 0) return -1;
  let isTypeAnnotation = false;
  for (let index = startIndex; index < source.length; index += 1) {
    const next = skipStringOrComment(source, index);
    if (next < 0) return -1;
    if (next !== index) {
      index = next - 1;
      continue;
    }
    const char = source[index];
    if (char === "<") {
      index = findBalancedAngleBrackets(source, index);
      if (index < 0) return -1;
    } else if (char === ":") isTypeAnnotation = true;
    else if (char === "=") {
      if (source[index + 1] === ">") index += 1;
      else isTypeAnnotation = false;
    } else if (char === "(") {
      if (!isTypeAnnotation) return index;
      const balanced = findBalancedParentheses(source, index);
      if (!balanced) return -1;
      index = balanced.end - 1;
    }
  }
  return -1;
}

export function findCommentEnd(source: string, index: number): number | null {
  if (source[index] !== "/") {
    return null;
  }

  const nextChar = source[index + 1];
  if (nextChar === "/") {
    const newlineIndex = source.indexOf("\n", index + 2);
    if (newlineIndex < 0) {
      return source.length;
    }
    return newlineIndex;
  }

  if (nextChar === "*") {
    const closeIndex = source.indexOf("*/", index + 2);
    if (closeIndex < 0) {
      return -1;
    }
    return closeIndex + 2;
  }

  return null;
}

export function findCallOpeningParen(source: string, startIndex: number, endIndex?: number): number {
  if (endIndex === undefined) return findOpeningParen(source, startIndex);
  if (endIndex < startIndex || endIndex > source.length) return -1;
  const skipWhitespace = (from: number): number => {
    let at = from;
    while (at < source.length && /\s/.test(source[at]!)) at += 1;
    return at;
  };
  let index = skipWhitespace(endIndex);
  // Type arguments touch the callee's name.
  if (source[index] === "<" && index === endIndex) {
    const closeIndex = findBalancedAngleBrackets(source, index);
    if (closeIndex < 0) return -1;
    index = skipWhitespace(closeIndex + 1);
  }
  return source[index] === "(" ? index : -1;
}

export function findBalancedAngleBrackets(source: string, openIndex: number): number {
  if (source[openIndex] !== "<") return -1;
  const depths = new DelimiterDepths();
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const next = skipStringOrComment(source, index);
    if (next < 0) return -1;
    if (next !== index) {
      index = next - 1;
      continue;
    }
    const char = source[index];
    const delimiter = depths.read(char);
    if (delimiter === null) return -1;
    if (delimiter || !depths.topLevel) continue;
    if (char === "<") depth += 1;
    else if (char === ">" && source[index - 1] !== "=") {
      depth -= 1;
      if (!depth) return index;
    }
  }
  return -1;
}

function findBalanced(source: string, openIndex: number, open: string, close: string): BalancedRange | null {
  if (openIndex < 0 || source[openIndex] !== open) return null;
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const next = skipStringOrComment(source, index);
    if (next < 0) return null;
    if (next !== index) {
      index = next - 1;
      continue;
    }
    if (source[index] === open) depth += 1;
    else if (source[index] === close) {
      depth -= 1;
      if (!depth) return { start: openIndex, end: index + 1, inner: source.slice(openIndex + 1, index) };
    }
  }
  return null;
}

export function findBalancedParentheses(source: string, openIndex: number): BalancedRange | null {
  return findBalanced(source, openIndex, "(", ")");
}

export function findBalancedBraces(source: string, openIndex: number): BalancedRange | null {
  return findBalanced(source, openIndex, "{", "}");
}

export function hasTypeContextBeforeLessThan(text: string, index: number, groupStart: number): boolean {
  const left = text.slice(groupStart, index).trimEnd();
  if (!left) {
    return false;
  }

  const typeKeywordPattern = /(^|[\s([{,:?=<>|&])(?:as|satisfies|new)\s+[A-Za-z_$][\w$.[\]\s]*$/;
  return typeKeywordPattern.test(left) || hasOpenTypeAnnotationBefore(text, index, groupStart);
}

export function hasOpenTypeAnnotationBefore(text: string, index: number, groupStart: number): boolean {
  const depths = new DelimiterDepths();
  let hasTypeAnnotation = false;
  for (let current = groupStart; current < index; current += 1) {
    const next = skipStringOrComment(text, current);
    if (next < 0) return false;
    if (next !== current) {
      current = next - 1;
      continue;
    }
    const char = text[current];
    if (depths.read(char) === null) return false;
    if (!depths.topLevel) continue;
    if (char === ":") hasTypeAnnotation = true;
    else if (char === "=" && text[current + 1] !== ">") hasTypeAnnotation = false;
  }
  return hasTypeAnnotation;
}

export function previousSignificantIndex(text: string, index: number, groupStart: number): number {
  for (let current = index - 1; current >= groupStart; current -= 1) {
    const char = text[current];
    if (char !== undefined && !/\s/.test(char)) {
      return current;
    }
  }
  return -1;
}

export function previousSignificantChar(text: string, index: number, groupStart: number): string | null {
  const previousIndex = previousSignificantIndex(text, index, groupStart);
  if (previousIndex < 0) {
    return null;
  }
  return text[previousIndex] ?? null;
}

export function previousSignificantCharBefore(text: string, index: number, groupStart: number): string | null {
  const previousIndex = previousSignificantIndex(text, index, groupStart);
  if (previousIndex < 0) {
    return null;
  }

  return previousSignificantChar(text, previousIndex, groupStart);
}

export function canStartRegexLiteral(text: string, index: number, groupStart: number): boolean {
  if (text[index] !== "/" || text[index + 1] === "/" || text[index + 1] === "*") {
    return false;
  }

  const previous = previousSignificantChar(text, index, groupStart);
  if (!previous) {
    return true;
  }
  if (previous === ">" && previousSignificantCharBefore(text, index, groupStart) === "=") {
    return true;
  }

  return "([{,=:+-!*?&|;".includes(previous);
}

export function findRegexLiteralEnd(text: string, index: number): number | null {
  if (text[index] !== "/" || text[index + 1] === "/" || text[index + 1] === "*") {
    return null;
  }

  let escaped = false;
  let inCharacterClass = false;
  for (let current = index + 1; current < text.length; current += 1) {
    const char = text[current];
    if (char === "\n" || char === "\r") {
      return -1;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "[") {
      inCharacterClass = true;
      continue;
    }
    if (char === "]") {
      inCharacterClass = false;
      continue;
    }
    if (char === "/" && !inCharacterClass) {
      let endIndex = current + 1;
      while (/[A-Za-z]/.test(text[endIndex] ?? "")) {
        endIndex += 1;
      }
      return endIndex;
    }
  }

  return -1;
}

export function splitTopLevelCommaGroups(
  text: string,
  angleMode: AngleMode,
  detectRegexLiterals = true,
): string[] | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  const groups: string[] = [];
  const depths = new DelimiterDepths();
  let groupStart = 0;
  let angleDepth = 0;
  for (let index = 0; index < text.length; index += 1) {
    let next = skipStringOrComment(text, index);
    if (next === index && detectRegexLiterals && canStartRegexLiteral(text, index, groupStart)) {
      next = findRegexLiteralEnd(text, index) ?? -1;
    }
    // An unclosed comment, regex literal or string leaves the list unreadable.
    if (next < 0 || next > text.length) return null;
    if (next !== index) {
      index = next - 1;
      continue;
    }
    const char = text[index];
    const delimiter = depths.read(char);
    if (delimiter === null) return null;
    if (delimiter || !depths.topLevel) continue;
    const opensAngle =
      char === "<" && (angleDepth || angleMode === "always" || hasTypeContextBeforeLessThan(text, index, groupStart));
    if (opensAngle) angleDepth += 1;
    else if (char === ">" && angleDepth && text[index - 1] !== "=") angleDepth -= 1;
    else if (char === "," && !angleDepth) {
      groups.push(text.slice(groupStart, index).trim());
      groupStart = index + 1;
    }
  }
  if (!depths.topLevel || angleDepth) return null;
  groups.push(text.slice(groupStart).trim());
  if (groups[groups.length - 1] === "") groups.pop();
  return groups;
}
