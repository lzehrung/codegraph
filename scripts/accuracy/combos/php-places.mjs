const types = `<?php
interface Meter { public function measure(): int; }
class Row implements Meter { public function measure(): int { return 17; } } // @method
class Other implements Meter { public function measure(): int { return 0; } }
class Box { public Row $row; public function __construct() { $this->row = new Row; } }
class Sub extends Row {
    public function run(): int { return $this->measure(); }
}
function makeRow(): Row { return new Row; }
function consume(Meter $row): int { return $row->measure(); }
function identity($x) { return $x; }
`;

const receivers = {
  constructor: "return (new Row())->measure();",
  local: "$row = new Row;\nreturn $row->measure();",
  factory: "return makeRow()->measure();",
  property: "return (new Box())->row->measure();",
  element: "$rows = [new Row];\nreturn $rows[0]->measure();",
  dictionary: "$rows = ['current' => new Row];\nreturn $rows['current']->measure();",
  iteration: "foreach ([new Row] as $row) { return $row->measure(); }\nreturn 0;",
  destructure: "[$row] = [new Row];\nreturn $row->measure();",
  nullsafe: "$row = new Row;\nreturn $row?->measure() ?? 0;",
  ternary: "$value = true;\nreturn ($value ? new Row : new Other)->measure();",
  coalesce: "$value = null;\nreturn ($value ?? new Row)->measure();",
  match: "$id = 2;\nreturn (match ($id) { 2 => new Row, default => new Other })->measure();",
  arrow: "$f = fn (Row $row): int => $row->measure();\nreturn $f(new Row);",
  interface: "$f = fn (Meter $row): int => $row->measure();\nreturn $f(new Row);",
  closure: "$f = static function (Row $row): int { return $row->measure(); };\nreturn $f(new Row);",
  captured: "$row = new Row;\n$f = function () use ($row): int { return $row->measure(); };\nreturn $f();",
  instanceof: "$row = identity(new Row);\nreturn $row instanceof Row ? $row->measure() : 0;",
  nested: "$box = new Box;\nreturn $box->row->measure();",
  alias: "$row = new \\Row;\n$alias = $row;\nreturn $alias->measure();",
  chained: "return identity(new Row)->measure();",
};
const contexts = {
  plain: (body) => body,
  conditional: (body) => `if (true) { ${body} }\nreturn 0;`,
  loop: (body) => `for ($i = 0; $i < 1; ++$i) { ${body} }\nreturn 0;`,
  try: (body) => `try { ${body} } finally { }`,
  nested: (body) => `$call = static function (): int { ${body} };\nreturn $call();`,
  switch: (body) => `switch (1) { case 1: ${body} default: return 0; }`,
  instance: (body) => `return (new class { public function invoke(): int { ${body} } })->invoke();`,
  static: (body) => `return (new class { public static function invoke(): int { ${body} } })::invoke();`,
  once: (body) => `do { ${body} } while (false);`,
  arrow: (body) => `return (fn () => (static function () { ${body} })())();`,
};

export function* phpPlaces() {
  for (const [receiver, code] of Object.entries(receivers)) {
    for (const [context, wrap] of Object.entries(contexts)) {
      yield {
        id: `program-${receiver}-${context}`,
        files: {
          "Types.php": types,
          "main.php": `<?php\nrequire __DIR__ . '/Types.php';\nfunction run(): int { ${wrap(code)} }\necho run(), "\\n";\n`,
        },
        run: true,
        expected: "17",
      };
    }
  }
}
