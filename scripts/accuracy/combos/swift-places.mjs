const receivers = {
  explicit: "let row: Row = Row(7)\nreturn row.READ()",
  inferred: "let row = Row(7)\nreturn row.READ()",
  factory: "return makeRow().READ()",
  alias: "let row: Alias = Alias(7)\nreturn row.READ()",
  property: "return Box().row.READ()",
  array: "return [Row(7)][0].READ()",
  dictionary: 'return ["card": Row(7)]["card"]!.READ()',
  optional: "let row: Row? = Row(7)\nreturn row?.READ() ?? -1",
  tuple: "let (row, _) = (Row(7), Row(0))\nreturn row.READ()",
  cast: "let value: Any = Row(7)\nreturn (value as! Row).READ()",
};

const places = {
  direct: (code) => `func run() -> Int {\n${code}\n}`,
  initializer: (code) =>
    `struct Holder { let result: Int; init() { result = { () -> Int in\n${code}\n}() }}\nfunc run() -> Int { Holder().result }`,
  closure: (code) => `func run() -> Int { let result = { () -> Int in\n${code}\n}; return result() }`,
  nested: (code) => `func run() -> Int { func nested() -> Int {\n${code}\n}; return nested() }`,
  extension: (code) => `extension Box { func check() -> Int {\n${code}\n}}\nfunc run() -> Int { Box().check() }`,
  loop: (code) => `func run() -> Int { for _ in 0..<1 {\n${code}\n}; return -1 }`,
  guard: (code) => `func run() -> Int { guard let _: Int = Optional(1) else { return -1 }\n${code}\n}`,
  conditional: (code) => `func run() -> Int { if let _: Int = Optional(1) {\n${code}\n}; return -1 }`,
  match: (code) => `func run() -> Int { switch Optional(1) { case .some:\n${code}\ncase .none: return -1 } }`,
  builder: (code) =>
    `@resultBuilder struct Number { static func buildBlock(_ n: Int) -> Int { n } }\nfunc eval(@Number _ body: () -> Int) -> Int { body() }\nfunc run() -> Int { eval { { () -> Int in\n${code}\n}() } }`,
};

const types = `struct Row { let n: Int; init(_ n: Int) { self.n = n } }
struct Decoy { func read() -> Int { -1 } }
struct Box { let row: Row = Row(7) }
typealias Alias = Row
func makeRow() -> Row { Row(7) }
extension Row {
  func read() -> Int { n } // @def read
}
`;

export function* swiftPlaces() {
  for (const [kind, receiver] of Object.entries(receivers)) {
    for (const [where, wrap] of Object.entries(places)) {
      const code = wrap(receiver).replace(
        /^(.*\bREAD\(\).*)$/m,
        (_, row) => `${row.replace("READ", "read")} // @use read`,
      );
      yield {
        id: `program-${kind}-${where}`,
        files: { "Types.swift": types, "main.swift": `${code}\nprint(run())\n` },
        run: true,
        expected: "7",
      };
    }
  }
}
