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
  trial?: "CODEGRAPH_RUST_SCSS";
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
      references: ["partial Row.php:2:22"],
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
    why: "Another class can take the trait as well, and no line of the trait says what it has to have then.",
    files: {
      "Row.php":
        "<?php\ntrait Named { function go() { return $this->title; } }\nclass Row {\n  use Named;\n  function __construct(private string $title) {}\n}\n",
    },
    uses: [{ file: "Row.php", line: 2, token: "title" }],
    declarations: [],
    typescript: { gotos: ["Row.php:5:39"], kinds: ["variable"], references: [], safe: [], calls: [] },
    rust: { gotos: ["not_found"], kinds: ["not_found"], references: [], safe: [], calls: [] },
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
      references: ["partial Row.php:2:22"],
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
  "a CSS selector declaration": {
    why: "The Rust reader opens the written selector and lists its declaration, without claiming to have found external uses.",
    trial: "CODEGRAPH_RUST_SCSS",
    files: { "base.css": ".button { padding: 8px; }\n#app { color: blue; }\n" },
    uses: [{ file: "base.css", line: 1, token: "button" }],
    declarations: [{ file: "base.css", line: 1, token: "button" }],
    typescript: { gotos: ["not_found"], kinds: ["not_found"], references: ["not_found"], safe: [false], calls: [] },
    rust: {
      gotos: ["base.css:1:2"],
      kinds: ["variable"],
      references: ["partial base.css:1:2"],
      safe: [false],
      calls: [],
    },
  },
  "a Less selector declaration": {
    why: "The Rust reader opens the written selector and lists its declaration, without claiming to have found external uses.",
    trial: "CODEGRAPH_RUST_SCSS",
    files: { "variables.less": "@primary-color: #444;\n\n.button { color: @primary-color; }\n" },
    uses: [{ file: "variables.less", line: 3, token: "button" }],
    declarations: [{ file: "variables.less", line: 3, token: "button" }],
    typescript: { gotos: ["not_found"], kinds: ["not_found"], references: ["not_found"], safe: [false], calls: [] },
    rust: {
      gotos: ["variables.less:3:2"],
      kinds: ["variable"],
      references: ["partial variables.less:3:2"],
      safe: [false],
      calls: [],
    },
  },
  "a Sass assignment to a star import": {
    why: "Dart Sass evaluates the assignment and both reads against the variable exported by the module.",
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
    trial: "CODEGRAPH_RUST_SCSS",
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
  "a Java or Kotlin call among overloads": {
    why: "The types of the arguments decide which method runs.",
    files: {
      "Shop.java":
        "class Shop {\n  void add(int n) {}\n  void add(String name) {}\n  void run(String name) { add(name); }\n}\n",
    },
    uses: [{ file: "Shop.java", line: 4, token: "add" }],
    declarations: [
      { file: "Shop.java", line: 2, token: "add" },
      { file: "Shop.java", line: 3, token: "add" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Shop.java:2:8", "partial Shop.java:3:8"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["Shop.java:3:8"],
      kinds: ["function"],
      references: ["complete Shop.java:2:8", "complete Shop.java:3:8 Shop.java:4:27"],
      safe: [true, true],
      calls: ["Shop.java:run -> Shop.java:add @Shop.java:4:27"],
    },
  },
  "a Kotlin lambda for a library": {
    why: "A function from outside decides what `this` is, and names of the file count unless something nearer is known.",
    files: {
      "Screen.kt": "import far.launch\n\nclass Screen {\n  fun load() {}\n  fun run() = launch { load() }\n}\n",
    },
    uses: [{ file: "Screen.kt", line: 5, token: "load" }],
    declarations: [{ file: "Screen.kt", line: 4, token: "load" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Screen.kt:4:7"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Screen.kt:4:7"],
      kinds: ["function"],
      references: ["complete Screen.kt:4:7 Screen.kt:5:24"],
      safe: [true],
      calls: ["Screen.kt:run -> Screen.kt:load @Screen.kt:5:24"],
    },
  },
  "a receiver in Kotlin": {
    why: "The nearest receiver that has the member counts, and a value that nobody can call does not.",
    files: {
      "Page.kt":
        'class Page { fun put(text: String) {} }\n\nfun <T> page(build: Page.() -> T): T = Page().build()\n\nclass Own {\n  fun put(text: String) {}\n  fun run() { page<Unit> { put("a") } }\n}\n',
    },
    uses: [{ file: "Page.kt", line: 7, token: "put" }],
    declarations: [
      { file: "Page.kt", line: 1, token: "put" },
      { file: "Page.kt", line: 6, token: "put" },
    ],
    typescript: {
      gotos: ["Page.kt:1:18"],
      kinds: ["function"],
      references: ["complete Page.kt:1:18 Page.kt:7:28", "complete Page.kt:6:7"],
      safe: [true, true],
      calls: ["Page.kt:page -> Page.kt:Page @Page.kt:3:40", "Page.kt:run -> Page.kt:put @Page.kt:7:28"],
    },
    rust: {
      gotos: ["Page.kt:1:18"],
      kinds: ["function"],
      references: ["complete Page.kt:1:18 Page.kt:7:28", "complete Page.kt:6:7"],
      safe: [true, true],
      calls: ["Page.kt:run -> Page.kt:page @Page.kt:7:15", "Page.kt:run -> Page.kt:put @Page.kt:7:28"],
    },
  },
  "a member of a known Java or Kotlin value": {
    why: "A written type, a constructor or a declared result says what the value is.",
    files: {
      "Repo.java": "class Repo {\n  int size() { return 1; }\n  static Repo open() { return new Repo(); }\n}\n",
      "Main.java": "class Main {\n  int run() { return Repo.open().size(); }\n}\n",
    },
    uses: [{ file: "Main.java", line: 2, token: "size" }],
    declarations: [{ file: "Repo.java", line: 2, token: "size" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Repo.java:2:7"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Repo.java:2:7"],
      kinds: ["function"],
      references: ["complete Main.java:2:34 Repo.java:2:7"],
      safe: [true],
      calls: ["Main.java:run -> Repo.java:open @Main.java:2:27", "Main.java:run -> Repo.java:size @Main.java:2:34"],
    },
  },
  "the package of a Java or Kotlin file": {
    why: "Files of one package share their names in every directory, and an import from another package comes first.",
    files: {
      "a/Base.java": "package shop;\n\npublic class Base {}\n",
      "b/Use.java": "package shop;\n\nclass Use extends Base {}\n",
    },
    uses: [{ file: "b/Use.java", line: 3, token: "Base" }],
    declarations: [{ file: "a/Base.java", line: 3, token: "Base" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial a/Base.java:3:14"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["a/Base.java:3:14"],
      kinds: ["class"],
      references: ["complete a/Base.java:3:14 b/Use.java:3:19"],
      safe: [false],
      calls: [],
    },
  },
  "a public Java class": {
    why: "Its file has to get the new name as well.",
    files: { "Card.java": "public class Card {}\n", "Use.java": "class Use { Card card; }\n" },
    uses: [{ file: "Use.java", line: 1, token: "Card" }],
    declarations: [{ file: "Card.java", line: 1, token: "Card" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Card.java:1:14"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Card.java:1:14"],
      kinds: ["class"],
      references: ["complete Card.java:1:14 Use.java:1:13"],
      safe: [false],
      calls: [],
    },
  },
  "an override in Java or Kotlin": {
    why: "The members of a class and its bases take the new name together.",
    files: {
      "Base.java": "class Base { void run() {} }\n",
      "Own.java": "class Own extends Base {\n  @Override void run() {}\n  void go() { run(); }\n}\n",
    },
    uses: [{ file: "Own.java", line: 3, token: "run" }],
    declarations: [
      { file: "Base.java", line: 1, token: "run" },
      { file: "Own.java", line: 2, token: "run" },
    ],
    typescript: {
      gotos: ["Own.java:2:18"],
      kinds: ["function"],
      references: ["partial Base.java:1:19", "partial Own.java:2:18 Own.java:3:15"],
      safe: [false, false],
      calls: ["Own.java:go -> Own.java:run @Own.java:3:15"],
    },
    rust: {
      gotos: ["Own.java:2:18"],
      kinds: ["function"],
      references: ["complete Base.java:1:19", "complete Own.java:2:18 Own.java:3:15"],
      safe: [true, true],
      calls: ["Own.java:go -> Own.java:run @Own.java:3:15"],
    },
  },
  "a Kotlin operator": {
    why: "`a + b` runs the function without its name.",
    files: {
      "Money.kt":
        "class Money(val cents: Int) {\n  operator fun plus(other: Money) = Money(cents + other.cents)\n}\n\nfun both(a: Money, b: Money) = a.plus(b)\n",
    },
    uses: [{ file: "Money.kt", line: 5, token: "plus" }],
    declarations: [{ file: "Money.kt", line: 2, token: "plus" }],
    typescript: {
      gotos: ["Money.kt:2:16"],
      kinds: ["function"],
      references: ["complete Money.kt:2:16 Money.kt:5:34"],
      safe: [true],
      calls: ["Money.kt:both -> Money.kt:plus @Money.kt:5:34", "Money.kt:plus -> Money.kt:Money @Money.kt:2:37"],
    },
    rust: {
      gotos: ["Money.kt:2:16"],
      kinds: ["function"],
      references: ["partial Money.kt:2:16 Money.kt:5:34"],
      safe: [false],
      calls: ["Money.kt:both -> Money.kt:plus @Money.kt:5:34"],
    },
  },
  "a constructor in Kotlin": {
    why: "A call of a class makes a value of it.",
    files: { "Repo.kt": "class Repo\n\nfun open() = Repo()\n" },
    uses: [{ file: "Repo.kt", line: 3, token: "Repo" }],
    declarations: [{ file: "Repo.kt", line: 1, token: "Repo" }],
    typescript: {
      gotos: ["Repo.kt:1:7"],
      kinds: ["class"],
      references: ["complete Repo.kt:1:7 Repo.kt:3:14"],
      safe: [true],
      calls: ["Repo.kt:open -> Repo.kt:Repo @Repo.kt:3:14"],
    },
    rust: {
      gotos: ["Repo.kt:1:7"],
      kinds: ["class"],
      references: ["complete Repo.kt:1:7 Repo.kt:3:14"],
      safe: [true],
      calls: [],
    },
  },
  "a label of a Java switch": {
    why: "The type of the subject decides which constant is meant.",
    files: {
      "Mode.java": "enum Mode { ON, OFF }\n",
      "Use.java":
        "class Use {\n  static final int ON = 1;\n  int run(Mode mode) {\n    switch (mode) { case ON: return 1; default: return 0; }\n  }\n}\n",
    },
    uses: [{ file: "Use.java", line: 4, token: "ON" }],
    declarations: [{ file: "Mode.java", line: 1, token: "ON" }],
    typescript: {
      gotos: ["Use.java:2:20"],
      kinds: ["variable"],
      references: ["complete Mode.java:1:13"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["Mode.java:1:13"],
      kinds: ["variable"],
      references: ["complete Mode.java:1:13 Use.java:4:26"],
      safe: [true],
      calls: [],
    },
  },
  "a Kotlin property in Java": {
    why: "Java calls the getter that Kotlin makes for a property.",
    files: {
      "Card.kt": "class Card(val label: String)\n",
      "Use.java": "class Use {\n  String run(Card card) { return card.getLabel(); }\n}\n",
    },
    uses: [{ file: "Use.java", line: 2, token: "getLabel" }],
    declarations: [{ file: "Card.kt", line: 1, token: "label" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["complete Card.kt:1:16"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["Card.kt:1:16"],
      kinds: ["variable"],
      references: ["complete Card.kt:1:16 Use.java:2:39"],
      safe: [false],
      calls: [],
    },
  },
  "a super call in an interface": {
    why: "An interface with a body for the method answers it.",
    files: {
      "Runs.kt": "interface Runs { fun run() {} }\n\nclass Own : Runs { override fun run() { super.run() } }\n",
    },
    uses: [{ file: "Runs.kt", line: 3, token: "run", occurrence: 2 }],
    declarations: [{ file: "Runs.kt", line: 1, token: "run" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial Runs.kt:1:22"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["Runs.kt:1:22"],
      kinds: ["function"],
      references: ["complete Runs.kt:1:22 Runs.kt:3:47"],
      safe: [true],
      calls: ["Runs.kt:run -> Runs.kt:run @Runs.kt:3:47"],
    },
  },
  "a JVM package with a file that nobody could read": {
    why: "The broken file could have the name as well, so the answer is only likely.",
    files: {
      "p/Gap.kt": 'package p\n\nclass Before {\n"\n',
      "p/Service.kt": "package p\n\nfun open(name: String) = 1\n",
      "app/Use.kt": 'package app\n\nimport p.*\n\nfun run() = open("a")\n',
    },
    uses: [{ file: "app/Use.kt", line: 5, token: "open" }],
    declarations: [{ file: "p/Service.kt", line: 3, token: "open" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial p/Service.kt:3:5"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["p/Service.kt:3:5"],
      kinds: ["function"],
      references: ["complete app/Use.kt:5:13 p/Service.kt:3:5"],
      safe: [true],
      calls: ["app/Use.kt:run -> p/Service.kt:open @app/Use.kt:5:13"],
    },
  },
  "a Ruby name that a word makes": {
    why: "The name of `:size` starts behind the colon. `size += 1` runs the reader and the writer, which the one word makes.",
    files: {
      "box.rb":
        "class Box\n  attr_accessor :size\n  def grow = self.size += 1\n  alias tall size\nend\n\nbox = Box.new\nbox.size = 1\nbox.grow\nputs box.size, box.tall\n",
    },
    uses: [
      { file: "box.rb", line: 3, token: "size" },
      { file: "box.rb", line: 4, token: "size" },
      { file: "box.rb", line: 8, token: "size" },
      { file: "box.rb", line: 10, token: "size" },
    ],
    declarations: [{ file: "box.rb", line: 2, token: "size" }],
    typescript: {
      gotos: ["box.rb:2:17", "not_found", "box.rb:2:17", "box.rb:2:17"],
      kinds: ["function", "not_found", "function", "function"],
      references: ["partial box.rb:10:10 box.rb:2:17 box.rb:3:19 box.rb:8:5"],
      safe: [false],
      calls: ["box.rb:grow -> box.rb:size @box.rb:3:19"],
    },
    rust: {
      gotos: ["box.rb:2:18", "box.rb:2:18", "box.rb:2:18", "box.rb:2:18"],
      kinds: ["function", "function", "function", "function"],
      references: ["complete box.rb:10:10 box.rb:2:18 box.rb:3:19 box.rb:4:14 box.rb:8:5"],
      safe: [false],
      calls: ["box.rb:grow -> box.rb:size @box.rb:3:19"],
    },
  },
  "a Ruby call on a known value": {
    why: "`new` gives an object of the class, and a method gives what stands at its end. Ruby runs the same method.",
    files: {
      "row.rb":
        "class Row\n  def size = 1\n  def self.make = new\nend\n\nclass Lid\n  def size = 2\nend\n\ndef pick = Row.make\n\nrow = Row.new\nputs row.size\nputs pick.size\n",
    },
    uses: [
      { file: "row.rb", line: 13, token: "size" },
      { file: "row.rb", line: 14, token: "size" },
    ],
    declarations: [
      { file: "row.rb", line: 2, token: "size" },
      { file: "row.rb", line: 7, token: "size" },
    ],
    typescript: {
      gotos: ["row.rb:2:7", "not_found"],
      kinds: ["function", "not_found"],
      references: ["partial row.rb:13:10 row.rb:2:7", "partial row.rb:7:7"],
      safe: [false, false],
      calls: ["row.rb:pick -> row.rb:make @row.rb:10:16"],
    },
    rust: {
      gotos: ["row.rb:2:7", "row.rb:2:7"],
      kinds: ["function", "function"],
      references: ["complete row.rb:13:10 row.rb:14:11 row.rb:2:7", "complete row.rb:7:7"],
      safe: [false, false],
      calls: ["row.rb:pick -> row.rb:make @row.rb:10:16"],
    },
  },
  "a Ruby method above or below": {
    why: "`super` runs the method of the included module before that of the base class. A call in the base class runs the method of the object.",
    files: {
      "row.rb":
        "class Base\n  def go\n    name\n  end\n  def name = 1\nend\n\nmodule Loud\n  def name\n    super + 10\n  end\nend\n\nclass Row < Base\n  include Loud\n  def name\n    super + 100\n  end\nend\n\nputs Row.new.go\n",
    },
    uses: [
      { file: "row.rb", line: 3, token: "name" },
      { file: "row.rb", line: 10, token: "super" },
      { file: "row.rb", line: 17, token: "super" },
    ],
    declarations: [
      { file: "row.rb", line: 5, token: "name" },
      { file: "row.rb", line: 9, token: "name" },
      { file: "row.rb", line: 16, token: "name" },
    ],
    typescript: {
      gotos: ["row.rb:5:7", "not_found", "row.rb:5:7"],
      kinds: ["function", "not_found", "function"],
      references: ["complete row.rb:3:5 row.rb:5:7", "complete row.rb:9:7", "complete row.rb:16:7"],
      safe: [false, false, false],
      calls: ["row.rb:go -> row.rb:name @row.rb:3:5", "row.rb:name -> row.rb:name @row.rb:17:5"],
    },
    rust: {
      gotos: ["row.rb:5:7", "row.rb:5:7", "row.rb:9:7"],
      kinds: ["function", "function", "function"],
      references: ["partial row.rb:5:7", "partial row.rb:9:7", "partial row.rb:16:7"],
      safe: [false, false, false],
      calls: ["row.rb:name -> row.rb:name @row.rb:10:5", "row.rb:name -> row.rb:name @row.rb:17:5"],
    },
  },
  "a Ruby call that stays open": {
    why: "Nobody knows what `given` is. The only method of the name is shown as likely, and its list stays open.",
    files: { "row.rb": "class Row\n  def measure = 1\nend\n\ndef show(given) = given.measure\n\nputs show(Row.new)\n" },
    uses: [{ file: "row.rb", line: 5, token: "measure" }],
    declarations: [{ file: "row.rb", line: 2, token: "measure" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial row.rb:2:7"],
      safe: [false],
      calls: [],
    },
    rust: { gotos: ["row.rb:2:7"], kinds: ["function"], references: ["partial row.rb:2:7"], safe: [false], calls: [] },
  },
  "a Ruby variable": {
    why: "A block sees the variables around it, except for its own parameters and those behind the semicolon.",
    files: {
      "go.rb":
        "def go(rows)\n  total = 0\n  rows.each { |row| total += row }\n  keep = ->(total = 5) { total + 1 }\n  first, total = total, 7\n  first + total + keep.call\nend\n\nputs go([1, 2])\n",
    },
    uses: [
      { file: "go.rb", line: 3, token: "total" },
      { file: "go.rb", line: 6, token: "total" },
    ],
    declarations: [
      { file: "go.rb", line: 2, token: "total" },
      { file: "go.rb", line: 4, token: "total" },
    ],
    typescript: {
      gotos: ["go.rb:2:3", "go.rb:2:3"],
      kinds: ["variable", "variable"],
      references: ["partial go.rb:2:3 go.rb:3:21 go.rb:5:10 go.rb:5:18 go.rb:6:11", "not_found"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["go.rb:2:3", "go.rb:5:10"],
      kinds: ["variable", "variable"],
      references: ["complete go.rb:2:3 go.rb:3:21 go.rb:5:10 go.rb:5:18 go.rb:6:11", "complete go.rb:4:13 go.rb:4:26"],
      safe: [false, false],
      calls: [],
    },
  },
  "a Ruby class that several files open": {
    why: "Every file that opens the class adds to it, so its list has the uses of all parts.",
    files: {
      "row.rb": "class Row\n  def size = 1\nend\n",
      "more.rb": "class Row\n  def wide\n    size\n  end\nend\n",
      "main.rb": 'require_relative "row"\nrequire_relative "more"\nputs Row.new.wide\n',
    },
    uses: [
      { file: "more.rb", line: 3, token: "size" },
      { file: "main.rb", line: 3, token: "Row" },
      { file: "main.rb", line: 3, token: "wide" },
    ],
    declarations: [
      { file: "row.rb", line: 1, token: "Row" },
      { file: "row.rb", line: 2, token: "size" },
    ],
    typescript: {
      gotos: ["not_found", "row.rb:1:7", "not_found"],
      kinds: ["not_found", "class", "not_found"],
      references: ["complete main.rb:3:6 more.rb:1:7 row.rb:1:7", "partial row.rb:2:7"],
      safe: [true, false],
      calls: [],
    },
    rust: {
      gotos: ["row.rb:2:7", "more.rb:1:7", "more.rb:2:7"],
      kinds: ["function", "class", "function"],
      references: ["complete main.rb:3:6 more.rb:1:7 row.rb:1:7", "complete more.rb:3:5 row.rb:2:7"],
      safe: [true, false],
      calls: ["more.rb:wide -> row.rb:size @more.rb:3:5"],
    },
  },
  "the class level of Ruby": {
    why: "In `class << self` the object is the class, so a bare call runs its method and not the one of the objects. No method can get the name `Renamed`, because that alone reads a constant.",
    files: {
      "row.rb":
        "class Row\n  class << self\n    def make\n      size\n    end\n    def size = 3\n  end\n  def size\n    self.class.make\n  end\nend\n\ndef size = 9\nputs Row.new.size\n",
    },
    uses: [
      { file: "row.rb", line: 4, token: "size" },
      { file: "row.rb", line: 9, token: "make" },
      { file: "row.rb", line: 14, token: "size" },
    ],
    declarations: [
      { file: "row.rb", line: 6, token: "size" },
      { file: "row.rb", line: 8, token: "size" },
      { file: "row.rb", line: 13, token: "size" },
    ],
    typescript: {
      gotos: ["row.rb:6:9", "not_found", "row.rb:8:7"],
      kinds: ["function", "not_found", "function"],
      references: ["complete row.rb:4:7 row.rb:6:9", "complete row.rb:14:14 row.rb:8:7", "complete row.rb:13:5"],
      safe: [true, true, true],
      calls: ["row.rb:make -> row.rb:size @row.rb:4:7"],
    },
    rust: {
      gotos: ["row.rb:6:9", "row.rb:3:9", "row.rb:8:7"],
      kinds: ["function", "function", "function"],
      references: ["complete row.rb:4:7 row.rb:6:9", "complete row.rb:14:14 row.rb:8:7", "complete row.rb:13:5"],
      safe: [false, false, false],
      calls: ["row.rb:make -> row.rb:size @row.rb:4:7", "row.rb:size -> row.rb:make @row.rb:9:16"],
    },
  },
  "an override in Ruby": {
    why: "A class of a library can have or call a method of the same name, so the rename is refused.",
    files: {
      "row.rb": 'require "delegate"\n\nclass Row < SimpleDelegator\n  def size = 1\nend\n\nputs Row.new([]).size\n',
    },
    uses: [{ file: "row.rb", line: 7, token: "size" }],
    declarations: [{ file: "row.rb", line: 4, token: "size" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial row.rb:4:7"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["row.rb:4:7"],
      kinds: ["function"],
      references: ["complete row.rb:4:7 row.rb:7:18"],
      safe: [false],
      calls: [],
    },
  },
  "a Ruby keyword": {
    why: "The key in the call names the parameter of the method.",
    files: { "area.rb": "def area(width:, height: 2) = width * height\n\nputs area(width: 3)\n" },
    uses: [{ file: "area.rb", line: 3, token: "width" }],
    declarations: [],
    typescript: { gotos: ["not_found"], kinds: ["not_found"], references: [], safe: [], calls: [] },
    rust: { gotos: ["area.rb:1:10"], kinds: ["variable"], references: [], safe: [], calls: [] },
  },
  "unquoted Terraform labels": {
    why: "An identifier can stand for a block label without quotes.",
    files: {
      "main.tf":
        'resource terraform_data main {}\nvariable size {}\noutput "both" { value = [terraform_data.main.id, var.size] }\n',
    },
    uses: [
      { file: "main.tf", line: 3, token: "main" },
      { file: "main.tf", line: 3, token: "size" },
    ],
    declarations: [
      { file: "main.tf", line: 1, token: "main" },
      { file: "main.tf", line: 2, token: "size" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["not_found", "not_found"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["main.tf:1:25", "main.tf:2:10"],
      kinds: ["resource", "variable"],
      references: ["complete main.tf:1:25 main.tf:3:41", "complete main.tf:2:10 main.tf:3:54"],
      safe: [false, true],
      calls: [],
    },
  },
  "a variable of a Terraform loop": {
    why: "A variable of `for` or `dynamic` has one place that declares it, and its uses stand in the block behind it.",
    files: {
      "main.tf":
        'locals {\n  ids = [for zone in ["a"] : zone]\n}\n\nresource "box" "main" {\n  dynamic "part" {\n    for_each = [1]\n    content {\n      size = part.value\n    }\n  }\n}\n',
    },
    uses: [
      { file: "main.tf", line: 2, token: "zone" },
      { file: "main.tf", line: 9, token: "part" },
    ],
    declarations: [],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: [],
      safe: [],
      calls: [],
    },
    rust: {
      gotos: ["main.tf:2:14", "main.tf:6:12"],
      kinds: ["variable", "variable"],
      references: [],
      safe: [],
      calls: [],
    },
  },
  "a Terraform data source in a check": {
    why: "Only the check sees it, and there it comes before one of the module. No other one of the module can have its name.",
    files: {
      "main.tf":
        'data "http" "health" {}\n\ncheck "up" {\n  data "http" "status" {}\n  assert {\n    condition = data.http.status.status_code == data.http.health.status_code\n  }\n}\n',
    },
    uses: [
      { file: "main.tf", line: 6, token: "status" },
      { file: "main.tf", line: 6, token: "health" },
    ],
    declarations: [{ file: "main.tf", line: 1, token: "health" }],
    typescript: {
      gotos: ["not_found", "main.tf:1:14"],
      kinds: ["not_found", "data"],
      references: ["complete main.tf:1:14 main.tf:6:59"],
      safe: [true],
      calls: [],
    },
    rust: {
      gotos: ["main.tf:4:16", "main.tf:1:14"],
      kinds: ["data", "data"],
      references: ["complete main.tf:1:14 main.tf:6:59"],
      safe: [true],
      calls: [],
    },
  },
  "a Terraform address that leads through a module": {
    why: "`module.net.box.main` in `import`, `moved` and `removed` names a resource of the module `net`.",
    files: {
      "main.tf": 'module "net" {\n  source = "./net"\n}\n\nimport {\n  to = module.net.box.main\n  id = "a"\n}\n',
      "net/main.tf": 'resource "box" "main" {}\n\noutput "box" {\n  value = 1\n}\n',
    },
    uses: [
      { file: "main.tf", line: 6, token: "main" },
      { file: "main.tf", line: 6, token: "box" },
    ],
    declarations: [
      { file: "net/main.tf", line: 1, token: "main" },
      { file: "net/main.tf", line: 3, token: "box" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial net/main.tf:1:17", "complete net/main.tf:3:9"],
      safe: [false, true],
      calls: [],
    },
    rust: {
      gotos: ["net/main.tf:1:17", "not_found"],
      kinds: ["resource", "not_found"],
      references: ["complete main.tf:6:23 net/main.tf:1:17", "complete net/main.tf:3:9"],
      safe: [false, true],
      calls: [],
    },
  },
  "a key of a Terraform module call": {
    why: "With `for_each`, the first name behind the call is a key, and the second one is an output. So nothing is open about the output that has the name of the key.",
    files: {
      "main.tf":
        'module "net" {\n  source   = "./net"\n  for_each = toset(["first"])\n}\n\noutput "all" {\n  value = module.net.first.id\n}\n',
      "net/main.tf": 'output "first" {\n  value = 1\n}\n\noutput "id" {\n  value = 2\n}\n',
    },
    uses: [
      { file: "main.tf", line: 7, token: "first" },
      { file: "main.tf", line: 7, token: "id" },
    ],
    declarations: [
      { file: "net/main.tf", line: 1, token: "first" },
      { file: "net/main.tf", line: 5, token: "id" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial net/main.tf:1:9", "partial net/main.tf:5:9"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["not_found", "net/main.tf:5:9"],
      kinds: ["not_found", "output"],
      references: ["complete net/main.tf:1:9", "complete main.tf:7:28 net/main.tf:5:9"],
      safe: [true, true],
      calls: [],
    },
  },
  "a path behind an output of Terraform": {
    why: "The index leads to an output, and what stands behind that is no output any more.",
    files: {
      "main.tf": 'module "net" {\n  source = "./net"\n}\n\noutput "all" {\n  value = module.net["settings"].id\n}\n',
      "net/main.tf": 'output "settings" {\n  value = 1\n}\n\noutput "id" {\n  value = 2\n}\n',
    },
    uses: [
      { file: "main.tf", line: 6, token: "settings" },
      { file: "main.tf", line: 6, token: "id" },
    ],
    declarations: [
      { file: "net/main.tf", line: 1, token: "settings" },
      { file: "net/main.tf", line: 5, token: "id" },
    ],
    typescript: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["partial net/main.tf:1:9", "partial net/main.tf:5:9"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["net/main.tf:1:9", "not_found"],
      kinds: ["output", "not_found"],
      references: ["complete main.tf:6:23 net/main.tf:1:9", "complete net/main.tf:5:9"],
      safe: [true, true],
      calls: [],
    },
  },
  "a word in a value of a Terraform variable": {
    why: "Only the keys of a file with values name a variable.",
    files: { "main.tf": 'variable "region" {}\n', "terraform.tfvars": 'place = "region"\n' },
    uses: [],
    declarations: [{ file: "main.tf", line: 1, token: "region" }],
    typescript: { gotos: [], kinds: [], references: ["partial main.tf:1:11"], safe: [false], calls: [] },
    rust: { gotos: [], kinds: [], references: ["complete main.tf:1:11"], safe: [true], calls: [] },
  },
  "a Terraform variable file with a mistake": {
    why: "Nobody knows which variables it sets, so it can set each of them.",
    files: { "main.tf": 'variable "region" {}\n', "terraform.tfvars": 'place = "eu\n' },
    uses: [],
    declarations: [{ file: "main.tf", line: 1, token: "region" }],
    typescript: { gotos: [], kinds: [], references: ["complete main.tf:1:11"], safe: [true], calls: [] },
    rust: { gotos: [], kinds: [], references: ["partial main.tf:1:11"], safe: [false], calls: [] },
  },
  "a Terraform path that only looks like a resource": {
    why: "`provider` names an alias of a provider, and `ignore_changes` attributes of the resource around it.",
    files: {
      "main.tf":
        'resource "box" "west" {}\n\nresource "thing" "main" {\n  provider = box.west\n  lifecycle {\n    ignore_changes = [box.west]\n  }\n}\n',
    },
    uses: [
      { file: "main.tf", line: 4, token: "west" },
      { file: "main.tf", line: 6, token: "west" },
    ],
    declarations: [{ file: "main.tf", line: 1, token: "west" }],
    typescript: {
      gotos: ["main.tf:1:17", "main.tf:1:17"],
      kinds: ["resource", "resource"],
      references: ["complete main.tf:1:17 main.tf:4:18 main.tf:6:27"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["not_found", "not_found"],
      kinds: ["not_found", "not_found"],
      references: ["complete main.tf:1:17"],
      safe: [false],
      calls: [],
    },
  },
  "an override file of Terraform": {
    why: "What `override.tf` says about a call replaces what the other file says, so the output is one of the other module.",
    files: {
      "main.tf": 'module "net" {\n  source = "./child"\n}\n\noutput "all" {\n  value = module.net.id\n}\n',
      "override.tf": 'module "net" {\n  source = "./other"\n}\n',
      "child/main.tf": 'output "id" {\n  value = 1\n}\n',
      "other/main.tf": 'output "id" {\n  value = 2\n}\n',
    },
    uses: [{ file: "main.tf", line: 6, token: "id" }],
    declarations: [
      { file: "child/main.tf", line: 1, token: "id" },
      { file: "other/main.tf", line: 1, token: "id" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial child/main.tf:1:9", "partial other/main.tf:1:9"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["other/main.tf:1:9"],
      kinds: ["output"],
      references: ["complete child/main.tf:1:9", "complete main.tf:6:22 other/main.tf:1:9"],
      safe: [true, true],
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
  "a C or C++ function that several files declare": {
    why: "The header only says that there is such a function. Each of its declarations is one of it, and its body says what it is.",
    files: {
      "size.h": "int size(int by);\n",
      "size.c": '#include "size.h"\n\nint size(int by) { return by; }\n',
      "main.c": '#include "size.h"\n\nint use(void) { return size(1); }\n',
    },
    uses: [{ file: "main.c", line: 3, token: "size" }],
    declarations: [
      { file: "size.h", line: 1, token: "size" },
      { file: "size.c", line: 3, token: "size" },
    ],
    typescript: {
      gotos: ["size.h:1:5"],
      kinds: ["function"],
      references: ["complete main.c:3:24 size.c:3:5 size.h:1:5", "complete main.c:3:24 size.c:3:5 size.h:1:5"],
      safe: [false, false],
      calls: ["main.c:use -> size.h:size @main.c:3:24"],
    },
    rust: {
      gotos: ["size.c:3:5"],
      kinds: ["function"],
      references: ["complete main.c:3:24 size.c:3:5 size.h:1:5", "complete main.c:3:24 size.c:3:5 size.h:1:5"],
      safe: [true, true],
      calls: ["main.c:use -> size.c:size @main.c:3:24"],
    },
  },
  "a member of a known C or C++ value": {
    why: "The written types say which class has the member, also through another name of the class.",
    files: {
      "node.hpp":
        "struct Parent { int check(int by) { return by; } };\n\nstruct Node : Parent {\n  using Base = Parent;\n  int check(int by) { return 0; }\n  int run() { return Base::check(1); }\n};\n",
    },
    uses: [{ file: "node.hpp", line: 6, token: "check" }],
    declarations: [
      { file: "node.hpp", line: 1, token: "check" },
      { file: "node.hpp", line: 5, token: "check" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial node.hpp:1:21", "partial node.hpp:5:7"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["node.hpp:1:21"],
      kinds: ["function"],
      references: ["complete node.hpp:1:21 node.hpp:6:28", "complete node.hpp:5:7"],
      safe: [true, true],
      calls: ["node.hpp:run -> node.hpp:check @node.hpp:6:28"],
    },
  },
  "a name behind a C++ using directive": {
    why: "The directive opens the namespace from its line on, up to the end of the block that it stands in.",
    files: {
      "kit.hpp": "namespace kit { inline int size() { return 1; } }\n",
      "main.cpp": '#include "kit.hpp"\n\nint use() { using namespace kit; return size(); }\n',
    },
    uses: [{ file: "main.cpp", line: 3, token: "size" }],
    declarations: [{ file: "kit.hpp", line: 1, token: "size" }],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial kit.hpp:1:28"],
      safe: [false],
      calls: [],
    },
    rust: {
      gotos: ["kit.hpp:1:28"],
      kinds: ["function"],
      references: ["complete kit.hpp:1:28 main.cpp:3:41"],
      safe: [true],
      calls: ["main.cpp:use -> kit.hpp:size @main.cpp:3:41"],
    },
  },
  "a C or C++ name beside a macro": {
    why: "The macro is no name of the class, and what it stands for has none either.",
    files: {
      "box.hpp":
        "#define API\n\nclass API Box;\nclass API Box { public: int size; };\nint use(Box &by) { return by.size; }\n",
    },
    uses: [
      { file: "box.hpp", line: 5, token: "Box" },
      { file: "box.hpp", line: 5, token: "size" },
    ],
    declarations: [
      { file: "box.hpp", line: 3, token: "Box" },
      { file: "box.hpp", line: 4, token: "Box" },
      { file: "box.hpp", line: 4, token: "size" },
    ],
    typescript: {
      gotos: ["box.hpp:4:11", "box.hpp:4:29"],
      kinds: ["class", "variable"],
      references: ["partial box.hpp:3:11", "partial box.hpp:4:11 box.hpp:5:9", "complete box.hpp:4:29 box.hpp:5:30"],
      safe: [false, false, true],
      calls: [],
    },
    rust: {
      gotos: ["box.hpp:4:11", "box.hpp:4:29"],
      kinds: ["class", "variable"],
      references: [
        "complete box.hpp:3:11 box.hpp:4:11 box.hpp:5:9",
        "complete box.hpp:3:11 box.hpp:4:11 box.hpp:5:9",
        "complete box.hpp:4:29 box.hpp:5:30",
      ],
      safe: [true, true, true],
      calls: [],
    },
  },
  "a C or C++ list that needs no doubt": {
    why: "Each use of the name leads to one declaration, so nothing is left that could belong to the list.",
    files: {
      "kit.hpp": "namespace kit { struct Box { enum Kind { Small }; Kind kind; }; }\n",
      "main.cpp": '#include "kit.hpp"\n\nkit::Box::Kind kind_of(const kit::Box &by) { return by.kind; }\n',
    },
    uses: [{ file: "main.cpp", line: 3, token: "Kind" }],
    declarations: [
      { file: "kit.hpp", line: 1, token: "Kind" },
      { file: "kit.hpp", line: 1, token: "kit" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial kit.hpp:1:35 kit.hpp:1:51", "complete kit.hpp:1:11 main.cpp:3:1 main.cpp:3:30"],
      safe: [false, false],
      calls: [],
    },
    rust: {
      gotos: ["kit.hpp:1:35"],
      kinds: ["type"],
      references: [
        "complete kit.hpp:1:35 kit.hpp:1:51 main.cpp:3:11",
        "complete kit.hpp:1:11 main.cpp:3:1 main.cpp:3:30",
      ],
      safe: [true, true],
      calls: [],
    },
  },
  "a C++ module that two files declare": {
    why: "Only the build says which file an import means, so nothing is certain about a name that comes from there.",
    files: {
      "a.cppm":
        "export module kit;\n\nexport int size() { return 1; }\nclass Box {\n  int own();\npublic:\n  int wide();\n};\nexport { int Box::own() { return 1; } }\n",
      "b.cppm": "export module kit;\n\nexport int size() { return 2; }\n",
      "main.cpp": "import kit;\n\nint use() { return size(); }\n",
    },
    uses: [{ file: "main.cpp", line: 3, token: "size" }],
    declarations: [
      { file: "a.cppm", line: 3, token: "size" },
      { file: "a.cppm", line: 5, token: "own" },
    ],
    typescript: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial a.cppm:3:12", "complete a.cppm:5:7 a.cppm:9:19"],
      safe: [false, true],
      calls: [],
    },
    rust: {
      gotos: ["not_found"],
      kinds: ["not_found"],
      references: ["partial a.cppm:3:12", "partial a.cppm:5:7 a.cppm:9:19"],
      safe: [false, false],
      calls: [],
    },
  },
  "a C or C++ name that each build has for itself": {
    why: "The usual build takes one of the two, which is likely and not certain.",
    files: {
      "main.c":
        "#ifdef KIT_OLD\nstatic int size(void) { return 1; }\n#else\nstatic int size(void) { return 2; }\n#endif\nint use(void) { return size(); }\n",
    },
    uses: [{ file: "main.c", line: 6, token: "size" }],
    declarations: [
      { file: "main.c", line: 2, token: "size" },
      { file: "main.c", line: 4, token: "size" },
    ],
    typescript: {
      gotos: ["main.c:2:12"],
      kinds: ["function"],
      references: ["complete main.c:2:12 main.c:4:12 main.c:6:24", "complete main.c:2:12 main.c:4:12 main.c:6:24"],
      safe: [true, true],
      calls: ["main.c:use -> main.c:size @main.c:6:24"],
    },
    rust: {
      gotos: ["main.c:4:12"],
      kinds: ["function"],
      references: ["partial main.c:2:12 main.c:4:12", "partial main.c:2:12 main.c:4:12"],
      safe: [false, false],
      calls: [],
    },
  },
});

export type EngineDifference = keyof typeof ENGINE_DIFFERENCES;
