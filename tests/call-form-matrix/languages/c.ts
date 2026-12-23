/**
 * C call-form cells (docs/plans/2026-09-28-unified-name-resolution.md, Step 1).
 *
 * An ordinary call can resolve by same-file source order or through a prototype in an included
 * header. Moving that prototype requires updating the includes in both translation units.
 */
import type { CallFormOmission, MatrixCell, MatrixExtraEdge } from "../types.js";
import { writtenReceivers } from "./written.js";

const NO_RECEIVER_DISPATCH =
  "C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language " +
  'excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer ' +
  'call emits no receiver edge."';

const NO_NAMESPACES_OR_RENAMING_IMPORTS =
  "C has no namespaces and no renaming import syntax -- `#include` never binds or renames a name.";

const written = writtenReceivers("c");
export const cOmissions: readonly CallFormOmission[] = [
  ...written.omissions,
  { callForm: "qualified-call", reason: NO_NAMESPACES_OR_RENAMING_IMPORTS },
  { callForm: "self-member-call", reason: NO_RECEIVER_DISPATCH },
  { callForm: "typed-local-receiver", reason: NO_RECEIVER_DISPATCH },
  { callForm: "static-receiver", reason: NO_RECEIVER_DISPATCH },
  {
    callForm: "construction",
    reason:
      "C has no construction syntax distinct from an ordinary function call; a struct is stack-declared or " +
      'zero-initialized, never "constructed" through a named form this matrix can address.',
  },
  { callForm: "imported-alias", reason: NO_NAMESPACES_OR_RENAMING_IMPORTS },
  {
    callForm: "overload-arity",
    reason: "C rejects two function declarations with the same name, so argument-count overloading is not expressible.",
  },
  { callForm: "inherited-member", reason: NO_RECEIVER_DISPATCH },
  { callForm: "super-call", reason: NO_RECEIVER_DISPATCH },
];

const headerFiles = (header: string) => ({
  [header]: "int add(int a, int b);\nint recur(int n);\n",
  "calc.c": `#include "${header}"
int add(int a, int b) { return a + b; }
int recur(int n) { return n ? recur(n - 1) : 0; }
`,
  "decoy.c": "static int add(int a, int b) { return -1; }\n",
  "use.c": `#include "${header}"
int sum_pair(void) { return add(1, 2); }
int idle(int add) { return 0; }
int local(void) { int *p, add; return 0; }
int prototype(void) { int add(int, int); return 0; }
int take(void) { int add(int, int); int (*pointer)(int, int) = &add; return pointer != 0; }
`,
});

export const cCells: MatrixCell[] = [
  ...written.cells,
  {
    id: "c/bare-call",
    language: "c",
    callForm: "bare-call",
    files: {
      "calc.c": [
        "int add(int a, int b) {",
        "    return a + b;",
        "}",
        "",
        "int sum_pair(void) {",
        "    return add(1, 2);",
        "}",
        "",
      ].join("\n"),
      "decoy.c": ["int add(int a, int b) {", "    return -1;", "}", ""].join("\n"),
    },
    use: { file: "calc.c", line: 6, token: "add" },
    expected: { file: "calc.c", line: 1, token: "add" },
    decoy: { file: "decoy.c", line: 1, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "calc.c", fromName: "sum_pair" },
  },
  {
    id: "c/header-declaration-name",
    language: "c",
    callForm: "bare-call",
    files: headerFiles("calc.h"),
    use: { file: "use.c", line: 2, token: "add" },
    expected: { file: "calc.h", line: 1, token: "add" },
    decoy: { file: "decoy.c", line: 1, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.c", fromName: "sum_pair" },
    extraEdges: [
      { label: "uses", fromFile: "use.c", fromName: "sum_pair", fromKind: "function" },
      { label: "uses", fromFile: "use.c", fromName: "take", fromKind: "function" },
      {
        label: "uses",
        fromFile: "calc.c",
        fromName: "recur",
        fromKind: "function",
        toFile: "calc.h",
        toName: "recur",
        toKind: "function",
      },
      ...[
        { fromFile: "calc.c", fromName: "add" },
        ...["idle", "local", "prototype"].map((fromName) => ({ fromFile: "use.c", fromName })),
      ].map((from) => ({ ...from, label: "uses", fromKind: "function", absent: true }) as const),
      ...[
        { fromFile: "calc.c", fromName: "add" },
        ...["sum_pair", "idle", "local", "prototype", "take"].map((fromName) => ({ fromFile: "use.c", fromName })),
      ].map<MatrixExtraEdge>((from) => ({
        ...from,
        label: "uses",
        fromKind: "function",
        toFile: "decoy.c",
        toName: "add",
        toKind: "function",
        absent: true,
      })),
    ],
    moved: { files: headerFiles("lib/calc.h"), expected: { file: "lib/calc.h", line: 1, token: "add" } },
  },
];
