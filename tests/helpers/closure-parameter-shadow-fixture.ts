import type { MatrixCell } from "../call-form-matrix/types.js";

const typescript = [
  "function hit(): void {}",
  "function plain(): void { hit(); }",
  "function owner(): void {",
  "    const callback: (action: () => void) => void = hit => {",
  "        hit();",
  "    };",
  "    callback(() => {});",
  "}",
];

const fixtures = {
  rust: {
    file: "calls.rs",
    lines: [
      "fn hit() {}",
      "fn plain() { hit(); }",
      "fn owner() {",
      "    let callback: fn(fn()) = |hit| {",
      "        hit();",
      "    };",
      "    callback(|| {});",
      "}",
    ],
  },
  swift: {
    file: "Calls.swift",
    lines: [
      "func hit() {}",
      "func plain() { hit() }",
      "func owner() {",
      "    let callback = { (hit: () -> Void) in",
      "        hit()",
      "    }",
      "    callback({})",
      "}",
    ],
  },
  csharp: {
    file: "Calls.cs",
    lines: [
      "class Calls {",
      "    static int hit(int value) => value;",
      "    static int plain() => hit(1);",
      "    static void owner() {",
      "        System.Func<System.Func<int, int>, int> callback = hit => {",
      "            return hit(1);",
      "        };",
      "        callback(value => value);",
      "    }",
      "}",
    ],
  },
  js: {
    file: "calls.js",
    lines: [
      "function hit() {}",
      "function plain() { hit(); }",
      "function owner() {",
      "    const callback = hit => {",
      "        hit();",
      "    };",
      "    callback(() => {});",
      "}",
    ],
  },
  ts: { file: "calls.ts", lines: typescript },
  tsx: { file: "calls.tsx", lines: typescript },
};

export function closureParameterShadowCell(language: keyof typeof fixtures) {
  const { file, lines } = fixtures[language];
  const method = language === "csharp";
  const arrow = language === "js" || language === "ts" || language === "tsx";
  const caller = arrow ? "callback" : "owner";
  const parameterLine = method ? 5 : 4;
  return {
    id: `${language}/bare-call-closure-parameter-shadow`,
    language,
    callForm: "bare-call",
    files: { [file]: [...lines, ""].join("\n") },
    use: { file, line: parameterLine + 1, token: "hit" },
    expected: { file, line: parameterLine, token: "hit" },
    decoy: { file, line: method ? 2 : 1, token: "hit" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: file, fromName: caller },
    extraEdges: [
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
    ],
  } satisfies MatrixCell;
}
