// The interpreter checks that each example represents the AST form named here.
const LITERALS = {
  "Constant.str": ["'x,y'", "split", "','"],
  "Constant.bytes": ["b'x,y'", "split", "b','"],
  "Constant.int": ["7", "bit_length", ""],
  "Constant.float": ["1.5", "is_integer", ""],
  "Constant.complex": ["1j", "conjugate", ""],
  "Constant.bool": ["True", "bit_length", ""],
  "Constant.NoneType": ["None", "count", "1"],
  "Constant.ellipsis": ["...", "__repr__", ""],
  Tuple: ["(1, 2)", "count", "1"],
  List: ["[1, 2]", "count", "1"],
  Set: ["{1, 2}", "issubset", "{1, 2}"],
  Dict: ["{'x': 2}", "get", "'x'"],
  JoinedStr: ['f"x,{2}"', "split", "','"],
  Lambda: ["lambda: 2", "__call__", ""],
  ListComp: ["[x for x in (1, 2)]", "count", "1"],
  SetComp: ["{x for x in (1, 2)}", "issubset", "{1, 2}"],
  DictComp: ["{str(x): x for x in (1, 2)}", "get", "'1'"],
  GeneratorExp: ["(x for x in (1, 2))", "send", "None"],
};

const BORROWERS = {
  "class binding": [["class B(Other):", "    check = A.check"], "B().check()"],
  "attribute binding": [["Other.check = A.check"], "Other().check()"],
  "variable binding": [["run_check = A.check"], "run_check(Other())"],
  "argument binding": [["bound = MethodType(A.check, Other())"], "bound()"],
  "argument callback": [["invoke = lambda check: check(Other())"], "invoke(A.check)"],
  "explicit receiver": [[], "A.check(Other())"],
  "own receiver": [[], "A.check(A())"],
  "instance callback": [["a = A()", "bound = a.check"], "bound()"],
  "base receiver": [["class Low(A):", "    def again(self): return A.check(self)"], "Low().again()"],
  "super receiver": [["class Low(A):", "    def again(self): return super().check()"], "Low().again()"],
  "own class alias": [
    ["class Low(A):", "    def check(self): return super().check()", "    again = check"],
    "Low().again()",
  ],
};

export const WRITTEN_SYNTAX = {
  literals: Object.fromEntries(Object.entries(LITERALS).map(([kind, [source]]) => [kind, source])),
  methods: BORROWERS,
};

export function* writtenPrograms({ program, define, places, writers, uses }) {
  for (const [written, [source, method, args]] of Object.entries(LITERALS)) {
    const matcher = define("class Matcher", define(`def ${method}(self, *args)`, ['return "project"']));
    for (const [give, writer] of writers) {
      for (const [readAt, use] of uses) {
        const read = (of) => `${of}.rule.${method}(${args})`;
        const owner = [
          ...matcher,
          ...define("class Owner", [...writer.body("rule", "Matcher()"), ...(use.body?.(read) ?? [])]),
        ];
        const write = ["item = Owner()", `item.rule = ${source}`];
        // None can clear the field but does not introduce another method of its own.
        if (source === "None") write.push("item = Owner()");
        for (const [placed, place] of places) {
          const isSeparate = placed === "in another file";
          const main = [...(isSeparate ? ["from kit import Owner"] : owner), ...place(write, use.value(read))];
          yield program([`written ${written}`, give, readAt, placed], { main, kit: isSeparate && owner }, ["renamed"]);
        }
      }
    }
  }
  for (const [form, [lines, read]] of Object.entries(BORROWERS)) {
    for (const [give, writer] of writers) {
      const owner = [
        ...define("class Matcher", define("def match(self)", ['return "project"'])),
        ...define("class Replacement", define("def match(self)", ['return "replacement"'])),
        ...define("class A", [
          ...writer.body("rule", "Matcher()"),
          ...define("def check(self)", ["return self.rule.match()"]),
        ]),
        ...define("class Other", writer.body("rule", "Replacement()")),
      ];
      for (const [placed, place] of places) {
        const isSeparate = placed === "in another file";
        const main = [
          "from types import MethodType",
          ...(isSeparate ? ["from kit import A, Other"] : owner),
          ...place(lines, read),
        ];
        yield program([`receiver ${form}`, give, placed], { main, kit: isSeparate && owner }, ["renamed"]);
      }
    }
  }
}
