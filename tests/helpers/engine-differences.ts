/**
 * Where the engines answer differently on purpose: a program for each difference, why the answer of the Rust engine is
 * right, and what each engine says. `engine-differences.test.ts` holds both engines to it. A test elsewhere that states
 * the answer of the TypeScript engine names the difference.
 */
import type { Site } from "./warm-builds.js";

/** What an engine says: where each use leads, the kinds found there, the list and the rename of each declaration, and the calls. */
export type EngineAnswer = { gotos: string[]; kinds: string[]; references: string[]; safe: boolean[]; calls: string[] };

export type EngineDifferenceProgram = {
  why: string;
  files: Record<string, string>;
  uses: Site[];
  declarations: Site[];
  /** What the TypeScript engine says of a language that it still reads. */
  typescript?: EngineAnswer;
  rust: EngineAnswer;
};

const table = <Id extends string>(programs: Record<Id, EngineDifferenceProgram>) => programs;

export const ENGINE_DIFFERENCES = table({
  "a PHP member behind a written type": {
    why: "The property has one written type, so the call can only mean the method of that class.",
    files: {
      "Row.php":
        "<?php\nclass Repo { function save() {} }\nclass Row {\n  private Repo $repo;\n  function go() { $this->repo->save(); }\n}\n",
    },
    uses: [{ file: "Row.php", line: 5, token: "save" }],
    declarations: [{ file: "Row.php", line: 2, token: "save" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Row.php:2:23"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:23"],
      kinds: ["function"],
      references: ["complete Row.php:2:23 Row.php:5:32"],
      safe: [true],
      calls: ["Row.php:go -> Row.php:save @Row.php:5:32"],
    },
  },
  "a PHP variable": {
    why: "A function has one variable for each spelling, also for a parameter. A reader is shown the first place that gives it a value.",
    files: { "Row.php": "<?php\nfunction go($size) {\n  $row = 1;\n  $row = $size;\n  return $row;\n}\n" },
    uses: [
      { file: "Row.php", line: 4, token: "$size" },
      { file: "Row.php", line: 5, token: "$row" },
    ],
    declarations: [],
    typescript: {
      gotos: ["Row.php:2:13", "Row.php:4:3"],
      kinds: ["variable", "variable"],
      references: [],
      safe: [],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:13", "Row.php:3:3"],
      kinds: ["variable", "variable"],
      references: [],
      safe: [],
      calls: [],
    },
  },
  "another name that a PHP clause gives": {
    why: "The clause gives the class a name that only this file has. Without the class, the clause is as far as anybody gets.",
    files: { "Row.php": "<?php\nuse Lib\\Far as Near;\nnew Near;\n" },
    uses: [{ file: "Row.php", line: 3, token: "Near" }],
    declarations: [],
    typescript: { gotos: ["not_found"], kinds: ["not_found"], references: [], safe: [], calls: [] },
    rust: { gotos: ["Row.php:2:16"], kinds: ["type"], references: [], safe: [], calls: [] },
  },
  "a PHP value that a test proves": {
    why: "Inside of the test the value has the class, unless something changes it on the way. So the method is likely, and its list keeps the doubt.",
    files: {
      "Row.php":
        "<?php\nclass Row { function read() {} }\nfunction go($any) {\n  if ($any instanceof Row) { $any->read(); }\n}\n",
    },
    uses: [{ file: "Row.php", line: 4, token: "read" }],
    declarations: [{ file: "Row.php", line: 2, token: "read" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Row.php:2:22"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:22"],
      kinds: ["function"],
      references: ["partial Row.php:2:22 Row.php:4:36"],
      safe: [false],
      calls: [],
    },
  },
  "a PHP name that code works out": {
    why: "The receiver is a Row, so the unknown name can be any method of Row and none of another class.",
    files: {
      "Row.php":
        "<?php\nclass Row { function read() {} }\nclass Other { function send() {} }\nfunction go(Row $row, $name) { $row->$name(); }\n",
    },
    uses: [],
    declarations: [
      { file: "Row.php", line: 2, token: "read" },
      { file: "Row.php", line: 3, token: "send" },
    ],
    typescript: {
      gotos: [],
      kinds: [],
      references: ["complete Row.php:2:22", "complete Row.php:3:24"],
      safe: [true, true],
      calls: [],
    },
    rust: {
      gotos: [],
      kinds: [],
      references: ["partial Row.php:2:22", "complete Row.php:3:24"],
      safe: [false, true],
      calls: [],
    },
  },
  "a PHP class that several files declare": {
    why: "Without a manifest or a `require`, nobody knows which of the files a run loads.",
    files: {
      "a.php": "<?php\nclass Row {}\n",
      "b.php": "<?php\nclass Row {}\n",
      "use.php": "<?php\nfunction go() { return new Row; }\n",
    },
    uses: [{ file: "use.php", line: 2, token: "Row" }],
    declarations: [{ file: "a.php", line: 2, token: "Row" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete a.php:2:7 use.php:2:28"],
      safe: [true],
      calls: [],
    },
    rust: { gotos: ["not_found"], kinds: ["not_found"], references: ["partial a.php:2:7"], safe: [false], calls: [] },
  },
  "a PHP method that a class takes with a choice": {
    why: "The class has the method of the trait that it chooses, also under the name that it gives it, and no longer the one of its base.",
    files: {
      "Row.php":
        "<?php\ntrait One { function read() {} }\ntrait Two { function read() {} }\nclass Base { function read() {} }\nclass Row extends Base {\n  use One, Two { One::read insteadof Two; Two::read as scan; }\n  function go() {\n    $this->read();\n    $this->scan();\n  }\n}\n",
    },
    uses: [
      { file: "Row.php", line: 8, token: "read" },
      { file: "Row.php", line: 9, token: "scan" },
    ],
    declarations: [
      { file: "Row.php", line: 2, token: "read" },
      { file: "Row.php", line: 4, token: "read" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial Row.php:2:22", "partial Row.php:4:23"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:22", "Row.php:3:22"],
      kinds: ["function", "function"],
      references: ["complete Row.php:2:22 Row.php:6:23 Row.php:8:12", "complete Row.php:4:23"],
      safe: [true, true],
      calls: ["Row.php:go -> Row.php:read @Row.php:8:12", "Row.php:go -> Row.php:read @Row.php:9:12"],
    },
  },
  "the place of a PHP name behind its namespace": {
    why: "Only the last word is the name of the class. What stands before it names the namespace.",
    files: { "Row.php": "<?php\nnamespace Kit;\nclass Row {}\n", "use.php": "<?php\nnew \\Kit\\Row;\n" },
    uses: [{ file: "use.php", line: 2, token: "Row" }],
    declarations: [{ file: "Row.php", line: 3, token: "Row" }],
    typescript: {
      gotos: ["Row.php:3:7"],
      kinds: ["class"],
      references: ["complete Row.php:3:7 use.php:2:5"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:3:7"],
      kinds: ["class"],
      references: ["complete Row.php:3:7 use.php:2:10"],
      safe: [true],
      calls: [],
    },
  },
  "a PHP method that a base gives to an interface": {
    why: "The class below says that the method of its base is the one of the interface, so both have one name and every use of it is known.",
    files: {
      "Row.php":
        "<?php\ninterface Shape { function area(); }\nclass Base { function area() {} }\nclass Row extends Base implements Shape {}\nfunction go(Row $row) { $row->area(); }\n",
    },
    uses: [{ file: "Row.php", line: 5, token: "area" }],
    declarations: [
      { file: "Row.php", line: 2, token: "area" },
      { file: "Row.php", line: 3, token: "area" },
    ],
    typescript: {
      gotos: ["Row.php:3:23"],
      kinds: ["function"],
      references: ["partial Row.php:2:28", "partial Row.php:3:23 Row.php:5:31"],
      safe: [false, false],
      calls: ["Row.php:go -> Row.php:area @Row.php:5:31"],
    },
    rust: {
      gotos: ["Row.php:3:23"],
      kinds: ["function"],
      references: ["complete Row.php:2:28", "complete Row.php:3:23 Row.php:5:31"],
      safe: [true, true],
      calls: ["Row.php:go -> Row.php:area @Row.php:5:31"],
    },
  },
  "a PHP class beside the place of the autoloader": {
    why: "PSR-0 looks for `Old_\\Row` at `src/Old_/Row.php`, so nothing loads the class from a file beside that.",
    files: {
      "composer.json": '{ "autoload": { "psr-0": { "Old_": "src/" } } }\n',
      "src/Row.php": "<?php\nnamespace Old_;\nclass Row {}\n",
      "use.php": "<?php\nnew \\Old_\\Row;\n",
    },
    uses: [{ file: "use.php", line: 2, token: "Row" }],
    declarations: [],
    typescript: { gotos: ["src/Row.php:3:7"], kinds: ["class"], references: [], safe: [], calls: [] },
    rust: { gotos: ["not_found"], kinds: ["not_found"], references: [], safe: [], calls: [] },
  },
  "a PHP trait that uses what its class has": {
    why: "Another class can take the trait as well, and its code runs for that one too. So the use is likely, and its list keeps the doubt.",
    files: {
      "Row.php":
        "<?php\ntrait Named { function go() { return $this->title; } }\nclass Row {\n  use Named;\n  function __construct(private string $title) {}\n}\n",
    },
    uses: [{ file: "Row.php", line: 2, token: "title" }],
    declarations: [{ file: "Row.php", line: 5, token: "$title" }],
    typescript: {
      gotos: ["Row.php:5:39"],
      kinds: ["variable"],
      references: ["complete Row.php:2:45 Row.php:5:39"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:5:39"],
      kinds: ["variable"],
      references: ["partial Row.php:2:45 Row.php:5:39"],
      safe: [false],
      calls: [],
    },
  },
  "an argument that PHP passes by name": {
    why: "The label names the parameter of the function that runs, so it is a use of the parameter.",
    files: {
      "Row.php":
        "<?php\nclass Row { function __construct(public int $size) {} }\nfunction go() { return new Row(size: 1); }\n",
    },
    uses: [{ file: "Row.php", line: 3, token: "size" }],
    declarations: [{ file: "Row.php", line: 2, token: "$size" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Row.php:2:45"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:45"],
      kinds: ["variable"],
      references: ["complete Row.php:2:45 Row.php:3:32"],
      safe: [false],
      calls: [],
    },
  },
  "a PHP call at the top of a file": {
    why: "Every file that includes this one shares its variables and can change them. So the method is likely, and its list keeps the doubt.",
    files: { "Row.php": "<?php\nclass Row { function read() {} }\n$row = new Row;\n$row->read();\n" },
    uses: [{ file: "Row.php", line: 4, token: "read" }],
    declarations: [{ file: "Row.php", line: 2, token: "read" }],
    typescript: {
      gotos: ["Row.php:2:22"],
      kinds: ["function"],
      references: ["complete Row.php:2:22 Row.php:4:7"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["Row.php:2:22"],
      kinds: ["function"],
      references: ["partial Row.php:2:22 Row.php:4:7"],
      safe: [false],
      calls: [],
    },
  },
  "a PHP method with the name of a called function": {
    why: "A call without a receiver never runs a method, so it leaves no doubt about one.",
    files: { "Row.php": "<?php\nclass Row { function read() {} }\nfunction go() { read(); }\n" },
    uses: [],
    declarations: [{ file: "Row.php", line: 2, token: "read" }],
    typescript: { gotos: [], kinds: [], references: ["partial Row.php:2:22"], safe: [false], calls: [] },
    rust: { gotos: [], kinds: [], references: ["complete Row.php:2:22"], safe: [true], calls: [] },
  },
  "a PHP constant of another namespace": {
    why: "The full name of a constant says which one is meant. A bare name in `App` is `App\\SIZE` or the one without a namespace.",
    files: {
      "Kit.php": "<?php\nnamespace Kit;\nconst SIZE = 1;\n",
      "use.php": "<?php\nnamespace App;\nfunction go() { return SIZE; }\n",
    },
    uses: [{ file: "use.php", line: 3, token: "SIZE" }],
    declarations: [{ file: "Kit.php", line: 3, token: "SIZE" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Kit.php:3:7"],
      safe: [false],
      calls: [],
    },
    rust: { gotos: ["not_found"], kinds: ["not_found"], references: ["complete Kit.php:3:7"], safe: [true], calls: [] },
  },
  "a PHP class by `self`": {
    why: "`self` and `static` stand for the class around them, so they are uses of it. A new name leaves them as they are.",
    files: { "Row.php": "<?php\nclass Row {\n  static function read(): self { return new static; }\n}\n" },
    uses: [],
    declarations: [{ file: "Row.php", line: 2, token: "Row" }],
    typescript: { gotos: [], kinds: [], references: ["complete Row.php:2:7"], safe: [true], calls: [] },
    rust: {
      gotos: [],
      kinds: [],
      references: ["complete Row.php:2:7 Row.php:3:27 Row.php:3:45"],
      safe: [true],
      calls: [],
    },
  },
  "a PHP alias of a second namespace": {
    why: "Each block of a namespace has clauses of its own, which can say the same as those of another block.",
    files: {
      "Kit.php": "<?php\nnamespace Kit;\nfunction read() {}\n",
      "use.php":
        "<?php\nnamespace One {\n  use Kit as K;\n  function first() { K\\read(); }\n}\nnamespace Two {\n  use Kit as K;\n  function second() { K\\read(); }\n}\n",
    },
    uses: [
      { file: "use.php", line: 4, token: "read" },
      { file: "use.php", line: 8, token: "read" },
    ],
    declarations: [{ file: "Kit.php", line: 3, token: "read" }],
    typescript: {
      gotos: ["Kit.php:3:10", "not_found"],
      kinds: ["function", "not_found"],
      references: ["partial Kit.php:3:10 use.php:4:22"],
      safe: [false],
      calls: ["use.php:first -> Kit.php:read @use.php:4:22"],
    },
    rust: {
      gotos: ["Kit.php:3:10", "Kit.php:3:10"],
      kinds: ["function", "function"],
      references: ["complete Kit.php:3:10 use.php:4:24 use.php:8:25"],
      safe: [true],
      calls: ["use.php:first -> Kit.php:read @use.php:4:24", "use.php:second -> Kit.php:read @use.php:8:25"],
    },
  },
  "a PHP private member before one of a class below": {
    why: "PHP asks the class around the code first: its private method runs, also for an object of a class below that has another one.",
    files: {
      "Row.php":
        "<?php\nclass Base {\n  private function read() {}\n  function go(Sub $sub) { $sub->read(); }\n}\nclass Sub extends Base { public function read() {} }\n",
    },
    uses: [{ file: "Row.php", line: 4, token: "read" }],
    declarations: [
      { file: "Row.php", line: 3, token: "read" },
      { file: "Row.php", line: 6, token: "read" },
    ],
    typescript: {
      gotos: ["Row.php:6:42"],
      kinds: ["function"],
      references: ["complete Row.php:3:20", "complete Row.php:4:33 Row.php:6:42"],
      safe: [true, true],
      calls: ["Row.php:go -> Row.php:read @Row.php:4:33"],
    },
    rust: {
      gotos: ["Row.php:3:20"],
      kinds: ["function"],
      references: ["complete Row.php:3:20 Row.php:4:33", "complete Row.php:6:42"],
      safe: [true, true],
      calls: ["Row.php:go -> Row.php:read @Row.php:4:33"],
    },
  },
  "a PHP clause that says another full name": {
    why: "`use Lib\\Row` is about `Lib\\Row`, which the project does not have. So it says nothing about the class with the same last name.",
    files: {
      "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "src/" } } }\n',
      "src/Row.php": "<?php\nnamespace App;\nclass Row {}\n",
      "src/Kit/Go.php": "<?php\nnamespace App\\Kit;\nuse Lib\\Row;\nfunction go() { return new Row; }\n",
    },
    uses: [{ file: "src/Kit/Go.php", line: 4, token: "Row" }],
    declarations: [{ file: "src/Row.php", line: 3, token: "Row" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial src/Row.php:3:7"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete src/Row.php:3:7"],
      safe: [false],
      calls: [],
    },
  },
  "a PHP function that no manifest loads": {
    why: "PHP loads no function by its name. If the call runs at all, it runs the only function of the project with the full name.",
    files: {
      "composer.json": '{ "autoload": { "psr-4": { "App\\\\": "src/" } } }\n',
      "lib/kit.php": "<?php\nnamespace Lib;\nfunction read() {}\n",
      "src/Go.php": "<?php\nnamespace App;\nuse function Lib\\read;\nfunction go() { return read(); }\n",
    },
    uses: [{ file: "src/Go.php", line: 4, token: "read" }],
    declarations: [{ file: "lib/kit.php", line: 3, token: "read" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial lib/kit.php:3:10 src/Go.php:4:24"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["lib/kit.php:3:10"],
      kinds: ["function"],
      references: ["complete lib/kit.php:3:10 src/Go.php:3:18 src/Go.php:4:24"],
      safe: [true],
      calls: ["src/Go.php:go -> lib/kit.php:read @src/Go.php:4:24"],
    },
  },
  "a PHP class without a manifest above it": {
    why: "No `composer.json` says where this class comes from, so the only one of the project with the full name is meant.",
    files: {
      "kit/composer.json": '{ "autoload": { "psr-4": { "Kit\\\\": "src/" } } }\n',
      "kit/src/go.php": "<?php\nnamespace Kit;\nuse Lib\\Row;\nfunction go() { return new Row; }\n",
      "lib/Row.php": "<?php\nnamespace Lib;\nclass Row {}\n",
    },
    uses: [{ file: "kit/src/go.php", line: 4, token: "Row" }],
    declarations: [{ file: "lib/Row.php", line: 3, token: "Row" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial kit/src/go.php:4:28 lib/Row.php:3:7"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["lib/Row.php:3:7"],
      kinds: ["class"],
      references: ["complete kit/src/go.php:3:9 kit/src/go.php:4:28 lib/Row.php:3:7"],
      safe: [true],
      calls: [],
    },
  },
  "an override in PHP": {
    why: "An object of the class below can stand for one of its base, so both methods take a new name together.",
    files: {
      "Row.php":
        "<?php\nclass Base { public function read() {} }\nclass Row extends Base { public function read() {} }\nfunction go(Row $row) { $row->read(); }\n",
    },
    uses: [{ file: "Row.php", line: 4, token: "read" }],
    declarations: [
      { file: "Row.php", line: 2, token: "read" },
      { file: "Row.php", line: 3, token: "read" },
    ],
    typescript: {
      gotos: ["Row.php:3:42"],
      kinds: ["function"],
      references: ["complete Row.php:2:30", "complete Row.php:3:42 Row.php:4:31"],
      safe: [false, false],
      calls: ["Row.php:go -> Row.php:read @Row.php:4:31"],
    },
    rust: {
      gotos: ["Row.php:3:42"],
      kinds: ["function"],
      references: ["complete Row.php:2:30", "complete Row.php:3:42 Row.php:4:31"],
      safe: [true, true],
      calls: ["Row.php:go -> Row.php:read @Row.php:4:31"],
    },
  },
  "a Sass assignment to a star import": {
    why: "Dart Sass evaluates the assignment and both reads against the variable exported by the module.",
    files: {
      "_vars.scss": "$x: 1;\n@function get() { @return $x; }\n",
      "main.scss": "@use 'vars' as *;\n$x: 2;\n.a { width: $x; v: get(); }\n",
    },
    uses: [
      { file: "main.scss", line: 2, token: "$x" },
      { file: "main.scss", line: 3, token: "$x" },
    ],
    declarations: [
      { file: "_vars.scss", line: 1, token: "$x" },
      { file: "main.scss", line: 2, token: "$x" },
    ],
    typescript: {
      gotos: ["main.scss:2:1", "main.scss:2:1"],
      kinds: ["variable", "variable"],
      references: ["partial _vars.scss:1:1 _vars.scss:2:27", "partial main.scss:2:1 main.scss:3:13"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["_vars.scss:1:1", "_vars.scss:1:1"],
      kinds: ["variable", "variable"],
      references: [
        "complete _vars.scss:1:1 _vars.scss:2:27 main.scss:2:1 main.scss:3:13",
        "complete _vars.scss:1:1 _vars.scss:2:27 main.scss:2:1 main.scss:3:13",
      ],
      safe: [true, true],
      calls: [],
    },
  },
  "a Sass assignment to a variable in an enclosing rule": {
    why: "Dart Sass updates the enclosing slot instead of creating a second variable, including when the write spells the name with an underscore.",
    files: {
      "main.scss": ".a {\n  $foo-bar: 1;\n  .b {\n    $foo_bar: 2;\n    width: $foo-bar;\n  }\n  width: $foo-bar;\n}\n",
    },
    uses: [
      { file: "main.scss", line: 5, token: "$foo-bar" },
      { file: "main.scss", line: 7, token: "$foo-bar" },
    ],
    declarations: [
      { file: "main.scss", line: 2, token: "$foo-bar" },
      { file: "main.scss", line: 4, token: "$foo_bar" },
    ],
    typescript: {
      gotos: ["not_found", "main.scss:2:3"],
      kinds: ["not_found", "variable"],
      references: ["partial main.scss:2:3 main.scss:7:10", "partial main.scss:4:5"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:2:3", "main.scss:2:3"],
      kinds: ["variable", "variable"],
      references: [
        "complete main.scss:2:3 main.scss:4:5 main.scss:5:12 main.scss:7:10",
        "complete main.scss:2:3 main.scss:4:5 main.scss:5:12 main.scss:7:10",
      ],
      safe: [true, true],
      calls: [],
    },
  },
  "an import inside a Sass rule": {
    why: "Dart Sass binds the read inside the rule to the imported variable. The import does not introduce a global.",
    files: { "_vars.scss": "$x: 1;\n", "main.scss": ".a { @import 'vars'; width: $x; }\n" },
    uses: [{ file: "main.scss", line: 1, token: "$x" }],
    declarations: [{ file: "_vars.scss", line: 1, token: "$x" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial _vars.scss:1:1"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["_vars.scss:1:1"],
      kinds: ["variable"],
      references: ["complete _vars.scss:1:1 main.scss:1:29"],
      safe: [true],
      calls: [],
    },
  },
  "a Sass rule import and a name outside it": {
    why: "Dart Sass can read the imported variable in the rule, but reports an undefined variable in the other rule.",
    files: { "_vars.scss": "$x: 1;\n", "main.scss": ".a { @import 'vars'; width: $x; } .b { width: $x; }\n" },
    uses: [
      { file: "main.scss", line: 1, token: "$x" },
      { file: "main.scss", line: 1, token: "$x", occurrence: 2 },
    ],
    declarations: [{ file: "_vars.scss", line: 1, token: "$x" }],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial _vars.scss:1:1"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["_vars.scss:1:1", "not_found"],
      kinds: ["variable", "not_found"],
      references: ["partial _vars.scss:1:1 main.scss:1:29"],
      safe: [false],
      calls: [],
    },
  },
  "a Sass parameter with the module variable's name": {
    why: "Dart Sass binds the default to the imported slot and the body to the parameter; the two can be renamed independently.",
    files: {
      "_vars.scss": "$size: 17px;\n",
      "main.scss": "@use 'vars' as *;\n@mixin box($size: $size) { width: $size; }\n.a { @include box; }\n",
    },
    uses: [
      { file: "main.scss", line: 2, token: "$size", occurrence: 2 },
      { file: "main.scss", line: 2, token: "$size", occurrence: 3 },
    ],
    declarations: [
      { file: "_vars.scss", line: 1, token: "$size" },
      { file: "main.scss", line: 2, token: "$size" },
    ],
    typescript: {
      gotos: ["_vars.scss:1:1", "not_found"],
      kinds: ["variable", "not_found"],
      references: ["complete _vars.scss:1:1 main.scss:2:19", "not_found"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["_vars.scss:1:1", "main.scss:2:12"],
      kinds: ["variable", "variable"],
      references: ["complete _vars.scss:1:1 main.scss:2:19", "complete main.scss:2:12 main.scss:2:35"],
      safe: [true, true],
      calls: [],
    },
  },
  "a Sass namespace alias beside a variable of the same name as its member": {
    why: "Dart Sass resolves the qualifier to the written alias and the member after the dot to the imported module.",
    files: {
      "_tokens.scss": "$brand: red;\n",
      "main.scss": "@use './tokens' as b;\n$brand: blue;\n.ns { color: b.$brand; }\n",
    },
    uses: [
      { file: "main.scss", line: 3, token: "b." },
      { file: "main.scss", line: 3, token: "$brand" },
    ],
    declarations: [
      { file: "_tokens.scss", line: 1, token: "$brand" },
      { file: "main.scss", line: 2, token: "$brand" },
      { file: "main.scss", line: 1, token: "b;" },
    ],
    typescript: {
      gotos: ["not_found", "_tokens.scss:1:1"],
      kinds: ["not_found", "variable"],
      references: ["complete _tokens.scss:1:1 main.scss:3:16", "complete main.scss:2:1", "not_found"],
      safe: [true, true, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:1:20", "_tokens.scss:1:1"],
      kinds: ["type", "variable"],
      references: [
        "complete _tokens.scss:1:1 main.scss:3:16",
        "complete main.scss:2:1",
        "complete main.scss:1:20 main.scss:3:14",
      ],
      safe: [true, true, true],
      calls: [],
    },
  },
  "a Sass local after an escaped closing brace": {
    why: "Dart Sass reads the escape as literal CSS and keeps the next variable local to the rule.",
    files: { "main.scss": "$local: 0;\n.a { --close: \\}; $local: 1; width: $local; }\n" },
    uses: [{ file: "main.scss", line: 2, token: "$local", occurrence: 2 }],
    declarations: [
      { file: "main.scss", line: 1, token: "$local" },
      { file: "main.scss", line: 2, token: "$local" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete main.scss:1:1", "not_found"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:2:19"],
      kinds: ["variable"],
      references: ["complete main.scss:1:1", "complete main.scss:2:19 main.scss:2:37"],
      safe: [true, true],
      calls: [],
    },
  },
  "a Sass module variable shadowed by an equivalent local spelling": {
    why: "Dart Sass folds hyphens and underscores; the rule's local shadows the module only inside that rule.",
    files: {
      "_vars.scss": "$foo-bar: 1;\n",
      "main.scss": "@use 'vars' as *;\n.a { $foo_bar: 2; width: $foo-bar; }\n.b { width: $foo-bar; }\n",
    },
    uses: [
      { file: "main.scss", line: 2, token: "$foo-bar" },
      { file: "main.scss", line: 3, token: "$foo-bar" },
    ],
    declarations: [
      { file: "_vars.scss", line: 1, token: "$foo-bar" },
      { file: "main.scss", line: 2, token: "$foo_bar" },
    ],
    typescript: {
      gotos: ["not_found", "_vars.scss:1:1"],
      kinds: ["not_found", "variable"],
      references: ["complete _vars.scss:1:1 main.scss:3:13", "partial main.scss:2:6"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:2:6", "_vars.scss:1:1"],
      kinds: ["variable", "variable"],
      references: ["complete _vars.scss:1:1 main.scss:3:13", "complete main.scss:2:26 main.scss:2:6"],
      safe: [true, true],
      calls: [],
    },
  },
  "a Sass file variable shadowed by an equivalent local spelling": {
    why: "Dart Sass keeps a variable introduced in a rule distinct from the file variable of the equivalent spelling.",
    files: { "main.scss": "$foo-bar: 1;\n.a {\n  $foo_bar: 2;\n  width: $foo-bar;\n}\n.b { width: $foo-bar; }\n" },
    uses: [
      { file: "main.scss", line: 4, token: "$foo-bar" },
      { file: "main.scss", line: 6, token: "$foo-bar" },
    ],
    declarations: [
      { file: "main.scss", line: 1, token: "$foo-bar" },
      { file: "main.scss", line: 3, token: "$foo_bar" },
    ],
    typescript: {
      gotos: ["not_found", "main.scss:1:1"],
      kinds: ["not_found", "variable"],
      references: ["complete main.scss:1:1 main.scss:6:13", "partial main.scss:3:3"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:3:3", "main.scss:1:1"],
      kinds: ["variable", "variable"],
      references: ["complete main.scss:1:1 main.scss:6:13", "complete main.scss:3:3 main.scss:4:10"],
      safe: [true, true],
      calls: [],
    },
  },
  "a Sass parser error at a mixin name": {
    why: "Dart Sass rejects a quoted name in @include. A valid use after it remains listed but cannot prove a complete list.",
    files: {
      "_definition.scss": "@mixin name { color: red; }\n",
      "main.scss": "@import './definition';\n.box { @include \"name\"; }\n.clean { @include name; }\n",
    },
    uses: [
      { file: "main.scss", line: 2, token: "name" },
      { file: "main.scss", line: 3, token: "name" },
    ],
    declarations: [{ file: "_definition.scss", line: 1, token: "name" }],
    typescript: {
      gotos: ["not_found", "_definition.scss:1:8"],
      kinds: ["not_found", "function"],
      references: ["complete _definition.scss:1:8 main.scss:3:19"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["not_found", "_definition.scss:1:8"],
      kinds: ["not_found", "function"],
      references: ["partial _definition.scss:1:8 main.scss:3:19"],
      safe: [false],
      calls: [],
    },
  },
  "Sass interpolation in a comment inside a call": {
    why: "Dart Sass discards the call's comment rather than evaluating the interpolation, and resolves the keyword to its parameter.",
    files: { "main.scss": "$x: 1;\n@function f($target) { @return $target; }\n.a { w: f(/* #{$x} */ $target: 2); }\n" },
    uses: [
      { file: "main.scss", line: 3, token: "$x" },
      { file: "main.scss", line: 3, token: "$target" },
    ],
    declarations: [
      { file: "main.scss", line: 1, token: "$x" },
      { file: "main.scss", line: 2, token: "$target" },
    ],
    typescript: {
      gotos: ["main.scss:1:1", "not_found"],
      kinds: ["variable", "not_found"],
      references: ["complete main.scss:1:1 main.scss:3:16", "not_found"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["not_found", "main.scss:2:13"],
      kinds: ["not_found", "variable"],
      references: ["complete main.scss:1:1", "complete main.scss:2:13 main.scss:2:32 main.scss:3:23"],
      safe: [true, true],
      calls: [],
    },
  },
  "a default import of a CSS Module class": {
    why: "PostCSS Modules exports the local class to its actual default importer, not a same-spelled class in another module. Markup outside the index still prevents a complete list.",
    files: {
      "a.module.scss": ".card { color: red; }\n",
      "other.module.scss": ".card { color: blue; }\n",
      "use.ts": "import styles from './a.module.scss';\nexport const c = styles.card;\n",
    },
    uses: [{ file: "use.ts", line: 2, token: "card" }],
    declarations: [
      { file: "a.module.scss", line: 1, token: "card" },
      { file: "other.module.scss", line: 1, token: "card" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial a.module.scss:1:2", "partial other.module.scss:1:2"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["a.module.scss:1:2"],
      kinds: ["variable"],
      references: ["partial a.module.scss:1:2 use.ts:2:25", "partial other.module.scss:1:2"],
      safe: [false, false],
      calls: [],
    },
  },
  "a Sass extension of a CSS class beside a same-named placeholder": {
    why: "Dart Sass extends the class and the placeholder independently. Finding a written extension cannot prove the list of class uses complete.",
    files: { "main.scss": ".card { color: red; }\n%card { width: 1px; }\naside { @extend .card; @extend %card; }\n" },
    uses: [
      { file: "main.scss", line: 3, token: "card" },
      { file: "main.scss", line: 3, token: "card", occurrence: 2 },
    ],
    declarations: [
      { file: "main.scss", line: 1, token: "card" },
      { file: "main.scss", line: 2, token: "card" },
    ],
    typescript: {
      gotos: ["main.scss:3:18", "main.scss:2:2"],
      kinds: ["variable", "variable"],
      references: ["partial main.scss:1:2", "complete main.scss:2:2 main.scss:3:33"],
      safe: [false, true],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:1:2", "main.scss:2:2"],
      kinds: ["variable", "variable"],
      references: ["partial main.scss:1:2 main.scss:3:18", "complete main.scss:2:2 main.scss:3:33"],
      safe: [false, true],
      calls: [],
    },
  },
  "a Sass keyword argument with a same-named local value": {
    why: "Dart Sass binds a keyword label to the called function's parameter and its value to the caller's local. Either rename leaves the other binding intact.",
    files: {
      "main.scss":
        "@function g($dest: 0) { @return $dest; }\n@function f($rows) {\n  $dest: $rows;\n  $positional: g($dest);\n  @return g($dest: $dest);\n}\n.a { width: f(3); }\n",
    },
    uses: [
      { file: "main.scss", line: 5, token: "$dest" },
      { file: "main.scss", line: 5, token: "$dest", occurrence: 2 },
    ],
    declarations: [
      { file: "main.scss", line: 1, token: "$dest" },
      { file: "main.scss", line: 3, token: "$dest" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["not_found", "partial main.scss:3:3 main.scss:4:18"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:1:13", "main.scss:3:3"],
      kinds: ["variable", "variable"],
      references: [
        "complete main.scss:1:13 main.scss:1:33 main.scss:5:13",
        "complete main.scss:3:3 main.scss:4:18 main.scss:5:20",
      ],
      safe: [true, true],
      calls: ["main.scss:f -> main.scss:g @main.scss:4:16", "main.scss:f -> main.scss:g @main.scss:5:11"],
    },
  },
  "a Sass dynamic lookup of a different callable kind": {
    why: "Dart Sass looks up the mixin and applies it, without changing the meaning of the separately named function.",
    files: {
      "_lib.scss": "@function pad() { @return 1px; }\n@mixin box { padding: 1px; }\n",
      "main.scss":
        "@use 'sass:meta';\n@use 'lib';\n$box: meta.get_mixin('box', 'lib');\n.a { @include meta.apply($box); w: lib.pad(); }\n",
    },
    uses: [{ file: "main.scss", line: 4, token: "pad" }],
    declarations: [
      { file: "_lib.scss", line: 1, token: "pad" },
      { file: "_lib.scss", line: 2, token: "box" },
    ],
    typescript: {
      gotos: ["_lib.scss:1:11"],
      kinds: ["function"],
      references: ["partial _lib.scss:1:11 main.scss:4:40", "partial _lib.scss:2:8"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["_lib.scss:1:11"],
      kinds: ["function"],
      references: ["complete _lib.scss:1:11 main.scss:4:40", "partial _lib.scss:2:8"],
      safe: [true, false],
      calls: [],
    },
  },
  // For direct Sass captures Rust reports the nearer declaration; for a forwarded prefix both
  // readers report the captured call. The conflict and all edited calls are the same in either case.
  "a Sass call before a local replacement": {
    why: "Dart Sass resolves the first call to the imported function and the later call to the local one. The two lists do not overlap.",
    files: {
      "_lib.scss": "@function twice($x) { @return $x * 3; }\n",
      "main.scss":
        '@import "lib";\n.a { width: twice(2); }\n@function twice($x) { @return $x * 2; }\n.b { width: twice(2); }\n',
    },
    uses: [
      { file: "main.scss", line: 2, token: "twice" },
      { file: "main.scss", line: 4, token: "twice" },
    ],
    declarations: [
      { file: "_lib.scss", line: 1, token: "twice" },
      { file: "main.scss", line: 3, token: "twice" },
    ],
    typescript: {
      gotos: ["_lib.scss:1:11", "main.scss:3:11"],
      kinds: ["function", "function"],
      references: ["partial _lib.scss:1:11 main.scss:2:13", "partial main.scss:3:11 main.scss:4:13"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["_lib.scss:1:11", "main.scss:3:11"],
      kinds: ["function", "function"],
      references: ["complete _lib.scss:1:11 main.scss:2:13", "complete main.scss:3:11 main.scss:4:13"],
      safe: [true, true],
      calls: [],
    },
  },
  "a missing Sass namespace beside an import-only file": {
    why: "Only the legacy load can reach this file. The unresolved namespace keeps the Rust list open without adding the qualified read.",
    files: {
      "_only.import.scss": "$only: 1;\n",
      "legacy.scss": '@import "only";\n.a { w: $only; }\n',
      "main.scss": '@use "only";\n.a { w: only.$only; }\n',
    },
    uses: [{ file: "main.scss", line: 2, token: "$only" }],
    declarations: [{ file: "_only.import.scss", line: 1, token: "$only" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete _only.import.scss:1:1 legacy.scss:2:9"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial _only.import.scss:1:1 legacy.scss:2:9"],
      safe: [false],
      calls: [],
    },
  },
  "a scoped Sass function in a file with an invalid top-level property": {
    why: "Dart Sass rejects the top-level property. Rust refuses the rename in broken syntax without claiming a conflict with the scoped function.",
    files: {
      "main.scss": '@use "sass:meta" as *;\n.a {\n  @function pad() { @return 1px; }\n}\nx: get-function("other");\n',
    },
    uses: [{ file: "main.scss", line: 5, token: "get-function" }],
    declarations: [{ file: "main.scss", line: 3, token: "pad", occurrence: 1 }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete main.scss:3:13"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial main.scss:3:13"],
      safe: [false],
      calls: [],
    },
  },
  "the percent sign of a Sass extension": {
    why: "The Rust range is the editable word after the percent sign. A placeholder with an interpolated suffix could also match, so the list stays partial.",
    files: {
      "main.scss":
        "%btn { a: b; }\n%btn#{$suffix} { c: d; }\n#{$prefix}%btn { e: f; }\n.x { @extend %btn; }\n.y { @extend %btn-large; }\n",
    },
    uses: [
      { file: "main.scss", line: 4, token: "%btn" },
      { file: "main.scss", line: 4, token: "btn" },
      { file: "main.scss", line: 2, token: "%btn" },
      { file: "main.scss", line: 2, token: "btn" },
    ],
    declarations: [{ file: "main.scss", line: 1, token: "btn" }],
    typescript: {
      gotos: ["main.scss:1:2", "main.scss:1:2", "not_found", "not_found"],
      kinds: ["variable", "variable", "not_found", "not_found"],
      references: ["partial main.scss:1:2 main.scss:4:15"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["not_found", "main.scss:1:2", "not_found", "not_found"],
      kinds: ["not_found", "variable", "not_found", "not_found"],
      references: ["partial main.scss:1:2 main.scss:4:15"],
      safe: [false],
      calls: [],
    },
  },
  "a spaced Sass selector condition": {
    why: "Dart Sass rejects a space before the opening parenthesis. Rust keeps the pseudo-class out of the edit and marks the list partial.",
    files: {
      "main.scss":
        "@function has($n) { @return $n; }\n@supports selector (:has(#{has(5)})) { .a { width: has(6); } }\n",
    },
    uses: [{ file: "main.scss", line: 2, token: "has", occurrence: 2 }],
    declarations: [{ file: "main.scss", line: 1, token: "has" }],
    typescript: {
      gotos: ["main.scss:1:11"],
      kinds: ["function"],
      references: ["complete main.scss:1:11 main.scss:2:28 main.scss:2:52"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["main.scss:1:11"],
      kinds: ["function"],
      references: ["partial main.scss:1:11 main.scss:2:28 main.scss:2:52"],
      safe: [false],
      calls: [],
    },
  },
  "a Swift capture declaration": {
    why: "The compiler gives a shorthand capture its own declaration at the bracketed name. The source binding cannot safely be changed alone.",
    files: { "Main.swift": "func run(_ image: Int) {\n  _ = { [image] in image }\n}\n" },
    uses: [{ file: "Main.swift", line: 2, token: "image" }],
    declarations: [{ file: "Main.swift", line: 1, token: "image" }],
    typescript: {
      gotos: ["Main.swift:1:12"],
      kinds: ["variable"],
      references: ["partial Main.swift:1:12 Main.swift:2:10"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:2:10"],
      kinds: ["variable"],
      references: ["partial Main.swift:1:12"],
      safe: [false],
      calls: [],
    },
  },
  "a Swift call with a shared argument label": {
    why: "The compiler assigns a written label to the parameter. The same spelling also names the value in the body.",
    files: {
      "Main.swift": "func read(size: Int) -> Int { size }\nfunc run() -> Int { read(size: 3) }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "size",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "size",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:11 Main.swift:1:31"],
      safe: [false],
      calls: ["Main.swift:run -> Main.swift:read @Main.swift:2:21"],
    },
    rust: {
      gotos: ["Main.swift:1:11"],
      kinds: ["variable"],
      references: ["complete Main.swift:1:11 Main.swift:1:31 Main.swift:2:26"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:read @Main.swift:2:21"],
    },
  },
  "a Swift memberwise initializer": {
    why: "A stored property supplies the synthesized label; changing it changes the call too.",
    files: {
      "Main.swift": "struct Point { var x: Int }\nfunc run() { _ = Point(x: 1) }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "x",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "x",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:20"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:1:20"],
      kinds: ["variable"],
      references: ["complete Main.swift:1:20 Main.swift:2:24"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:Point @Main.swift:2:18"],
    },
  },
  "a Swift construction": {
    why: "The compiler records a call at a construction, even when there is no written initializer declaration.",
    files: {
      "Main.swift": "class Box {}\nfunc run() { _ = Box() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "Box",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "Box",
      },
    ],
    typescript: {
      gotos: ["Main.swift:1:7"],
      kinds: ["class"],
      references: ["complete Main.swift:1:7 Main.swift:2:18"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:1:7"],
      kinds: ["class"],
      references: ["complete Main.swift:1:7 Main.swift:2:18"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:Box @Main.swift:2:18"],
    },
  },
  "a rejected Swift call": {
    why: "The compiler rejects the missing argument. A unique name alone does not prove a matching call.",
    files: {
      "Main.swift": "func take(_ n: Int) {}\nfunc run() { take() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "take",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "take",
      },
    ],
    typescript: {
      gotos: ["Main.swift:1:6"],
      kinds: ["function"],
      references: ["complete Main.swift:1:6 Main.swift:2:14"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:take @Main.swift:2:14"],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:6"],
      safe: [false],
      calls: [],
    },
  },
  "a Swift protocol witness": {
    why: "A requirement and its implementation have separate callers but a single rename.",
    files: {
      "Main.swift":
        "protocol Readable { func read() }\nstruct Item: Readable { func read() {} }\nfunc run(_ x: Item) { x.read() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 3,
        token: "read",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 2,
        token: "read",
      },
    ],
    typescript: {
      gotos: ["Main.swift:2:30"],
      kinds: ["function"],
      references: ["complete Main.swift:2:30 Main.swift:3:25"],
      safe: [false],
      calls: ["Main.swift:run -> Main.swift:read @Main.swift:3:25"],
    },
    rust: {
      gotos: ["Main.swift:2:30"],
      kinds: ["function"],
      references: ["complete Main.swift:2:30 Main.swift:3:25"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:read @Main.swift:3:25"],
    },
  },
  "a Swift receiver with a known result": {
    why: "The written result type determines the receiver, not the local spelling.",
    files: {
      "Main.swift": "struct Book { func read() {} }\nfunc make() -> Book { Book() }\nfunc run() { make().read() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 3,
        token: "read",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "read",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:20"],
      safe: [false],
      calls: ["Main.swift:run -> Main.swift:make @Main.swift:3:14"],
    },
    rust: {
      gotos: ["Main.swift:1:20"],
      kinds: ["function"],
      references: ["complete Main.swift:1:20 Main.swift:3:21"],
      safe: [true],
      calls: [
        "Main.swift:make -> Main.swift:Book @Main.swift:2:23",
        "Main.swift:run -> Main.swift:make @Main.swift:3:14",
        "Main.swift:run -> Main.swift:read @Main.swift:3:21",
      ],
    },
  },
  "a Swift generic bound": {
    why: "The compiler selects a requirement on the written bound, not a same-named concrete type.",
    files: {
      "Main.swift": "protocol Work { func go() }\nfunc run<T: Work>(_ x: T) { x.go() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "go",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "go",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:22"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:1:22"],
      kinds: ["function"],
      references: ["complete Main.swift:1:22 Main.swift:2:31"],
      safe: [true],
      calls: ["Main.swift:run -> Main.swift:go @Main.swift:2:31"],
    },
  },
  "a Swift extension head": {
    why: "The head of a nested extension is a reference to the type, not another declaration.",
    files: {
      "Main.swift": "struct Outer { struct Inner {} }\nextension Outer.Inner { func run() {} }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "Inner",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "Inner",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:1:23"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:1:23"],
      kinds: ["class"],
      references: ["complete Main.swift:1:23 Main.swift:2:17"],
      safe: [true],
      calls: [],
    },
  },
  "the module of a Swift file": {
    why: "Loose sources in one module share their top-level declarations across directories. Duplicate declarations are ambiguous.",
    files: {
      "Lib.swift": "func read() {}\n",
      "Main.swift": "func run() { read() }\n",
      "other/Lib.swift": "func read() {}\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 1,
        token: "read",
      },
    ],
    declarations: [
      {
        file: "Lib.swift",
        line: 1,
        token: "read",
      },
    ],
    typescript: {
      gotos: ["Lib.swift:1:6"],
      kinds: ["function"],
      references: ["partial Lib.swift:1:6 Main.swift:1:14"],
      safe: [false],
      calls: ["Main.swift:run -> Lib.swift:read @Main.swift:1:14"],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Lib.swift:1:6"],
      safe: [false],
      calls: [],
    },
  },
  "a Swift local with a quoted name": {
    why: "The compiler accepts both spellings; a quoted keyword still needs a safe replacement.",
    files: {
      "Main.swift": "func run(_ `init`: Int) {\n  print(`init`)\n}\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 2,
        token: "init",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 1,
        token: "init",
      },
    ],
    typescript: {
      gotos: ["Main.swift:1:12"],
      kinds: ["variable"],
      references: ["complete Main.swift:1:12 Main.swift:2:9"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:1:12"],
      kinds: ["variable"],
      references: ["complete Main.swift:1:12 Main.swift:2:9"],
      safe: [false],
      calls: [],
    },
  },
  "a Swift conditional extension": {
    why: "The call cannot be proved when a bound on an extension is not known to hold.",
    files: {
      "Main.swift":
        "struct Box<T> {}\nextension Box where T == Int { func read() {} }\nfunc run<T>(_ x: Box<T>) { x.read() }\n",
    },
    uses: [
      {
        file: "Main.swift",
        line: 3,
        token: "read",
      },
    ],
    declarations: [
      {
        file: "Main.swift",
        line: 2,
        token: "read",
      },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Main.swift:2:37"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Main.swift:2:37"],
      kinds: ["function"],
      references: ["partial Main.swift:2:37"],
      safe: [false],
      calls: [],
    },
  },
  "a call with too many arguments": {
    why: "The compiler reports the number of arguments and still finds the function, so the call is one of it.",
    files: {
      "box.ts":
        "export class Box {\n  target(value = 1) { return value; }\n  over() { return this.target(1, 2); }\n}\n",
    },
    uses: [
      {
        file: "box.ts",
        line: 3,
        token: "target",
      },
    ],
    declarations: [
      {
        file: "box.ts",
        line: 2,
        token: "target",
      },
    ],
    rust: {
      gotos: ["box.ts:2:3"],
      kinds: ["function"],
      references: ["complete box.ts:2:3 box.ts:3:24"],
      safe: [true],
      calls: ["box.ts:over -> box.ts:target @box.ts:3:24"],
    },
  },
  "an outside Go package": {
    why: "The import path starts with no module of the project, so its names are none of the project.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "api/api.go": "package api\n\nfunc Load() {}\n",
      "main.go": 'package main\n\nimport "example.com/other/api"\n\nfunc main() { api.Load() }\n',
    },
    uses: [
      {
        file: "main.go",
        line: 5,
        token: "Load",
      },
    ],
    declarations: [
      {
        file: "api/api.go",
        line: 3,
        token: "Load",
      },
    ],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete api/api.go:3:6"],
      safe: [true],
      calls: [],
    },
  },
  "a Go package name": {
    why: "The name stands for a whole package and opens the import that binds it.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "api/api.go": "package api\n\nfunc Load() {}\n",
      "main.go": 'package main\n\nimport (\n\t"fmt"\n\t"m/api"\n)\n\nfunc main() { fmt.Println(api.Load) }\n',
    },
    uses: [
      {
        file: "main.go",
        line: 8,
        token: "fmt",
      },
      {
        file: "main.go",
        line: 8,
        token: "api",
      },
    ],
    declarations: [
      {
        file: "api/api.go",
        line: 3,
        token: "Load",
      },
    ],
    rust: {
      gotos: ["main.go:4:2", "main.go:5:2"],
      kinds: ["module", "module"],
      references: ["complete api/api.go:3:6 main.go:8:31"],
      safe: [true],
      calls: [],
    },
  },
  "a type parameter": {
    why: "A member of a value of a type parameter is the one of its constraint.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "t.go":
        "package m\n\ntype I interface{ Hello() int }\n\ntype T struct{}\n\nfunc (T) Hello() int { return 1 }\n\nfunc Bounded[T I](x T) int { return x.Hello() }\n",
    },
    uses: [
      {
        file: "t.go",
        line: 9,
        token: "Hello",
      },
    ],
    declarations: [
      {
        file: "t.go",
        line: 3,
        token: "Hello",
      },
      {
        file: "t.go",
        line: 7,
        token: "Hello",
      },
    ],
    rust: {
      gotos: ["t.go:3:19"],
      kinds: ["function"],
      references: ["complete t.go:3:19 t.go:9:39", "complete t.go:7:10"],
      safe: [false, false],
      calls: ["t.go:Bounded -> t.go:Hello @t.go:9:39"],
    },
  },
  "a type switch": {
    why: "In a case with one type the variable has that type.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "a.go":
        "package m\n\ntype file struct{}\n\nfunc (f *file) stop() {}\n\nfunc end(v any) {\n\tswitch f := v.(type) {\n\tcase *file:\n\t\tf.stop()\n\t}\n}\n",
    },
    uses: [
      {
        file: "a.go",
        line: 10,
        token: "stop",
      },
    ],
    declarations: [
      {
        file: "a.go",
        line: 5,
        token: "stop",
      },
    ],
    rust: {
      gotos: ["a.go:5:16"],
      kinds: ["function"],
      references: ["complete a.go:10:5 a.go:5:16"],
      safe: [true],
      calls: ["a.go:end -> a.go:stop @a.go:10:5"],
    },
  },
  "an implemented interface": {
    why: "Every use of a member is in its list, and a new name reaches the members of all types that the declarations tie together.",
    files: {
      "a.ts":
        "export interface Runner { run(): void }\nexport class Job implements Runner { run() {} }\nexport function use(job: Job) { job.run(); }\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "run",
      },
      {
        file: "a.ts",
        line: 2,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:2:38"],
      kinds: ["function"],
      references: ["complete a.ts:1:27", "complete a.ts:2:38 a.ts:3:37"],
      safe: [true, true],
      calls: ["a.ts:use -> a.ts:run @a.ts:3:37"],
    },
  },
  "a file with a syntax error": {
    why: "The engine reads every name of the broken text, and the wanted one is not there.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "core.go": "package m\n\ntype Base struct{}\n\nfunc (Base) Save() {}\n",
      "outer.go": "package m\n\ntype Outer struct{ Base }\n\nfunc use(o Outer) { o.Save() }\n",
      "broken.go": "package m\n\nfunc (\n",
    },
    uses: [
      {
        file: "outer.go",
        line: 5,
        token: "Save",
      },
    ],
    declarations: [
      {
        file: "core.go",
        line: 5,
        token: "Save",
      },
    ],
    rust: {
      gotos: ["core.go:5:13"],
      kinds: ["function"],
      references: ["complete core.go:5:13 outer.go:5:23"],
      safe: [false],
      calls: ["outer.go:use -> core.go:Save @outer.go:5:23"],
    },
  },
  "a member read by key": {
    why: 'The compiler lists object["name"] like object.name.',
    files: {
      "a.ts":
        'export class Host { constructor(readonly repo: string) {} }\nexport function read(host: Host) { return host["repo"] + host.repo; }\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 2,
        token: "repo",
        occurrence: 2,
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "repo",
      },
    ],
    rust: {
      gotos: ["a.ts:1:42"],
      kinds: ["variable"],
      references: ["complete a.ts:1:42 a.ts:2:49 a.ts:2:63"],
      safe: [true],
      calls: [],
    },
  },
  "a dereferenced method expression": {
    why: "The package has one type of the name, so the parentheses hold no value.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "a.go": "package m\n\ntype Widget struct{}\n\nfunc (*Widget) Run() {}\n\nvar run = (*Widget).Run\n",
    },
    uses: [
      {
        file: "a.go",
        line: 7,
        token: "Run",
      },
    ],
    declarations: [
      {
        file: "a.go",
        line: 5,
        token: "Run",
      },
    ],
    rust: {
      gotos: ["a.go:5:16"],
      kinds: ["function"],
      references: ["complete a.go:5:16 a.go:7:21"],
      safe: [false],
      calls: [],
    },
  },
  "builds that can overlap": {
    why: "The default build has the first declaration. The use can select either, but when both are present Go rejects the duplicate name.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "one.go": "//go:build !fast\n\npackage m\n\nfunc Speed() int { return 1 }\n",
      "two.go": "//go:build other\n\npackage m\n\nfunc Speed() int { return 2 }\n",
      "use.go": "package m\n\nvar speed = Speed()\n",
    },
    uses: [
      {
        file: "use.go",
        line: 3,
        token: "Speed",
      },
    ],
    declarations: [
      {
        file: "one.go",
        line: 5,
        token: "Speed",
      },
      {
        file: "two.go",
        line: 5,
        token: "Speed",
      },
    ],
    rust: {
      gotos: ["one.go:5:6"],
      kinds: ["function"],
      references: ["partial one.go:5:6 use.go:3:13", "partial two.go:5:6 use.go:3:13"],
      safe: [false, false],
      calls: [],
    },
  },
  "a name on two lines": {
    why: "The engine puts a member back together that the parser library cuts behind its name.",
    files: {
      "a.ts": "export class Child {\n  static make\n  <T>(): void {}\n}\nChild.make();\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 5,
        token: "make",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 2,
        token: "make",
      },
    ],
    rust: {
      gotos: ["a.ts:2:10"],
      kinds: ["function"],
      references: ["complete a.ts:2:10 a.ts:5:7"],
      safe: [true],
      calls: [],
    },
  },
  "a local name like a package": {
    why: "The scopes prove which uses belong to the package of the platform.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "a.go": 'package m\n\nimport "bytes"\n\ntype Buffer struct{}\n\nvar outside bytes.Buffer\n\nvar own Buffer\n',
    },
    uses: [
      {
        file: "a.go",
        line: 7,
        token: "Buffer",
      },
      {
        file: "a.go",
        line: 9,
        token: "Buffer",
      },
    ],
    declarations: [
      {
        file: "a.go",
        line: 5,
        token: "Buffer",
      },
    ],
    rust: {
      gotos: ["not_found", "a.go:5:6"],
      kinds: ["not_found", "type"],
      references: ["complete a.go:5:6 a.go:9:9"],
      safe: [true],
      calls: [],
    },
  },
  "an embedded field": {
    why: "An embedded field is a declaration of its own, which a selector names.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "store/repo.go": "package store\n\ntype Repo struct{}\n\nfunc (*Repo) Save() {}\n",
      "main.go":
        'package main\n\nimport "m/store"\n\ntype holder struct{ *store.Repo }\n\nfunc main() { holder{}.Repo.Save() }\n',
    },
    uses: [
      {
        file: "main.go",
        line: 7,
        token: "Repo",
      },
    ],
    declarations: [
      {
        file: "store/repo.go",
        line: 3,
        token: "Repo",
      },
    ],
    rust: {
      gotos: ["main.go:5:28"],
      kinds: ["variable"],
      references: ["complete main.go:5:28 store/repo.go:3:6 store/repo.go:5:8"],
      safe: [true],
      calls: ["main.go:main -> store/repo.go:Save @main.go:7:29"],
    },
  },
  "an interface method": {
    why: "A call through an interface belongs to the interface, so both lists are whole. No rename is safe.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "main.go": "package m\n\nfunc (T) Run() {}\n\ntype T struct{}\n\nfunc Use(r Runner) { r.Run() }\n",
      "contract.go": "package m\n\ntype Runner interface{ Run() }\n",
    },
    uses: [
      {
        file: "main.go",
        line: 7,
        token: "Run",
      },
    ],
    declarations: [
      {
        file: "contract.go",
        line: 3,
        token: "Run",
        occurrence: 2,
      },
      {
        file: "main.go",
        line: 3,
        token: "Run",
      },
    ],
    rust: {
      gotos: ["contract.go:3:6"],
      kinds: ["type"],
      references: ["complete contract.go:3:24 main.go:7:24", "complete main.go:3:10"],
      safe: [false, false],
      calls: ["main.go:Use -> contract.go:Run @main.go:7:24"],
    },
  },
  "a promoted key": {
    why: "Since Go 1.27 a literal can name a promoted field, and the types prove which one.",
    files: {
      "go.mod": "module m\n\ngo 1.27\n",
      "base/inner.go": "package base\n\ntype Inner struct{ Size int }\n",
      "outer/outer.go": 'package outer\n\nimport b "m/base"\n\ntype Outer struct{ b.Inner }\n',
      "main.go": 'package main\n\nimport "m/outer"\n\nvar literal = outer.Outer{Size: 1}\n',
    },
    uses: [
      {
        file: "main.go",
        line: 5,
        token: "Size",
      },
    ],
    declarations: [
      {
        file: "base/inner.go",
        line: 3,
        token: "Size",
      },
    ],
    rust: {
      gotos: ["base/inner.go:3:20"],
      kinds: ["variable"],
      references: ["complete base/inner.go:3:20 main.go:5:27"],
      safe: [true],
      calls: [],
    },
  },
  "a base of an outside module": {
    why: "The base comes from another module, so it is another class.",
    files: {
      "package.json": '{ "dependencies": { "outside": "1" } }',
      "other.js": "export class Base { shared() {} }\n",
      "ext.js": 'import * as ext from "outside";\nexport class Child extends ext.Base {}\n',
    },
    uses: [
      {
        file: "ext.js",
        line: 2,
        token: "Base",
      },
    ],
    declarations: [
      {
        file: "other.js",
        line: 1,
        token: "Base",
      },
    ],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete other.js:1:14"],
      safe: [true],
      calls: [],
    },
  },
  "a name without a mapping": {
    why: "Neither the config nor a manifest says anything about the name, so for the compiler it is one of a package that is not there.",
    files: {
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }',
      "lib/thing.ts": "export function value() {}\n",
      "app/main.ts": 'import { value } from "@lib/thing";\nvalue();\n',
    },
    uses: [
      {
        file: "app/main.ts",
        line: 2,
        token: "value",
      },
    ],
    declarations: [
      {
        file: "lib/thing.ts",
        line: 1,
        token: "value",
      },
    ],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete lib/thing.ts:1:17"],
      safe: [true],
      calls: [],
    },
  },
  "a local value": {
    why: "The scopes and types of the package prove which value the name stands for, whatever type has the same one.",
    files: {
      "go.mod": "module m\n\ngo 1.21\n",
      "types.go": "package m\n\ntype box struct{}\n\nfunc (box) Run() {}\n",
      "use.go":
        "package m\n\ntype other struct{}\n\nfunc (other) Run() {}\n\nfunc Call(o other) {\n\tbox := o\n\tbox.Run()\n}\n",
    },
    uses: [
      {
        file: "use.go",
        line: 9,
        token: "Run",
      },
    ],
    declarations: [
      {
        file: "types.go",
        line: 5,
        token: "Run",
      },
      {
        file: "use.go",
        line: 5,
        token: "Run",
      },
    ],
    rust: {
      gotos: ["use.go:5:14"],
      kinds: ["function"],
      references: ["complete types.go:5:12", "complete use.go:5:14 use.go:9:6"],
      safe: [false, false],
      calls: ["use.go:Call -> use.go:Run @use.go:9:6"],
    },
  },
  "a static member of the same name": {
    why: "A static member and a member of the values are two things.",
    files: {
      "a.ts":
        "export class Base {\n  run() {}\n}\nexport class Child extends Base {\n  static run() {}\n}\nnew Child().run();\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 7,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 2,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:2:3"],
      kinds: ["function"],
      references: ["complete a.ts:2:3 a.ts:7:13"],
      safe: [true],
      calls: [],
    },
  },
  "a namespace": {
    why: "The name stands for a module and opens its file, not the first name that the module exports.",
    files: {
      "lib.ts": "export function first() {}\nexport function second() {}\n",
      "main.ts": 'import * as lib from "./lib";\nlib.second();\n',
    },
    uses: [
      {
        file: "main.ts",
        line: 2,
        token: "lib",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "first",
      },
    ],
    rust: {
      gotos: ["lib.ts:1:1"],
      kinds: ["module"],
      references: ["complete lib.ts:1:17"],
      safe: [true],
      calls: [],
    },
  },
  "an exported default": {
    why: "The kind is the one of the declaration, not of its export.",
    files: {
      "a.js": "function original() {}\nexport default original;\n",
      "b.js": 'import renamed from "./a.js";\nrenamed();\n',
    },
    uses: [
      {
        file: "b.js",
        line: 2,
        token: "renamed",
      },
    ],
    declarations: [
      {
        file: "a.js",
        line: 1,
        token: "original",
      },
    ],
    rust: {
      gotos: ["a.js:1:10"],
      kinds: ["function"],
      references: ["complete a.js:1:10 a.js:2:16 b.js:1:8 b.js:2:1"],
      safe: [true],
      calls: [],
    },
  },
  "a likely member through a generic identity function": {
    why: "The parameter and result name the same type. That suggests a base for super, without proving a call or a use.",
    files: {
      "model.ts": "export class Base { helper() { return 1; } }\n",
      "app.ts":
        'import { Base } from "./model";\nfunction mixin<T>(base: T): T { return base; }\nclass Derived extends mixin(Base) { run() { return super.helper(); } }\n',
    },
    uses: [{ file: "app.ts", line: 3, token: "helper" }],
    declarations: [{ file: "model.ts", line: 1, token: "helper" }],
    rust: {
      gotos: ["model.ts:1:21"],
      kinds: ["function"],
      references: ["partial model.ts:1:21"],
      safe: [false],
      calls: [],
    },
  },
  "a member behind a known type": {
    why: "The types of the code prove which member the name means, also in an intersection, a pattern or a variable that gets a new value.",
    files: {
      "a.ts":
        'export interface Line { sku: string }\nexport interface Other { id: number }\nexport const both = (item: Line & Other) => item.sku;\nexport const { sku: taken }: Line = { sku: "a" };\nexport class Box { run() {} }\nexport function use(make: () => Box) {\n  let box = new Box();\n  box = make();\n  box.run();\n}\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "sku",
      },
      {
        file: "a.ts",
        line: 4,
        token: "sku",
      },
      {
        file: "a.ts",
        line: 9,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "sku",
      },
      {
        file: "a.ts",
        line: 5,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:1:25", "a.ts:1:25", "a.ts:5:20"],
      kinds: ["variable", "variable", "function"],
      references: ["complete a.ts:1:25 a.ts:3:50 a.ts:4:16 a.ts:4:39", "complete a.ts:5:20 a.ts:9:7"],
      safe: [true, true],
      calls: ["a.ts:use -> a.ts:make @a.ts:8:9", "a.ts:use -> a.ts:run @a.ts:9:7"],
    },
  },
  "an unexported name": {
    why: "The module keeps the name to itself, so an import of it finds nothing.",
    files: {
      "lib.ts": "export function shown() {}\nfunction hidden() {}\n",
      "use.ts": 'import { hidden, shown } from "./lib";\nhidden();\nshown();\n',
    },
    uses: [
      {
        file: "use.ts",
        line: 2,
        token: "hidden",
      },
      {
        file: "use.ts",
        line: 3,
        token: "shown",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 2,
        token: "hidden",
      },
    ],
    rust: {
      gotos: ["not_found", "lib.ts:1:17"],
      kinds: ["not_found", "function"],
      references: ["complete lib.ts:2:10"],
      safe: [true],
      calls: [],
    },
  },
  "a class with two bases": {
    why: "The compiler reports the second base and goes on with the first.",
    files: {
      "a.ts":
        "class Left { run() {} }\nclass Right { run() {} }\nclass Both extends Left, Right {\n  go() { this.run(); }\n}\nexport { Both };\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 4,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "run",
      },
      {
        file: "a.ts",
        line: 2,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:1:14"],
      kinds: ["function"],
      references: ["complete a.ts:1:14 a.ts:4:15", "complete a.ts:2:15"],
      safe: [true, true],
      calls: ["a.ts:go -> a.ts:run @a.ts:4:15"],
    },
  },
  "a quoted name": {
    why: "The quotes belong to the literal and not to the name, so a rename keeps them.",
    files: {
      "a.ts": 'export class Box {\n  "run"() {}\n}\nexport const use = (box: Box) => box.run();\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 4,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 2,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:2:4"],
      kinds: ["function"],
      references: ["complete a.ts:2:4 a.ts:4:38"],
      safe: [true],
      calls: ["a.ts:use -> a.ts:run @a.ts:4:38"],
    },
  },
  "a string with the name": {
    why: "A string is no use. Code can look for a member by it, so only the rename is refused.",
    files: {
      "a.ts":
        'export interface Line { sku: string }\nexport const key = "sku";\nexport const read = (line: Line) => line.sku;\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "sku",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "sku",
      },
    ],
    rust: {
      gotos: ["a.ts:1:25"],
      kinds: ["variable"],
      references: ["complete a.ts:1:25 a.ts:3:42"],
      safe: [false],
      calls: [],
    },
  },
  "a name of an outside module": {
    why: "The package is not a part of the project, so its names are none of the project.",
    files: {
      "lib.ts": "export function run() {}\n",
      "use.ts": 'import { run } from "not-a-part";\nrun();\n',
    },
    uses: [
      {
        file: "use.ts",
        line: 2,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete lib.ts:1:17"],
      safe: [true],
      calls: [],
    },
  },
  "an export inside a namespace": {
    why: "Only the namespace gives the name out. An import of it from the module finds nothing.",
    files: {
      "lib.ts": "export namespace Kit {\n  export function run() {}\n}\n",
      "use.ts": 'import { run, Kit } from "./lib";\nrun();\nKit.run();\n',
    },
    uses: [
      {
        file: "use.ts",
        line: 2,
        token: "run",
      },
      {
        file: "use.ts",
        line: 3,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 2,
        token: "run",
      },
    ],
    rust: {
      gotos: ["not_found", "lib.ts:2:19"],
      kinds: ["not_found", "function"],
      references: ["partial lib.ts:2:19 use.ts:3:5"],
      safe: [false],
      calls: [],
    },
  },
  "a place without a name": {
    why: "A word of the language, a comment and a string hold no name, so a question there finds nothing.",
    files: {
      "a.ts": 'export class Box {\n  run() {}\n  go() { this.run(); }\n}\nexport const label = "text";\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "this",
      },
      {
        file: "a.ts",
        line: 5,
        token: "text",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "Box",
      },
    ],
    rust: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["complete a.ts:1:14"],
      safe: [true],
      calls: ["a.ts:go -> a.ts:run @a.ts:3:15"],
    },
  },
  "a CommonJS export": {
    why: "The property is a declaration of its own, which other files find. The name of the function is known inside it only.",
    files: {
      "lib.js": "exports.run = function run() {};\n",
      "use.js": 'const { run } = require("./lib");\nrun();\n',
    },
    uses: [
      {
        file: "use.js",
        line: 2,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.js",
        line: 1,
        token: "run",
      },
      {
        file: "lib.js",
        line: 1,
        token: "run",
        occurrence: 2,
      },
    ],
    rust: {
      gotos: ["lib.js:1:9"],
      kinds: ["function"],
      references: ["complete lib.js:1:9 use.js:1:9 use.js:2:1", "partial lib.js:1:24"],
      safe: [true, false],
      calls: [],
    },
  },
  "a default import of a CommonJS file": {
    why: "Node gives the object of all exports to whoever imports such a file by its default.",
    files: {
      "lib.js": "exports.run = function () {};\n",
      "use.js": 'import lib from "./lib";\nlib.run();\n',
    },
    uses: [
      {
        file: "use.js",
        line: 2,
        token: "lib",
      },
      {
        file: "use.js",
        line: 2,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.js",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["lib.js:1:1", "lib.js:1:9"],
      kinds: ["module", "function"],
      references: ["complete lib.js:1:9 use.js:2:5"],
      safe: [true],
      calls: [],
    },
  },
  "a declaration with overloads": {
    why: "The overloads of a function are one thing: they share their uses, their export and a new name.",
    files: {
      "a.ts":
        "export interface Parser {\n  parse(text: string): void;\n  parse(text: string, flags: number): void;\n}\nexport const use = (parser: Parser) => parser.parse('a', 1);\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 5,
        token: "parse",
        occurrence: 3,
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 2,
        token: "parse",
      },
      {
        file: "a.ts",
        line: 3,
        token: "parse",
      },
    ],
    rust: {
      gotos: ["a.ts:3:3"],
      kinds: ["function"],
      references: ["complete a.ts:2:3 a.ts:3:3 a.ts:5:47", "complete a.ts:2:3 a.ts:3:3 a.ts:5:47"],
      safe: [true, true],
      calls: ["a.ts:use -> a.ts:parse @a.ts:5:47"],
    },
  },
  "a caught value": {
    why: "Anything can be thrown, also a module, so its property can be the function. The answer is cautious.",
    files: {
      "lib.ts": "export function run() {}\n",
      "use.ts":
        'import { run } from "./lib";\nexport function go() {\n  try {\n    run();\n  } catch ({ run }) {\n    run();\n  }\n}\n',
    },
    uses: [
      {
        file: "use.ts",
        line: 4,
        token: "run",
      },
      {
        file: "use.ts",
        line: 6,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["lib.ts:1:17", "use.ts:5:14"],
      kinds: ["function", "variable"],
      references: ["partial lib.ts:1:17 use.ts:1:10 use.ts:4:5"],
      safe: [false],
      calls: ["use.ts:go -> lib.ts:run @use.ts:4:5", "use.ts:go -> use.ts:run @use.ts:6:5"],
    },
  },
  "a name in a conditional type": {
    why: "A name behind `infer` and the key of a mapped type are declarations.",
    files: {
      "a.ts":
        "export type Item<T> = T extends Array<infer One> ? One : never;\nexport type Copy<T> = { [Key in keyof T]: T[Key] };\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 1,
        token: "One",
        occurrence: 2,
      },
      {
        file: "a.ts",
        line: 2,
        token: "Key",
        occurrence: 2,
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "Item",
      },
    ],
    rust: {
      gotos: ["a.ts:1:45", "a.ts:2:26"],
      kinds: ["type", "type"],
      references: ["complete a.ts:1:13"],
      safe: [true],
      calls: [],
    },
  },
  "a duplicate declaration": {
    why: "The compiler reports the second declaration and still knows what the name stands for.",
    files: {
      "a.ts": "export class Box {\n  #run() {}\n  #run() {}\n  go() { this.#run(); }\n}\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 4,
        token: "#run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 2,
        token: "#run",
      },
    ],
    rust: {
      gotos: ["a.ts:2:3"],
      kinds: ["function"],
      references: ["complete a.ts:2:3 a.ts:3:3 a.ts:4:15"],
      safe: [false],
      calls: ["a.ts:go -> a.ts:#run @a.ts:4:15"],
    },
  },
  "a class that implements a type": {
    why: "A class has to declare what it implements, and gets nothing from there.",
    files: {
      "a.ts": "export interface Face { run(): void }\nexport class Box implements Face {\n  go() { this.run(); }\n}\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial a.ts:1:25"],
      safe: [false],
      calls: [],
    },
  },
  "a namespace without a value": {
    why: "A namespace that only holds types is no value, so the compiler looks for a value of its name elsewhere.",
    files: {
      "lib.ts": "export namespace Kit {}\n",
      "use.ts": 'import { Kit } from "./lib";\nKit;\n',
    },
    uses: [
      {
        file: "use.ts",
        line: 1,
        token: "Kit",
      },
      {
        file: "use.ts",
        line: 2,
        token: "Kit",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "Kit",
      },
    ],
    rust: {
      gotos: ["lib.ts:1:18", "not_found"],
      kinds: ["type", "not_found"],
      references: ["complete lib.ts:1:18 use.ts:1:10"],
      safe: [true],
      calls: [],
    },
  },
  "a call to a function-typed interface property": {
    why: "The call goes through the property that supplies the function, so the graph names the same property as goto.",
    files: {
      "contract.ts": "export interface Handler { run: () => void }\n",
      "go.ts":
        'import type { Handler } from "./contract";\nexport function invoke(value: Handler) { return value.run(); }\n',
    },
    uses: [{ file: "go.ts", line: 2, token: "run" }],
    declarations: [{ file: "contract.ts", line: 1, token: "run" }],
    rust: {
      gotos: ["contract.ts:1:28"],
      kinds: ["variable"],
      references: ["complete contract.ts:1:28 go.ts:2:55"],
      safe: [true],
      calls: ["go.ts:invoke -> contract.ts:run @go.ts:2:55"],
    },
  },
  "a property without a type": {
    why: "The nearer type declares the property, also when it says nothing about its type.",
    files: {
      "a.ts":
        "interface Base { run(): void }\ninterface Own extends Base {\n  run;\n}\nexport function go(own: Own) { own.run(); }\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 5,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 3,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:3:3"],
      kinds: ["variable"],
      references: ["complete a.ts:3:3 a.ts:5:36"],
      safe: [true],
      calls: [],
    },
  },
  "a key of a nested type": {
    why: "A key of a type inside another one is a declaration, which the uses lead to.",
    files: {
      "a.ts":
        "export type Shape = { nested: { size: number } };\nexport const sizeOf = (shape: Shape) => shape.nested.size;\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 1,
        token: "size",
      },
      {
        file: "a.ts",
        line: 2,
        token: "size",
        occurrence: 2,
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "size",
      },
    ],
    rust: {
      gotos: ["a.ts:1:33", "a.ts:1:33"],
      kinds: ["variable", "variable"],
      references: ["complete a.ts:1:33 a.ts:2:54"],
      safe: [true],
      calls: [],
    },
  },
  "a base behind a namespace": {
    why: "The compiler takes the base from the module, whatever the file itself calls so.",
    files: {
      "lib.ts": "export interface Job { run(): void }\n",
      "a.ts":
        'import * as lib from "./lib";\nexport interface Job { stop(): void }\nexport class Box implements lib.Job { run() {} }\n',
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "Job",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "Job",
      },
      {
        file: "a.ts",
        line: 2,
        token: "Job",
      },
    ],
    rust: {
      gotos: ["lib.ts:1:18"],
      kinds: ["type"],
      references: ["complete a.ts:3:33 lib.ts:1:18", "complete a.ts:2:18"],
      safe: [true, true],
      calls: [],
    },
  },
  "a class with the same members": {
    why: "Two classes with the same members can stand for each other. Nobody can rule it out, so the answer is cautious.",
    files: {
      "a.ts":
        "class Box { run() {} }\nclass Can { run() {} }\nexport const go = (box: Box) => box.run();\nexport const can = new Can();\n",
    },
    uses: [
      {
        file: "a.ts",
        line: 3,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "a.ts",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["a.ts:1:13"],
      kinds: ["function"],
      references: ["complete a.ts:1:13 a.ts:3:37"],
      safe: [false],
      calls: ["a.ts:go -> a.ts:run @a.ts:3:37"],
    },
  },
  "a spread object": {
    why: "The module exports the property of the object, and its value keeps the name of its own.",
    files: {
      "lib.js": "function run() {}\nconst own = { run };\nmodule.exports = { ...own };\n",
      "use.js": 'const { run } = require("./lib");\nrun();\n',
    },
    uses: [
      {
        file: "use.js",
        line: 2,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.js",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["lib.js:2:15"],
      kinds: ["variable"],
      references: ["complete lib.js:1:10 lib.js:2:15"],
      safe: [true],
      calls: [],
    },
  },
  "a private name": {
    why: "The class around a private name declares it, so the same name in another class is no doubt.",
    files: {
      "a.js":
        "export class Box {\n  get #size() { return 1; }\n  set #size(value) {}\n  grow() { this.#size = this.#size + 1; }\n}\nexport class Can {\n  get #size() { return 1; }\n  set #size(value) {}\n  read() { return this.#size; }\n}\n",
    },
    uses: [
      {
        file: "a.js",
        line: 4,
        token: "#size",
      },
      {
        file: "a.js",
        line: 9,
        token: "#size",
      },
    ],
    declarations: [
      {
        file: "a.js",
        line: 2,
        token: "#size",
      },
    ],
    rust: {
      gotos: ["a.js:2:7", "a.js:7:7"],
      kinds: ["function", "function"],
      references: ["complete a.js:2:7 a.js:3:7 a.js:4:17 a.js:4:30"],
      safe: [false],
      calls: [],
    },
  },
  "an export under another name": {
    why: "The second name in an export clause belongs to the module that writes it.",
    files: {
      "lib.ts": "export function run() {}\n",
      "other.ts": "export function go() {}\n",
      "mid.ts": 'import { go } from "./other";\nexport { go as run };\n',
    },
    uses: [
      {
        file: "mid.ts",
        line: 2,
        token: "run",
      },
    ],
    declarations: [
      {
        file: "lib.ts",
        line: 1,
        token: "run",
      },
      {
        file: "other.ts",
        line: 1,
        token: "go",
      },
    ],
    rust: {
      gotos: ["other.ts:1:17"],
      kinds: ["function"],
      references: ["complete lib.ts:1:17", "complete mid.ts:1:10 mid.ts:2:10 mid.ts:2:16 other.ts:1:17"],
      safe: [true, true],
      calls: [],
    },
  },
  "a default in a loaded pattern": {
    why: "The variable holds the export or the default, so it is a declaration of its own.",
    files: {
      "lib.js": "export function run() {}\n",
      "use.js": 'const { run: go = null } = require("./lib");\ngo();\n',
    },
    uses: [
      {
        file: "use.js",
        line: 1,
        token: "run",
      },
      {
        file: "use.js",
        line: 2,
        token: "go",
      },
    ],
    declarations: [
      {
        file: "lib.js",
        line: 1,
        token: "run",
      },
    ],
    rust: {
      gotos: ["lib.js:1:17", "use.js:1:14"],
      kinds: ["function", "variable"],
      references: ["complete lib.js:1:17 use.js:1:9"],
      safe: [true],
      calls: [],
    },
  },
  "a mapped name with a colon": {
    why: "The config maps the name, whatever signs are in it.",
    files: {
      "tsconfig.json": '{"compilerOptions":{"paths":{"app:*":["./lib/*"]}}}\n',
      "lib/util.ts": "export const size = 1;\n",
      "main.ts": 'import { size } from "app:util";\nexport const all = size;\n',
    },
    uses: [
      {
        file: "main.ts",
        line: 2,
        token: "size",
      },
    ],
    declarations: [
      {
        file: "lib/util.ts",
        line: 1,
        token: "size",
      },
    ],
    rust: {
      gotos: ["lib/util.ts:1:14"],
      kinds: ["variable"],
      references: ["complete lib/util.ts:1:14 main.ts:1:10 main.ts:2:20"],
      safe: [true],
      calls: [],
    },
  },
  "an exported Go method": {
    why: "An interface of another module can need any exported method, and nothing in the project says which one it is.",
    files: {
      "a.go":
        "package a\n\ntype Suite struct{}\n\nfunc (s *Suite) SetupTest() { s.reset() }\n\nfunc (s *Suite) reset() {}\n\nfunc Use(s *Suite) { s.SetupTest() }\n",
    },
    uses: [
      {
        file: "a.go",
        line: 9,
        token: "SetupTest",
      },
    ],
    declarations: [
      {
        file: "a.go",
        line: 5,
        token: "SetupTest",
      },
      {
        file: "a.go",
        line: 7,
        token: "reset",
      },
    ],
    rust: {
      gotos: ["a.go:5:17"],
      kinds: ["function"],
      references: ["complete a.go:5:17 a.go:9:24", "complete a.go:5:33 a.go:7:17"],
      safe: [false, true],
      calls: ["a.go:SetupTest -> a.go:reset @a.go:5:33", "a.go:Use -> a.go:SetupTest @a.go:9:24"],
    },
  },
  "a Python name read before its binding": {
    why: "Nothing else in the project can give the name a meaning, so a read above the declaration stands for it.",
    files: { "main.py": "run()\ndef run():\n    return 1\n" },
    uses: [{ file: "main.py", line: 1, token: "run" }],
    declarations: [{ file: "main.py", line: 2, token: "run" }],
    rust: {
      gotos: ["main.py:2:5"],
      kinds: ["function"],
      references: ["complete main.py:1:1 main.py:2:5"],
      safe: [true],
      calls: [],
    },
  },
  "a Python variable that several places write": {
    why: "A variable is one thing, and its first write declares it. The list has every write.",
    files: { "main.py": "for c in (1, 2):\n    print(c)\nfor c in (3, 4):\n    print(c)\n" },
    uses: [{ file: "main.py", line: 4, token: "c" }],
    declarations: [{ file: "main.py", line: 1, token: "c" }],
    rust: {
      gotos: ["main.py:1:5"],
      kinds: ["variable"],
      references: ["complete main.py:1:5 main.py:2:11 main.py:3:5 main.py:4:11"],
      safe: [true],
      calls: [],
    },
  },
  "a Python name with several bindings": {
    why: "Either binding can be in force, so the use is one of both. No rename of only one is safe.",
    files: {
      "fallback.py": "def helper():\n    return 1\n",
      "main.py":
        "from fallback import helper\ndef outer(flag):\n    if flag:\n        def helper():\n            return 2\n    else:\n        from fallback import helper\n    def inner():\n        return helper()\n    return inner\n",
    },
    uses: [{ file: "main.py", line: 9, token: "helper" }],
    declarations: [{ file: "fallback.py", line: 1, token: "helper" }],
    rust: {
      gotos: ["main.py:4:13"],
      kinds: ["function"],
      references: ["complete fallback.py:1:5 main.py:1:22 main.py:7:30 main.py:9:16"],
      safe: [false],
      calls: ["main.py:inner -> fallback.py:helper @main.py:9:16", "main.py:inner -> main.py:helper @main.py:9:16"],
    },
  },
  "a Python argument label": {
    why: "The label of an argument names the parameter of the function that is called.",
    files: { "main.py": "def area(width):\n    return width\n\narea(width=2)\n" },
    uses: [{ file: "main.py", line: 4, token: "width" }],
    declarations: [{ file: "main.py", line: 1, token: "area" }],
    rust: {
      gotos: ["main.py:1:10"],
      kinds: ["variable"],
      references: ["complete main.py:1:5 main.py:4:1"],
      safe: [true],
      calls: [],
    },
  },
  "a Python member of a known value": {
    why: "The class of the value is known: from how it is made, from a written type, or from the classes above.",
    files: {
      "main.py":
        "class First:\n    def go(self):\n        return 1\nclass Second:\n    def go(self):\n        return 2\nclass Both(First, Second):\n    pass\nBoth().go()\n",
    },
    uses: [{ file: "main.py", line: 9, token: "go" }],
    declarations: [{ file: "main.py", line: 2, token: "go" }],
    rust: {
      gotos: ["main.py:2:9"],
      kinds: ["function"],
      references: ["complete main.py:2:9 main.py:9:8"],
      safe: [true],
      calls: [],
    },
  },
  "the name of a Python module": {
    why: "The name of a module opens its file, also where an import takes it from its package.",
    files: {
      "pkg/__init__.py": "",
      "pkg/tools.py": "def run():\n    return 1\n",
      "main.py": "from pkg import tools\ntools.run()\n",
    },
    uses: [{ file: "main.py", line: 2, token: "tools" }],
    declarations: [{ file: "pkg/tools.py", line: 1, token: "run" }],
    rust: {
      gotos: ["pkg/tools.py:1:1"],
      kinds: ["module"],
      references: ["complete main.py:2:7 pkg/tools.py:1:5"],
      safe: [true],
      calls: [],
    },
  },
  "a Python module that this file does not load": {
    why: "Some code has to load the module before this line runs, and nothing else has the name.",
    files: {
      "pkg/__init__.py": "",
      "pkg/tools.py": "def run():\n    return 1\n",
      "main.py": "import pkg\npkg.tools.run()\n",
    },
    uses: [{ file: "main.py", line: 2, token: "run" }],
    declarations: [{ file: "pkg/tools.py", line: 1, token: "run" }],
    rust: {
      gotos: ["pkg/tools.py:1:5"],
      kinds: ["function"],
      references: ["complete main.py:2:11 pkg/tools.py:1:5"],
      safe: [true],
      calls: [],
    },
  },
  "the partners of a Python name": {
    why: "A rename changes the names that belong together: in `__all__`, in an import that passes the name on, and of an override.",
    files: { "kit.py": '__all__ = ["run"]\n\ndef run():\n    return 1\n', "main.py": "from kit import run\nrun()\n" },
    uses: [{ file: "main.py", line: 2, token: "run" }],
    declarations: [{ file: "kit.py", line: 3, token: "run" }],
    rust: {
      gotos: ["kit.py:3:5"],
      kinds: ["function"],
      references: ["complete kit.py:3:5 main.py:1:17 main.py:2:1"],
      safe: [true],
      calls: [],
    },
  },
  "a Python list that needs no doubt": {
    why: "Each place that spells the name is known, so the list is whole.",
    files: {
      "palette.py": "def draw():\n    return 1\n",
      "pkg/__init__.py": "",
      "pkg/palette.py": "def draw():\n    return 2\n",
      "pkg/run.py": "from palette import draw as paint\nimport palette as draw\ndraw.draw()\n",
    },
    uses: [{ file: "pkg/run.py", line: 3, token: "draw" }],
    declarations: [{ file: "pkg/palette.py", line: 1, token: "draw" }],
    rust: {
      gotos: ["palette.py:1:1"],
      kinds: ["module"],
      references: ["complete pkg/palette.py:1:5"],
      safe: [true],
      calls: [],
    },
  },
  "a Python class that a text names": {
    why: 'Code can find a class by its name, as `ForeignKey("Row")` does, so a new name for it is not safe.',
    files: { "main.py": 'class Row:\n    pass\nlink = ForeignKey("Row")\nRow()\n' },
    uses: [{ file: "main.py", line: 4, token: "Row" }],
    declarations: [{ file: "main.py", line: 1, token: "Row" }],
    rust: {
      gotos: ["main.py:1:7"],
      kinds: ["class"],
      references: ["complete main.py:1:7 main.py:4:1"],
      safe: [false],
      calls: [],
    },
  },
  "a Python list with a doubt": {
    why: "Code can call the function before the last binding is in force, so the list of the first one stays open.",
    files: {
      "kit.py": "def add():\n    return 1\n",
      "main.py": "def add():\n    return 0\ndef both():\n    return add()\nfrom kit import add\n",
    },
    uses: [{ file: "main.py", line: 4, token: "add" }],
    declarations: [{ file: "main.py", line: 1, token: "add" }],
    rust: {
      gotos: ["kit.py:1:5"],
      kinds: ["function"],
      references: ["partial main.py:1:5"],
      safe: [false],
      calls: ["main.py:both -> kit.py:add @main.py:4:12"],
    },
  },
  "a Python list of names that code works out": {
    why: "Nobody knows what `import *` takes. The function is only the likely one, so its list keeps a doubt.",
    files: {
      "kit.py": "def run():\n    return 1\n__all__ = [name for name in dir()]\n",
      "main.py": "from kit import *\nrun()\n",
    },
    uses: [{ file: "main.py", line: 2, token: "run" }],
    declarations: [{ file: "kit.py", line: 1, token: "run" }],
    rust: { gotos: ["kit.py:1:5"], kinds: ["function"], references: ["partial kit.py:1:5"], safe: [false], calls: [] },
  },
  "a Python type parameter": {
    why: "A type parameter is a declaration of its own.",
    files: { "main.py": "class T:\n    pass\ndef first[T](items: list[T]) -> T:\n    return items[0]\n" },
    uses: [{ file: "main.py", line: 3, token: "T", occurrence: 2 }],
    declarations: [],
    rust: { gotos: ["main.py:3:11"], kinds: ["type"], references: [], safe: [], calls: [] },
  },
  "a Python project in another one": {
    why: "The code of the project around is the one that such an example loads.",
    files: {
      "pyproject.toml": '[project]\nname = "widget"\n',
      "src/widget/__init__.py": "def make():\n    return 1\n",
      "examples/one/pyproject.toml": '[project]\nname = "one"\n',
      "examples/one/run.py": "from widget import make\nmake()\n",
    },
    uses: [{ file: "examples/one/run.py", line: 2, token: "make" }],
    declarations: [{ file: "src/widget/__init__.py", line: 1, token: "make" }],
    rust: {
      gotos: ["src/widget/__init__.py:1:5"],
      kinds: ["function"],
      references: ["complete examples/one/run.py:1:20 examples/one/run.py:2:1 src/widget/__init__.py:1:5"],
      safe: [true],
      calls: [],
    },
  },
  "a call of a Python class": {
    why: "A call of a class creates a value. That edge says `instantiates`, and there is no second one.",
    files: { "main.py": "class Widget:\n    pass\ndef make():\n    return Widget()\n" },
    uses: [{ file: "main.py", line: 4, token: "Widget" }],
    declarations: [{ file: "main.py", line: 1, token: "Widget" }],
    rust: {
      gotos: ["main.py:1:7"],
      kinds: ["class"],
      references: ["complete main.py:1:7 main.py:4:12"],
      safe: [true],
      calls: [],
    },
  },
  "a Python module that competes with a name": {
    why: "The package binds the name of its own module as well, and only the order of the program decides.",
    files: {
      "pkg/__init__.py": "def child():\n    return 0\nfrom .child import hit\n",
      "pkg/child.py": "def hit():\n    return 1\n",
      "main.py": "import pkg\npkg.child.hit()\n",
    },
    uses: [{ file: "main.py", line: 2, token: "hit" }],
    declarations: [{ file: "pkg/child.py", line: 1, token: "hit" }],
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial pkg/__init__.py:3:20 pkg/child.py:1:5"],
      safe: [false],
      calls: [],
    },
  },
  "a column of a SQL table": {
    why: "A column has one place that declares it. In `o.total`, `o` is an alias of the table and no use of its name.",
    files: {
      "1_orders.sql": "create table orders (id int, total int);\n",
      "2_report.sql": "select o.total from orders o;\n",
    },
    uses: [
      { file: "2_report.sql", line: 1, token: "total" },
      { file: "2_report.sql", line: 1, token: "o" },
    ],
    declarations: [
      { file: "1_orders.sql", line: 1, token: "orders" },
      { file: "1_orders.sql", line: 1, token: "total" },
    ],
    typescript: {
      gotos: ["1_orders.sql:1:1", "1_orders.sql:1:1"],
      kinds: ["table", "table"],
      references: [
        "complete 1_orders.sql:1:14 2_report.sql:1:21 2_report.sql:1:8",
        "complete 1_orders.sql:1:14 2_report.sql:1:21 2_report.sql:1:8",
      ],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["1_orders.sql:1:30", "2_report.sql:1:28"],
      kinds: ["column", "variable"],
      references: ["complete 1_orders.sql:1:14 2_report.sql:1:21", "complete 1_orders.sql:1:30 2_report.sql:1:10"],
      safe: [false, false],
      calls: [],
    },
  },
  "the schema in front of a SQL name": {
    why: "Only the name itself is a use. What stands in front of it is the name of the schema.",
    files: { "1_orders.sql": "create table app.orders (id int);\n", "2_report.sql": "select id from app.orders;\n" },
    uses: [{ file: "2_report.sql", line: 1, token: "orders" }],
    declarations: [{ file: "1_orders.sql", line: 1, token: "orders" }],
    typescript: {
      gotos: ["1_orders.sql:1:1"],
      kinds: ["table"],
      references: ["complete 1_orders.sql:1:14 2_report.sql:1:16"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["1_orders.sql:1:18"],
      kinds: ["table"],
      references: ["complete 1_orders.sql:1:18 2_report.sql:1:20"],
      safe: [false],
      calls: [],
    },
  },
  "the order of SQL migrations": {
    why: "Files with numbers run one after the other, so the table with the name is the one that the last of them has left.",
    files: {
      "1_orders.sql": "create table orders (id int);\n",
      "2_again.sql": "drop table orders;\ncreate table orders (id bigint);\n",
      "3_report.sql": "select id from orders;\n",
    },
    uses: [
      { file: "2_again.sql", line: 1, token: "orders" },
      { file: "3_report.sql", line: 1, token: "orders" },
    ],
    declarations: [
      { file: "1_orders.sql", line: 1, token: "orders" },
      { file: "2_again.sql", line: 2, token: "orders" },
    ],
    typescript: {
      gotos: ["2_again.sql:2:1", "not_found"],
      kinds: ["table", "not_found"],
      references: [
        "complete 1_orders.sql:1:14 2_again.sql:1:12 2_again.sql:2:14 3_report.sql:1:16",
        "complete 1_orders.sql:1:14 2_again.sql:1:12 2_again.sql:2:14 3_report.sql:1:16",
      ],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["1_orders.sql:1:14", "2_again.sql:2:14"],
      kinds: ["table", "table"],
      references: ["complete 1_orders.sql:1:14 2_again.sql:1:12", "complete 2_again.sql:2:14 3_report.sql:1:16"],
      safe: [false, false],
      calls: [],
    },
  },
  "several SQL functions with one name": {
    why: "The number of arguments says which one a call means. If several take that number, nobody says which one it is.",
    files: {
      "1_functions.sql":
        "create function size(a int) returns int language sql as $$ select 1 $$;\ncreate function size(a int, b int) returns int language sql as $$ select 2 $$;\ncreate function size(a int, b text) returns int language sql as $$ select 3 $$;\n",
      "2_use.sql": "select size(1);\nselect size(1, 2);\n",
    },
    uses: [
      { file: "2_use.sql", line: 1, token: "size" },
      { file: "2_use.sql", line: 2, token: "size" },
    ],
    declarations: [
      { file: "1_functions.sql", line: 1, token: "size" },
      { file: "1_functions.sql", line: 2, token: "size" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial 1_functions.sql:1:17", "partial 1_functions.sql:2:17"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["1_functions.sql:1:17", "not_found"],
      kinds: ["routine", "not_found"],
      references: ["complete 1_functions.sql:1:17 2_use.sql:1:8", "partial 1_functions.sql:2:17"],
      safe: [false, false],
      calls: [],
    },
  },
  "a SQL variable": {
    why: "A name in a function body means the variable of that name before anything of another file.",
    files: {
      "1_clean.sql": "create function clean() returns text language sql as $$ select 'a' $$;\n",
      "2_run.sql":
        "create function run() returns void language plpgsql as $$\ndeclare clean text;\nbegin\n  execute clean;\nend $$;\n",
    },
    uses: [{ file: "2_run.sql", line: 4, token: "clean" }],
    declarations: [{ file: "1_clean.sql", line: 1, token: "clean" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial 1_clean.sql:1:17"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["2_run.sql:2:9"],
      kinds: ["variable"],
      references: ["complete 1_clean.sql:1:17"],
      safe: [false],
      calls: [],
    },
  },
  "SQL that only the newer grammar reads": {
    why: "The statement has no mistake, so nothing in it keeps a list from being complete.",
    files: {
      "1_orders.sql": "create table orders (id int primary key);\n",
      "2_add.sql":
        "insert into orders (id) values (1) on conflict on constraint orders_pkey do nothing;\ncreate trigger t before update on orders for each row when (new.id is distinct from old.id) execute function f();\n",
    },
    uses: [{ file: "2_add.sql", line: 1, token: "orders" }],
    declarations: [{ file: "1_orders.sql", line: 1, token: "orders" }],
    typescript: {
      gotos: ["1_orders.sql:1:1"],
      kinds: ["table"],
      references: ["partial 1_orders.sql:1:14 2_add.sql:1:13"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["1_orders.sql:1:14"],
      kinds: ["table"],
      references: ["complete 1_orders.sql:1:14 2_add.sql:1:13 2_add.sql:2:35"],
      safe: [false],
      calls: [],
    },
  },
  "SQL with a mistake": {
    why: "Nobody knows where a statement ends that does not parse, so nothing in it is certain.",
    files: {
      "1_orders.sql": "create table orders (id int);\n",
      "2_report.sql": "select id from orders where where id = 1;\n",
    },
    uses: [{ file: "2_report.sql", line: 1, token: "orders" }],
    declarations: [{ file: "1_orders.sql", line: 1, token: "orders" }],
    typescript: {
      gotos: ["1_orders.sql:1:1"],
      kinds: ["table"],
      references: ["partial 1_orders.sql:1:14 2_report.sql:1:16"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["1_orders.sql:1:14"],
      kinds: ["table"],
      references: ["partial 1_orders.sql:1:14 2_report.sql:1:16"],
      safe: [false],
      calls: [],
    },
  },
});

export type EngineDifference = keyof typeof ENGINE_DIFFERENCES;
