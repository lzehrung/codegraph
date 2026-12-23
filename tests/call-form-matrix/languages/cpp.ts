/** C++ call-form cells (docs/plans/2026-09-28-unified-name-resolution.md, Step 1). */
import type { CallFormOmission, MatrixCell, MatrixExtraEdge } from "../types.js";
import { writtenReceivers } from "./written.js";
import { typeParameterReceiverCell } from "../../helpers/type-parameter-receiver-fixture.js";

const written = writtenReceivers("cpp");
export const cppOmissions: readonly CallFormOmission[] = written.omissions;

const headerFiles = (header: string) => ({
  [header]: "int add(int a, int b);\nint recur(int n);\n",
  "calc.cpp": `#include "${header}"
int add(int a, int b) { return a + b; }
int recur(int n) { return n ? recur(n - 1) : 0; }
`,
  "decoy.cpp": "static int add(int a, int b) { return -1; }\n",
  "use.cpp": `#include "${header}"
int sumPair() { return add(1, 2); }
int idle(int add) { return 0; }
int local() { int *p, add; return 0; }
int prototype() { int add(int, int); return 0; }
auto take() { int add(int, int); return &add; }
`,
});

const moduleUse = "import shapes;\nint probe() { return area(); }\nint unused() { int area; return 0; }\n";

