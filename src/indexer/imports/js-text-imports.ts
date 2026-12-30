export function splitNamedRequireBindingsWithOffsets(
  source: string,
  maskedSource: string,
  blockStart: number,
  blockEnd: number,
): Array<{ spec: string; start: number }> {
  const out: Array<{ spec: string; start: number }> = [];
  let specStart = blockStart;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  const push = (end: number): void => {
    const raw = source.slice(specStart, end);
    const leading = raw.length - raw.trimStart().length;
    const spec = raw.trim();
    if (spec) out.push({ spec, start: specStart - blockStart + leading });
  };
  for (let index = blockStart; index < blockEnd; index += 1) {
    const character = maskedSource[index];
    if (character === "{") braceDepth += 1;
    else if (character === "}") braceDepth -= 1;
    else if (character === "[") bracketDepth += 1;
    else if (character === "]") bracketDepth -= 1;
    else if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth -= 1;
    else if (character === "," && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      push(index);
      specStart = index + 1;
    }
  }
  push(blockEnd);
  return out;
}
