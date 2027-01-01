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

const fixedGaps = new Set([
  "cpp/header-declared-member-owner",
  "cpp/trailing-member-macro-receiver",
  "cpp/untyped-shadow",
]);

/** Keep the fixture programs importable by the compiler judge without loading Vitest. */
export function cppCellsForEngine(rust: boolean): readonly MatrixCell[] {
  if (!rust) return cppCells;
  return cppCells.map((cell) => {
    if (fixedGaps.has(cell.id)) {
      const { knownGap: _gap, ...proved } = cell;
      return proved;
    }
    if (cell.id === "cpp/class-type-alias-qualified-call") {
      return { ...cell, expected: { file: "base.hpp", line: 1, token: "check" }, decoyAmbiguous: false };
    }
    if (cell.id === "cpp/imported-module-export") {
      // A positioned call keeps the dependency; no second uses edge is needed at that same use.
      return { ...cell, extraEdges: cell.extraEdges!.map((edge) => ({ ...edge, absent: true })) };
    }
    if (
      cell.id === "cpp/explicit-new-constructor" ||
      cell.id === "cpp/explicit-temporary-constructor" ||
      cell.id === "cpp/explicit-constructor-in-template"
    ) {
      const newExpression = cell.id === "cpp/explicit-new-constructor";
      const inTemplate = cell.id === "cpp/explicit-constructor-in-template";
      const { decoyOccurrence, ...rest } = cell;
      return {
        ...rest,
        expected: { file: "widget.hpp", line: 2, token: "Widget" },
        ...(inTemplate ? { decoyAmbiguous: true, decoyOccurrence: decoyOccurrence! } : {}),
        ...(newExpression ? { edge: { label: "instantiates", fromFile: "use.cpp", fromName: "make", atUse: true } } : {}),
      };
    }
    return cell;
  });
}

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
    id: "cpp/implicit-this-field-receiver",
    language: "cpp",
    callForm: "self-member-call",
    files: {
      "view.hpp": "struct View { int measure() const; };\n",
      "widget.hpp": '#include "view.hpp"\nstruct Widget { View* active; int report(); };\n',
      "decoy.hpp": "namespace decoy { struct View { int measure() const; }; }\n",
      "use.cpp": [
        '#include "widget.hpp"',
        '#include "decoy.hpp"',
        "int Widget::report() { return active->measure(); }",
        "int decoyRead(decoy::View* active) { return active->measure(); }",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "measure" },
    expected: { file: "view.hpp", line: 1, token: "measure" },
    decoy: { file: "decoy.hpp", line: 1, token: "measure" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "widget.hpp", fromName: "report", atUse: true },
  },
  {
    id: "cpp/class-type-alias-qualified-call",
    language: "cpp",
    callForm: "super-call",
    files: {
      "base.hpp": "struct Parent { void check(int); };\n",
      "node.hpp": [
        '#include "base.hpp"',
        "struct Node : Parent {",
        "  using Base = Parent;",
        "  void check(int i);",
        "  void inspect(int i) { Base::check(i); }",
        "  void run(int i);",
        "};",
        "",
      ].join("\n"),
      "node.cpp": [
        '#include "node.hpp"',
        "void Node::check(int i) { Base::check(i); }",
        "void Node::run(int i) { Base::check(i); }",
        "",
      ].join("\n"),
    },
    use: { file: "node.hpp", line: 5, token: "check" },
    expected: "not_found",
    decoyAmbiguous: true,
    decoy: { file: "node.hpp", line: 4, token: "check" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "node.hpp", fromName: "inspect" },
    renameRequiresUpdatedImports: true,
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
    id: "cpp/namespace-template-static-receiver",
    language: "cpp",
    callForm: "static-receiver",
    files: {
      "api.hpp":
        "#define API\nnamespace demo { template<class T> class API Shelf { public: static int stored() { return 1; } }; }\n",
      "decoy.hpp": "namespace decoy { template<class T> struct Shelf { static int stored() { return -1; } }; }\n",
      "use.cpp": '#include "api.hpp"\n#include "decoy.hpp"\nint load() { return demo::Shelf<int>::stored(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "stored" },
    expected: { file: "api.hpp", line: 2, token: "stored" },
    decoy: { file: "decoy.hpp", line: 1, token: "stored" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "load" },
  },
  {
    id: "cpp/namespaced-out-of-line-static-receiver",
    language: "cpp",
    callForm: "static-receiver",
    files: {
      "api.hpp": "#define API\nnamespace studio { class API Widget { public: static int make(); }; }\n",
      "api.cpp": '#include "api.hpp"\nnamespace studio { int Widget::make() { return 4; } }\n',
      "decoy.hpp": "namespace decoy { struct Widget { static int make() { return -1; } }; }\n",
      "use.cpp": '#include "api.hpp"\n#include "decoy.hpp"\nint staticUse() { return studio::Widget::make(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "make" },
    expected: { file: "api.hpp", line: 2, token: "make" },
    decoy: { file: "decoy.hpp", line: 1, token: "make" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "staticUse" },
    knownGap: {
      reason: "Missing calls edge to a namespaced out-of-line static method",
      classification: "common-code-miss",
      repro: "studio::Widget::make() reaches the header declaration in goto but adds no calls edge.",
    },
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
    id: "cpp/conditional-same-signature",
    language: "cpp",
    callForm: "bare-call",
    files: {
      "use.cpp": [
        "#if USE_ALTERNATE",
        "static int select() { return 1; }",
        "#else",
        "static int select() { return 2; }",
        "#endif",
        "int read() { return select(); }",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 6, token: "select" },
    expected: "not_found",
    decoy: { file: "use.cpp", line: 2, token: "select" },
    decoyKind: "callable",
    decoyAmbiguous: true,
    edge: { label: "calls", fromFile: "use.cpp", fromName: "read" },
  },
  {
    id: "cpp/construction",
    language: "cpp",
    callForm: "construction",
    files: {
      "widget.hpp": "class Widget { int size; };\n",
      "decoy.hpp": "namespace decoy { class Widget { int size; }; }\n",
      "use.cpp": ['#include "widget.hpp"', "Widget* makeWidget() {", "  return new Widget();", "}", ""].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "Widget" },
    expected: { file: "widget.hpp", line: 1, token: "Widget" },
    decoy: { file: "decoy.hpp", line: 1, token: "Widget" },
    decoyKind: "type",
    edge: { label: "instantiates", fromFile: "use.cpp", fromName: "makeWidget" },
  },
  ...(
    [
      ["explicit-new-constructor", "new Widget(1)", "", 26],
      ["explicit-temporary-constructor", "Widget(1)", "", 22],
      ["explicit-constructor-in-template", "Widget(1)", "template<class T> ", 40],
    ] as const
  ).map(
    ([form, expression, prefix, column]): MatrixCell => ({
      id: `cpp/${form}`,
      language: "cpp",
      callForm: "construction",
      files: {
        "widget.hpp": "#define API\nclass API Widget { public: explicit Widget(int); };\n",
        "decoy.hpp": "namespace decoy { inline int Widget(int size) { return size; } }\n",
        "use.cpp": `#include "widget.hpp"\n#include "decoy.hpp"\n${prefix}auto make() { return ${expression}; }\n`,
      },
      use: { file: "use.cpp", line: 3, token: "Widget" },
      expected: "not_found",
      decoy: { file: "decoy.hpp", line: 1, token: "Widget" },
      decoyOccurrence: `use.cpp:3:${column}`,
      decoyKind: "callable",
    }),
  ),
  ...([false, true] as const).map(
    (explicit): MatrixCell => ({
      id: `cpp/qualified-base-initializer-${explicit ? "explicit" : "implicit"}`,
      language: "cpp",
      callForm: "construction",
      files: {
        "widget.hpp": `namespace studio { struct Widget { ${explicit ? "explicit Widget(int);" : "int value;"} }; }\n`,
        "decoy.hpp": "namespace decoy { int Widget(int value) { return value; } }\n",
        "use.cpp": [
          '#include "widget.hpp"',
          '#include "decoy.hpp"',
          "struct Child : studio::Widget {",
          `  Child() : studio::Widget(${explicit ? "1" : ""}) {}`,
          "};",
        ].join("\n"),
      },
      use: { file: "use.cpp", line: 4, token: "Widget" },
      expected: explicit ? "not_found" : { file: "widget.hpp", line: 1, token: "Widget" },
      decoy: { file: "decoy.hpp", line: 1, token: "Widget" },
      ...(explicit
        ? {
            knownGap: {
              reason: "An unresolved qualified base initializer makes a different namespace's callable partial",
              classification: "rare-form-miss",
              repro:
                "studio::Widget(1) stays unresolved, but findReferences of decoy::Widget overstates its uncertainty.",
            },
          }
        : {}),
      decoyKind: "callable",
    }),
  ),
  {
    id: "cpp/trailing-member-macro-receiver",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "api.hpp":
        "#define API\n#define NOEXCEPT noexcept\nnamespace lib {\nclass API Widget {\npublic:\n  int run(int value) NOEXCEPT;\n};\n}\n",
      "decoy.hpp": "namespace decoy { struct Widget { int run(int value) { return value; } }; }\n",
      "use.cpp": '#include "api.hpp"\n#include "decoy.hpp"\nint work(lib::Widget& item) { return item.run(1); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "run" },
    expected: { file: "api.hpp", line: 6, token: "run" },
    decoy: { file: "decoy.hpp", line: 1, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "work" },
    knownGap: {
      reason: "An export-macro class with a trailing member macro can lose its class body",
      classification: "rare-form-miss",
      repro: "item.run(1) in a consumer of class API Widget with a trailing NOEXCEPT macro stays unresolved.",
    },
  },
  {
    id: "cpp/export-macro-member-call",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "widget.hpp": "#define API\nnamespace lib { class API Widget { public: int run() { return 1; } }; }\n",
      "decoy.hpp": "namespace decoy { class Widget { public: int run() { return 0; } }; }\n",
      "use.cpp": '#include "widget.hpp"\n#include "decoy.hpp"\nint work() { lib::Widget item; return item.run(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "run" },
    expected: { file: "widget.hpp", line: 2, token: "run" },
    decoy: { file: "decoy.hpp", line: 1, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "work" },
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
    edge: { label: "calls", fromFile: "use.cpp", fromName: "probe", atUse: true },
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
        "namespace app { class Base {",
        "public:",
        "  int run() { return 1; }",
        "}; }",
        "namespace app { class Derived : public Base {}; }",
        "",
      ].join("\n"),
      "decoy.hpp": ["namespace decoy { class Base {", "public:", "  int run() { return -1; }", "}; }", ""].join("\n"),
      "use.cpp": [
        '#include "shapes.hpp"',
        '#include "decoy.hpp"',
        "int callDerived() {",
        "  app::Derived d;",
        "  return d.run();",
        "}",
        "",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 5, token: "run" },
    expected: { file: "shapes.hpp", line: 3, token: "run" },
    decoy: { file: "decoy.hpp", line: 3, token: "run" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "callDerived" },
  },
  {
    id: "cpp/qualified-inherited-member",
    language: "cpp",
    callForm: "super-call",
    files: {
      "shapes.hpp": [
        "namespace app { struct Base { int helper() { return 1; } };",
        "struct Derived : Base { int run(); }; }",
        "namespace noise { struct Base { int helper() { return -1; } }; }",
        "",
      ].join("\n"),
      "use.cpp": ['#include "shapes.hpp"', "namespace app { int Derived::run() { return Base::helper(); } }", ""].join(
        "\n",
      ),
    },
    use: { file: "use.cpp", line: 2, token: "helper" },
    expected: { file: "shapes.hpp", line: 1, token: "helper" },
    decoy: { file: "shapes.hpp", line: 3, token: "helper" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "shapes.hpp", fromName: "run" },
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
  {
    id: "cpp/prototype-parameter-does-not-hide-callable",
    language: "cpp",
    callForm: "bare-call",
    files: {
      "api.hpp": "int ready();\nvoid start(int ready);\n",
      "use.cpp": '#include "api.hpp"\nvoid check(int ready);\nint run() { return ready(); }\n',
      "decoy.cpp": "namespace decoy { int ready() { return -1; } }\n",
    },
    use: { file: "use.cpp", line: 3, token: "ready" },
    expected: { file: "api.hpp", line: 1, token: "ready" },
    decoy: { file: "decoy.cpp", line: 1, token: "ready" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "run" },
  },
  {
    id: "cpp/elaborated-type-prototype",
    language: "cpp",
    callForm: "bare-call",
    files: {
      "api.hpp": "struct A { int value; };\nstruct A f();\n",
      "decoy.hpp": "namespace decoy { struct A {}; int f(); }\n",
      "use.cpp": '#include "api.hpp"\n#include "decoy.hpp"\nvoid invoke() { f(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "f" },
    expected: { file: "api.hpp", line: 2, token: "f" },
    decoy: { file: "decoy.hpp", line: 1, token: "f" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "invoke" },
  },
  {
    id: "cpp/member-initializer-name",
    language: "cpp",
    callForm: "construction",
    files: {
      "cfg.hpp": "struct Config {\n  int value;\n  Config(int value)\n      : value(\n          value) {}\n};\n",
      "use.cpp": '#include "cfg.hpp"\nConfig cfg(1);\n',
    },
    use: { file: "cfg.hpp", line: 4, token: "value" },
    expected: { file: "cfg.hpp", line: 2, token: "value" },
    decoy: { file: "cfg.hpp", line: 3, token: "value" },
    decoyKind: "callable",
  },
  {
    id: "cpp/typed-receiver-in-enclosing-namespace",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "api.hpp": "namespace toolkit::model { inline namespace v1 { struct Node { int height() const; }; } }\n",
      "decoy.hpp": "namespace decoy { struct Node { int height() const; }; }\n",
      "use.cpp": [
        '#include "api.hpp"',
        '#include "decoy.hpp"',
        "namespace toolkit::model::usage { int run(const Node* node) { return node->height(); } }",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "height" },
    expected: { file: "api.hpp", line: 1, token: "height" },
    decoy: { file: "decoy.hpp", line: 1, token: "height" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "run" },
  },
  {
    id: "cpp/typed-receiver-after-forward-declaration",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "api.hpp": "namespace model {\nstruct Node;\nstruct Node { int height() const; };\n}\n",
      "decoy.hpp": "namespace decoy { struct Node { int height() const; }; }\n",
      "use.cpp": [
        '#include "api.hpp"',
        '#include "decoy.hpp"',
        "int run(const model::Node* node) { return node->height(); }",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 3, token: "height" },
    expected: { file: "api.hpp", line: 3, token: "height" },
    decoy: { file: "decoy.hpp", line: 1, token: "height" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "run" },
  },
  {
    id: "cpp/typed-for-init-receiver",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "api.hpp": "namespace model { struct Node { const Node* next() const; int height() const; }; }\n",
      "decoy.hpp": "namespace decoy { struct Node { int height() const; }; }\n",
      "use.cpp": [
        '#include "api.hpp"',
        '#include "decoy.hpp"',
        "void run(const model::Node* start) {",
        "  for (const model::Node* node = start; node; node = node->next()) node->height();",
        "}",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "height" },
    expected: { file: "api.hpp", line: 1, token: "height" },
    decoy: { file: "decoy.hpp", line: 1, token: "height" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "run" },
  },
  {
    id: "cpp/typed-range-for-receiver",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "api.hpp": "namespace model { struct Node { int height() const; }; }\n",
      "decoy.hpp": "namespace decoy { struct Node { int height() const; }; }\n",
      "use.cpp": [
        '#include "api.hpp"',
        '#include "decoy.hpp"',
        "void run(const model::Node (&nodes)[2]) {",
        "  for (const model::Node& node : nodes) node.height();",
        "}",
      ].join("\n"),
    },
    use: { file: "use.cpp", line: 4, token: "height" },
    expected: { file: "api.hpp", line: 1, token: "height" },
    decoy: { file: "decoy.hpp", line: 1, token: "height" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "run" },
  },
  typeParameterReceiverCell("cpp"),
  {
    id: "cpp/header-declared-member-owner",
    language: "cpp",
    callForm: "typed-parameter",
    files: {
      "counter.hpp": "struct Counter {\n  int total();\n};\n",
      "decoy.hpp": "struct Tally {\n  int total();\n};\n",
      "use.cpp":
        '#include "counter.hpp"\n#include "decoy.hpp"\nint read(Counter& counter) { return counter.total(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "total" },
    expected: { file: "counter.hpp", line: 2, token: "total" },
    decoy: { file: "decoy.hpp", line: 2, token: "total" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "read" },
    extraEdges: [
      { label: "member_of", fromFile: "counter.hpp", fromName: "total", toFile: "counter.hpp", toName: "Counter" },
    ],
    knownGap: {
      reason: "A method that is only declared in a header has no link to its class",
      classification: "common-code-miss",
      repro: "Counter declares total(); the detailed graph has no member_of edge from total to Counter.",
    },
  },
  {
    id: "cpp/header-declared-override",
    language: "cpp",
    callForm: "typed-local-receiver",
    files: {
      "meter.hpp": "struct Meter {\n  virtual int total();\n};\n",
      "counter.hpp": '#include "meter.hpp"\nstruct Counter : Meter {\n  int total() override;\n};\n',
      "decoy.hpp": "struct Tally {\n  int total();\n};\n",
      "use.cpp":
        '#include "counter.hpp"\n#include "decoy.hpp"\nint read() { Counter counter; return counter.total(); }\n',
    },
    use: { file: "use.cpp", line: 3, token: "total" },
    expected: { file: "counter.hpp", line: 3, token: "total" },
    decoy: { file: "decoy.hpp", line: 2, token: "total" },
    decoyKind: "callable",
    edge: { label: "calls", fromFile: "use.cpp", fromName: "read" },
    extraEdges: [
      { label: "overrides", fromFile: "counter.hpp", fromName: "total", toFile: "meter.hpp", toName: "total" },
    ],
    knownGap: {
      reason: "A method that is only declared in a header has no override link",
      classification: "common-code-miss",
      repro: "Counter::total() override has no overrides edge to Meter::total().",
    },
  },
];