export const cppCells: MatrixCell[] = [
  ...written.cells,
  {
    id: "cpp/bare-call",
    language: "cpp",
    callForm: "bare-call",
    files: headerFiles("calc.hpp"),
    use: { file: "use.cpp", line: 2, token: "add" },
    expected: { file: "calc.hpp", line: 1, token: "add" },
    decoy: { file: "decoy.cpp", line: 1, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "sumPair" },
    extraEdges: [
      { label: "uses", fromFile: "use.cpp", fromName: "sumPair", fromKind: "function" },
      { label: "uses", fromFile: "use.cpp", fromName: "take", fromKind: "function" },
      {
        label: "uses",
        fromFile: "calc.cpp",
        fromName: "recur",
        fromKind: "function",
        toFile: "calc.hpp",
        toName: "recur",
        toKind: "function",
      },
      ...[
        { fromFile: "calc.cpp", fromName: "add" },
        ...["idle", "local", "prototype"].map((fromName) => ({ fromFile: "use.cpp", fromName })),
      ].map((from) => ({ ...from, label: "uses", fromKind: "function", absent: true }) as const),
      ...[
        { fromFile: "calc.cpp", fromName: "add" },
        ...["sumPair", "idle", "local", "prototype", "take"].map((fromName) => ({ fromFile: "use.cpp", fromName })),
      ].map<MatrixExtraEdge>((from) => ({
        ...from,
        label: "uses",
        fromKind: "function",
        toFile: "decoy.cpp",
        toName: "add",
        toKind: "function",
        absent: true,
      })),
    ],
    moved: { files: headerFiles("lib/calc.hpp"), expected: { file: "lib/calc.hpp", line: 1, token: "add" } },
    renameRequiresUpdatedImports: true,
  },
  {
    id: "cpp/qualified-call",
    language: "cpp",
    callForm: "qualified-call",
    files: {
      "tools.hpp": [
        "namespace tools {",
        "  int add(int a, int b) { return a + b; }",
        "}",
        "namespace decoy_ns {",
        "  int add(int a, int b) { return -1; }",
        "}",
        "",
      ].join("\n"),
      "use.cpp": ['#include "tools.hpp"', "int sumPair() {", "  return tools::add(1, 2);", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "add" },
    expected: { file: "tools.hpp", line: 2, token: "add" },
    decoy: { file: "tools.hpp", line: 5, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "sumPair" },
  },
  {
    id: "cpp/self-member-call",
    language: "cpp",
    callForm: "self-member-call",
    files: {
      "widget.hpp": [
        "class Widget {",
        "public:",
        "  int run() { return this->helper(); }",
        "  int helper() { return 1; }",
        "};",
        "",
      ].join("\n"),
      "decoy.hpp": ["class Other {", "public:", "  int helper() { return -1; }", "};", ""].join("\n"),
    },
    use: { file: "widget.hpp", line: 3, token: "helper" },
    expected: { file: "widget.hpp", line: 4, token: "helper" },
    decoy: { file: "decoy.hpp", line: 3, token: "helper" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "widget.hpp", fromName: "run" },
  },
  {
    id: "cpp/typed-local-receiver",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "box.hpp": ["class Box {", "public:", "  int run() { return 1; }", "};", ""].join("\n"),
      "decoy.hpp": ["class Widget {", "public:", "  int run() { return -1; }", "};", ""].join("\n"),
      "use.cpp": ['#include "box.hpp"', "int callWithLocal() {", "  Box b;", "  return b.run();", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "run" },
    expected: { file: "box.hpp", line: 3, token: "run" },
    decoy: { file: "decoy.hpp", line: 3, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "callWithLocal" },
  },
  {
    id: "cpp/static-receiver",
    language: "cpp",
    callForm: "static-receiver",
    files: {
      "counter.hpp": ["class Counter {", "public:", "  static int zero() { return 0; }", "};", ""].join("\n"),
      "decoy.hpp": [
        "inline int localCounter() {",
        "  struct Counter { static int zero() { return -1; } };",
        "  return Counter::zero();",
        "}",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "counter.hpp"',
        '#include "decoy.hpp"',
        "int makeCounter() {",
        "  return Counter::zero();",
        "}",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "zero" },
    expected: { file: "counter.hpp", line: 3, token: "zero" },
    decoy: { file: "decoy.hpp", line: 2, token: "zero" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "makeCounter" },
  },
  {
    // The qualifier names a nested type no export publishes, and a decoy class of the same names sits in another namespace.
    id: "cpp/nested-static-receiver",
    language: "cpp",
    callForm: "static-receiver",
    files: {
      "types.hpp": [
        "namespace toolkit { struct Widget {",
        "  struct Inner { static int make() { return 1; } };",
        "}; }",
        "",
      ].join("\n"),
      "decoy.hpp": [
        "namespace decoy { struct Widget {",
        "  struct Inner { static int make() { return -1; } };",
        "}; }",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "types.hpp"',
        '#include "decoy.hpp"',
        "int callNested() {",
        "  return toolkit::Widget::Inner::make();",
        "}",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "make" },
    expected: { file: "types.hpp", line: 2, token: "make" },
    decoy: { file: "decoy.hpp", line: 2, token: "make" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "callNested" },
  },
  ...(["other-owner", "same-owner-path", "if-block"] as const).map((variant): MatrixCell => {
    const inBlock = variant === "if-block";
    const decoyOwner = variant === "other-owner" ? "Other" : "Outer";
    return {
      id: `cpp/nested-local-static-${variant}`,
      language: "cpp",
      callForm: "static-receiver",
      files: {
        "decoy.hpp": `struct ${decoyOwner} { struct Inner { static int make() { return -1; } }; };\n`,
        "use.cpp": [
          '#include "decoy.hpp"',
          "int callLocal(bool enabled) {",
          inBlock ? "  if (enabled) {" : "",
          "    struct Outer { struct Inner { static int make() { return 1; } }; };",
          "    return Outer::Inner::make();",
          inBlock ? "  }" : "",
          "  return 0;",
          "}",
          "",
        ].join("\n"),
      },
      use: { file: "use.cpp", line: 5, token: "make" },
      expected: { file: "use.cpp", line: 4, token: "make" },
      decoy: { file: "decoy.hpp", line: 1, token: "make" },
      decoyKind: "callable",
      edge: { label: "calls", fromFile: "use.cpp", fromName: "callLocal" },
    };
  }),
  {
    id: "cpp/construction",
    language: "cpp",
    callForm: "construction",
    files: {
      "widget.hpp": ["class Widget {", "public:", "  Widget() {}", "};", ""].join("\n"),
      "decoy.hpp": ["class Decoy {", "public:", "  Decoy() {}", "};", ""].join("\n"),
      "use.cpp": ['#include "widget.hpp"', "Widget* makeWidget() {", "  return new Widget();", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "Widget" },
    expected: { file: "widget.hpp", line: 1, token: "Widget" },
    decoy: { file: "decoy.hpp", line: 1, token: "Decoy" },
    decoyKind: "type",
    edge: { label: "instantiates", fromFile: "use.cpp", fromName: "makeWidget" },
  },
  {
    id: "cpp/imported-alias",
    language: "cpp",
    callForm: "imported-alias",
    files: {
      "math.hpp": [
        "namespace detailed_math {",
        "  int add(int a, int b) { return a + b; }",
        "}",
        "namespace decoy_ns {",
        "  int add(int a, int b) { return -1; }",
        "}",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "math.hpp"',
        "namespace dm = detailed_math;",
        "int sumPair() {",
        "  return dm::add(1, 2);",
        "}",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "add" },
    expected: { file: "math.hpp", line: 2, token: "add" },
    decoy: { file: "math.hpp", line: 5, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "sumPair" },
  },
  {
    id: "cpp/namespace-alias-shadowing",
    language: "cpp",
    callForm: "imported-alias",
    files: {
      "math.hpp": [
        "namespace target {",
        "  int add(int a, int b) { return a + b; }",
        "}",
        "namespace dm {",
        "  int add(int a, int b) { return -1; }",
        "}",
        "",
      ].join("\n"),
      "use.cpp": [
        '#include "math.hpp"',
        "namespace client {",
        "  namespace dm = target;",
        "  int sumPair() { return dm::add(1, 2); }",
        "}",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "add" },
    expected: { file: "math.hpp", line: 2, token: "add" },
    decoy: { file: "math.hpp", line: 5, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "sumPair" },
  },
  {
    id: "cpp/imported-module-export",
    language: "cpp",
    callForm: "imported-alias",
    files: {
      "shapes.cppm": ["export module shapes;", "export int area() { return 1; }", ""].join("\n"),
      "other.cppm": ["export module other;", "export int area() { return -1; }", ""].join("\n"),
      "use.cpp": moduleUse,
    },
    use: { file: "use.cpp", line: 2, token: "area" },
    expected: { file: "shapes.cppm", line: 2, token: "area" },
    decoy: { file: "other.cppm", line: 2, token: "area" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "probe" },
    extraEdges: [
      { label: "uses", fromFile: "use.cpp", fromName: "probe", fromKind: "function" },
      { label: "uses", fromFile: "use.cpp", fromName: "unused", fromKind: "function", absent: true },
      ...["probe", "unused"].map(
        (fromName) =>
          ({
            label: "uses",
            fromFile: "use.cpp",
            fromName,
            fromKind: "function",
            toFile: "other.cppm",
            toName: "area",
            toKind: "function",
            absent: true,
          }) as const,
      ),
    ],
    // Moved: a named module is found by its declared name, so its file can live anywhere.
    moved: {
      files: {
        "lib/shapes.cppm": ["export module shapes;", "export int area() { return 1; }", ""].join("\n"),
        "other.cppm": ["export module other;", "export int area() { return -1; }", ""].join("\n"),
        "use.cpp": moduleUse,
      },
      expected: { file: "lib/shapes.cppm", line: 2, token: "area" },
    },
  },
  {
    id: "cpp/ambiguous-imported-module-export",
    language: "cpp",
    callForm: "imported-alias",
    files: {
      "alpha.cppm": ["export module shapes;", "export int area() { return 1; }", ""].join("\n"),
      "beta.cppm": ["export module shapes;", "export int area() { return 2; }", ""].join("\n"),
      "other.cppm": ["export module other;", "export int area() { return -1; }", ""].join("\n"),
      "use.cpp": ["import shapes;", "int probe() {", "  return area();", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "area" },
    // Two files declare `shapes`, so `import shapes;` binds neither and the call may reach either `area`.
    expected: "not_found",
    decoy: { file: "alpha.cppm", line: 2, token: "area" },
    decoyKind: "callable",
    decoyAmbiguous: true,
    edge: { label: "calls", fromFile: "use.cpp", fromName: "probe" },
    // Neither declarer of `shapes`, nor the unrelated module with the same function name, receives the call.
    extraEdges: [
      { label: "calls", fromFile: "use.cpp", fromName: "probe", toFile: "beta.cppm", toName: "area", absent: true },
      { label: "calls", fromFile: "use.cpp", fromName: "probe", toFile: "other.cppm", toName: "area", absent: true },
    ],
  },
  {
    id: "cpp/overload-arity",
    language: "cpp",
    callForm: "overload-arity",
    files: {
      "calc.hpp": ["int add(int a, int b);", "int add(int a, int b, int c);", ""].join("\n"),
      "calc.cpp": [
        '#include "calc.hpp"',
        "int add(int a, int b) { return a + b; }",
        "int add(int a, int b, int c) { return a + b + c; }",
        "",
      ].join("\n"),
      "decoy.cpp": ["int add(int a, int b, int c, int d) { return -1; }", ""].join("\n"),
      "use.cpp": ['#include "calc.hpp"', "int sumTriple() {", "  return add(1, 2, 3);", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "add" },
    expected: { file: "calc.hpp", line: 2, token: "add" },
    decoy: { file: "decoy.cpp", line: 1, token: "add" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "sumTriple" },
  },
  {
    id: "cpp/inherited-member",
    language: "cpp",
    callForm: "inherited-member",
    files: {
      "shapes.hpp": [
        "class Base {",
        "public:",
        "  int run() { return 1; }",
        "};",
        "class Derived : public Base {};",
        "",
      ].join("\n"),
      "decoy.hpp": ["class Decoy {", "public:", "  int run() { return -1; }", "};", ""].join("\n"),
      "use.cpp": ['#include "shapes.hpp"', "int callDerived() {", "  Derived d;", "  return d.run();", "}", ""].join(
        "\n",
      ),
    },
    use: { file: "use.cpp", line: 4, token: "run" },
    expected: { file: "shapes.hpp", line: 3, token: "run" },
    decoy: { file: "decoy.hpp", line: 3, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "callDerived" },
  },
  {
    id: "cpp/inherited-member-static-hides",
    language: "cpp",
    callForm: "inherited-member",
    files: {
      "shapes.hpp": [
        "class Base {",
        "public:",
        "  int run() { return 1; }",
        "};",
        "class Derived : public Base {",
        "public:",
        "  static int run(int value) { return value; }",
        "};",
        "",
      ].join("\n"),
      "use.cpp": ['#include "shapes.hpp"', "int callDerived() {", "  Derived d;", "  return d.run();", "}", ""].join(
        "\n",
      ),
    },
    use: { file: "use.cpp", line: 4, token: "run" },
    expected: "not_found",
    decoy: { file: "shapes.hpp", line: 3, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "callDerived" },
  },
  {
    id: "cpp/super-call",
    language: "cpp",
    callForm: "super-call",
    files: {
      "shapes.hpp": [
        "class Base {",
        "public:",
        "  int run() { return 1; }",
        "};",
        "class Decoy {",
        "public:",
        "  int run() { return -1; }",
        "};",
        "class Derived : public Base {",
        "public:",
        "  int callBase() { return Base::run() + 1; }",
        "};",
        "",
      ].join("\n"),
    },
    use: { file: "shapes.hpp", line: 11, token: "run" },
    expected: { file: "shapes.hpp", line: 3, token: "run" },
    decoy: { file: "shapes.hpp", line: 7, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "shapes.hpp", fromName: "callBase" },
  },
  {
    id: "cpp/typed-local-receiver-block-shadow",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "scope.cpp": [
        "struct A { int run() { return 1; } };",
        "struct B { int run() { return 2; } };",
        "int run() { return -1; }",
        "",
        "int nested(bool flag) {",
        "    A y;",
        "    if (flag) {",
        "        B y;",
        "        return y.run();",
        "    }",
        "    return y.run();",
        "}",
      ].join("\n"),
    },
    use: { file: "scope.cpp", line: 11, token: "run" },
    expected: { file: "scope.cpp", line: 1, token: "run" },
    decoy: { file: "scope.cpp", line: 3, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "scope.cpp", fromName: "nested" },
  },
  {
    id: "cpp/template-function-name-stays-visible",
    language: "cpp",
    callForm: "bare-call",
    files: {
      "scope.cpp": [
        "struct Widget {};",
        "template <typename Widget> void generic(Widget&) {}",
        "void use() { Widget w; generic(w); }",
        "",
      ].join("\n"),
      "decoy.cpp": "void generic(int) {}\n",
    },
    use: { file: "scope.cpp", line: 3, token: "generic" },
    expected: { file: "scope.cpp", line: 2, token: "generic" },
    decoy: { file: "decoy.cpp", line: 1, token: "generic" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "scope.cpp", fromName: "use" },
  },
  typeParameterReceiverCell("cpp"),
];
