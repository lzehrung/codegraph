import type { MatrixCell } from "../call-form-matrix/types.js";

type EcmascriptLanguage = "js" | "ts" | "tsx";

const FILES: Readonly<Record<EcmascriptLanguage, string>> = { js: "calls.js", ts: "calls.ts", tsx: "calls.tsx" };

/**
 * One bare call through a `for-of` variable, one through a `catch` parameter, and one through the variable of the first
 * of two plain `for` loops that declare the same name, each with a same-named function that the call must not reach. A
 * call outside the block still reaches the function (`plain`, and the call after the block), so the cell fails when
 * either the variable stops binding or the function stops being the answer outside.
 */
export function loopCatchShadowCells(language: EcmascriptLanguage): MatrixCell[] {
  const file = FILES[language];
  const typed = language !== "js";
  const callbacks = typed ? "callbacks: Array<() => void>" : "callbacks";
  const loop = [
    typed ? "function hit(): void {}" : "function hit() {}",
    "function plain() { hit(); }",
    `function owner(${callbacks}) {`,
    "    for (const hit of callbacks) hit();",
    "    return 0;",
    "}",
    "",
  ];
  const caught = [
    typed ? "function hit(): void {}" : "function hit() {}",
    "function plain() { hit(); }",
    "function owner() {",
    "    try {",
    "        plain();",
    "    } catch (hit) {",
    "        hit();",
    "    }",
    "}",
    "",
  ];
  const element = typed ? "callbacks[0]!" : "callbacks[0]";
  const plain = [
    typed ? "function hit(): void {}" : "function hit() {}",
    "function plain() { hit(); }",
    `function owner(${callbacks}) {`,
    `    for (let hit = ${element}; hit; ) { hit(); break; }`,
    `    for (let hit = ${element}; hit; ) { break; }`,
    "    return 0;",
    "}",
    "",
  ];
  const edges = (caller: string) =>
    [
      { label: "calls", fromFile: file, fromName: "plain", toFile: file, toName: "hit", toKind: "function" },
      {
        label: "calls",
        fromFile: file,
        fromName: caller,
        toFile: file,
        toName: "hit",
        toKind: "function",
        absent: true,
      },
    ] as const;
  return [
    {
      id: `${language}/bare-call-loop-variable-shadow`,
      language,
      callForm: "bare-call",
      files: { [file]: loop.join("\n") },
      use: { file, line: 4, token: "hit", occurrence: 2 },
      expected: { file, line: 4, token: "hit" },
      decoy: { file, line: 1, token: "hit" },
      decoyKind: "callable",
      edge: { label: "calls", fromFile: file, fromName: "owner" },
      extraEdges: edges("owner"),
    },
    {
      id: `${language}/bare-call-catch-parameter-shadow`,
      language,
      callForm: "bare-call",
      files: { [file]: caught.join("\n") },
      use: { file, line: 7, token: "hit" },
      expected: { file, line: 6, token: "hit" },
      decoy: { file, line: 1, token: "hit" },
      decoyKind: "callable",
      edge: { label: "calls", fromFile: file, fromName: "owner" },
      extraEdges: edges("owner"),
    },
    {
      id: `${language}/bare-call-for-variable-shadow`,
      language,
      callForm: "bare-call",
      files: { [file]: plain.join("\n") },
      use: { file, line: 4, token: "hit", occurrence: 3 },
      expected: { file, line: 4, token: "hit" },
      decoy: { file, line: 5, token: "hit" },
      decoyKind: "callable",
      edge: { label: "calls", fromFile: file, fromName: "owner" },
      extraEdges: edges("owner"),
    },
  ];
}
