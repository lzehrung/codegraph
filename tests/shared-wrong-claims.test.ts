import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  findReferences,
  goToDefinition,
  symbolId,
  type ProjectIndex,
  type SymbolDef,
} from "../src/index.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { requestAt, snapshotOf, warmBuildsWith, writeFiles, type Site } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const options = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" } as const;
afterEach(async () => {
  await roots.cleanup();
});

async function project(files: Record<string, string>) {
  const root = await roots.create("cg-shared-claims-");
  await writeFiles(root, files);
  return { root, index: await buildProjectIndex(root, options) };
}

/** `safe`, or the conflict and unsafe-site reasons of one rename. */
async function renaming(files: Record<string, string>, site: Site, names: readonly string[]) {
  const { root, index } = await project(files);
  const found = await goToDefinition(index, await requestAt(root, site));
  if (found.status !== "ok") throw new Error(found.reason);
  return verdictsOf(root, index, found.definition, names);
}

async function verdictsOf(root: string, index: ProjectIndex, definition: SymbolDef, names: readonly string[]) {
  const snapshot = await snapshotOf(root, index);
  const answers: Record<string, string> = {};
  for (const newName of names) {
    const preview = await previewRenameInSnapshot(snapshot, { root, handle: symbolId(definition), newName });
    const reasons = [...preview.conflicts, ...preview.unsafeSites].map((entry) => entry.reason);
    answers[newName] = preview.safe ? "safe" : [...new Set(reasons)].sort().join();
  }
  return answers;
}

async function referencesAt(root: string, index: ProjectIndex, site: Site) {
  const refs = await findReferences(index, await requestAt(root, site));
  if (refs.status !== "ok") throw new Error(refs.reason);
  return refs;
}

async function coverageOf(files: Record<string, string>, site: Site) {
  const { root, index } = await project(files);
  return (await referencesAt(root, index, site)).referenceCoverage.state;
}

describe("a new name that the language keeps or another declaration takes", () => {
  const ts = [
    "export function load() { return 1; }",
    "export function run() { const read = 2; return load() + read; }",
    "export function other() { const spare = 3; return spare; }",
    "export class Repo { save() { return 1; } }",
    "export function use(repo: Repo) { let total = 0; total += Math.round(load()); return total + repo.save(); }",
    "",
  ].join("\n");

  it("refuses a reserved word, a nearer declaration and a capture in TypeScript", async () => {
    const files = { "main.ts": ts };
    const load = { file: "main.ts", line: 1, token: "load" };
    // `spare` is declared in another function and `delete` names a member fine, so both stay safe.
    expect(await renaming(files, load, ["delete", "read", "spare"])).toEqual({
      delete: "invalid_identifier",
      read: "shadowing",
      spare: "safe",
    });
    expect(await renaming(files, { file: "main.ts", line: 4, token: "save" }, ["delete", "then"])).toEqual({
      delete: "safe",
      then: "invalid_identifier",
    });
    // Every class has a static `prototype` already.
    const cart = { "main.ts": "export class Cart { static cost = 3; static read() { return this.cost; } }\n" };
    expect(await renaming(cart, { file: "main.ts", line: 1, token: "cost" }, ["prototype", "price"])).toEqual({
      prototype: "invalid_identifier",
      price: "safe",
    });
    // A function may take the name of a local in its own body, unless it calls itself there.
    const own = {
      "main.ts":
        "export function load() { const read = 1; return read; }\nexport function walk() { const step = walk; }\n",
    };
    expect(await renaming(own, { file: "main.ts", line: 1, token: "load" }, ["read"])).toEqual({ read: "safe" });
    expect(await renaming(own, { file: "main.ts", line: 2, token: "walk" }, ["step"])).toEqual({ step: "shadowing" });
    // The renamed local would take over the call of the global `Math`.
    expect(await renaming(files, { file: "main.ts", line: 5, token: "total" }, ["Math", "sum"])).toEqual({
      Math: "shadowing",
      sum: "safe",
    });
  });

  it("reads PHP function names without case", async () => {
    const files = {
      "main.php": [
        "<?php",
        "function load() { return 1; }",
        "function fetch() { return 2; }",
        "class Repo { private $size = 1; function save() { return $this->size; } }",
        "$repo = new Repo();",
        "echo load() . fetch() . $repo->save();",
        "",
      ].join("\n"),
    };
    expect(await renaming(files, { file: "main.php", line: 2, token: "load" }, ["FETCH", "list", "read"])).toEqual({
      FETCH: byEngine("a PHP variable", "shadowing", "name_collision"),
      list: "invalid_identifier",
      read: "safe",
    });
    // A method may take a keyword, and a property is no method.
    expect(await renaming(files, { file: "main.php", line: 4, token: "save" }, ["list", "size", "__call"])).toEqual({
      list: byEngine("a PHP call at the top of a file", "safe", "unaccounted_occurrence"),
      size: byEngine("a PHP call at the top of a file", "safe", "unaccounted_occurrence"),
      __call: byEngine(
        "a PHP call at the top of a file",
        "invalid_identifier",
        "invalid_identifier,unaccounted_occurrence",
      ),
    });
  });

  it("refuses names that Go and Python give a meaning", async () => {
    const go = {
      "go.mod": "module example.test/a\n\ngo 1.22\n",
      "a.go": "package a\n\nfunc Load() int { return 1 }\n\ntype Store struct{}\n\nfunc (Store) run() {}\n",
    };
    expect(await renaming(go, { file: "a.go", line: 3, token: "Load" }, ["init", "Read"])).toEqual({
      init: "invalid_identifier",
      Read: "safe",
    });
    // Only a function called `init` runs by itself.
    expect(await renaming(go, { file: "a.go", line: 7, token: "run" }, ["init"])).toEqual({ init: "safe" });
    const python = { "a.py": "def load():\n    return 1\n\n\ndef show():\n    print(load())\n" };
    expect(await renaming(python, { file: "a.py", line: 1, token: "load" }, ["__add__", "print", "read"])).toEqual({
      __add__: "invalid_identifier",
      print: "shadowing",
      read: "safe",
    });
  });

  it.each([
    [
      "Go",
      "val_test.go",
      "val.go",
      'package demo\nimport "testing"\nfunc OLD(t *testing.T) { LOCAL := 1; _ = LOCAL }\nfunc HELPER(t *testing.T) {}\n',
      "TestVal",
      "TestValue",
      "TestLocal",
    ],
    [
      "pytest function",
      "val_test.py",
      "val.py",
      "def OLD():\n    LOCAL = 1\n    assert LOCAL\n\ndef HELPER():\n    pass\n",
      "testVal",
      "testValue",
      "testLocal",
    ],
    [
      "pytest class",
      "test_val.py",
      "val.py",
      "class OLD:\n    def test_val(self):\n        LOCAL = 1\n        assert LOCAL\n\nclass HELPER:\n    pass\n",
      "TestVal",
      "TestValue",
      "TestLocal",
    ],
    [
      "unittest method",
      "testval.py",
      "val.py",
      "class ValTests:\n    def OLD(self):\n        LOCAL = 1\n        assert LOCAL\n\n    def HELPER(self):\n        pass\n",
      "test_val",
      "test_value",
      "test_local",
    ],
    [
      "Minitest",
      "test/val_test.rb",
      "val.rb",
      "class ValTest\n  def OLD\n    LOCAL = 1\n    raise unless LOCAL\n  end\n  def HELPER; end\nend\n",
      "test_val",
      "test_value",
      "test_local",
    ],
    [
      "test-unit",
      "test_val.rb",
      "test-val.rb",
      "class ValTest\n  def OLD\n    LOCAL = 1\n    raise unless LOCAL\n  end\n  def HELPER; end\nend\n",
      "testVal",
      "testValue",
      "testLocal",
    ],
    [
      "PHPUnit",
      "tests/ValTest.php",
      "Val.php",
      "<?php\nclass ValTest extends \\PHPUnit\\Framework\\TestCase {\n  public function OLD(): void {}\n  public function HELPER(): void {}\n}\n",
      "testVal",
      "testValue",
      "$testLocal",
      "<?php\n$run = function () {\n  LOCAL = 1;\n  LOCAL += 2;\n  echo LOCAL;\n};\n",
    ],
    [
      "XCTest",
      "Tests/Val.swift",
      "Val.swift",
      "class ValTests {\n    func OLD() { let LOCAL = 1; _ = LOCAL }\n    func HELPER() {}\n}\n",
      "testVal",
      "testValue",
      "testLocal",
    ],
  ])(
    "keeps %s declaration renames on the same side of test discovery",
    async (runner, file, ordinary, template, old, inside, local, localTemplate?: string) => {
      useTypeScriptEngine("an override in Ruby", /Minitest/);
      const lineOf = (marker: string, text = template) =>
        text.split("\n").findIndex((line) => line.includes(marker)) + 1;
      const source = template
        .replaceAll("OLD", old)
        .replaceAll("HELPER", "helper")
        .replaceAll("LOCAL", () => local);
      const files = { [file]: source };
      const target = { file, line: lineOf("OLD"), token: old };
      expect(await renaming(files, target, ["other", inside])).toEqual({
        other: "invalid_identifier",
        [inside]: "safe",
      });
      expect(await renaming(files, { file, line: lineOf("HELPER"), token: "helper" }, [inside])).toEqual({
        [inside]: "invalid_identifier",
      });
      // PHPUnit can be given the file by its name, and the class is a test class there as well.
      const isStillTest = runner === "PHPUnit" && byEngine("an override in PHP", false, true);
      expect(await renaming({ [ordinary]: source }, { ...target, file: ordinary }, ["other"])).toEqual({
        other: isStillTest ? "invalid_identifier" : "safe",
      });
      const localSource = localTemplate?.replaceAll("LOCAL", () => local) ?? source;
      expect(
        await renaming({ [file]: localSource }, { file, line: lineOf("LOCAL", localTemplate), token: local }, [
          "other",
        ]),
      ).toEqual({ other: "safe" });
    },
  );

  it.each([
    ["Test", "t *testing.T", "TestValue", "Testé"],
    ["BenchmarkCount", "b *testing.B", "BenchmarkValue", "Benchmarkmore"],
    ["Fuzz_Value", "f *testing.F", "FuzzValue", "Fuzzmore"],
    ["Example", "", "ExampleValue", "Examplemore"],
    ["TestMain", "m *testing.M", "TestMainOther", "MainTest"],
  ])("distinguishes Go's discovery role for %s", async (name, parameter, neighbor, outside) => {
    const file = "a_test.go";
    const body = name === "Example" ? " {\n\t// Output:\n}" : " {}";
    const imports = parameter ? 'import "testing"\n' : "\n";
    const files = { [file]: `package a\n${imports}func ${name}(${parameter})${body}\n` };
    expect(await renaming(files, { file, line: 3, token: name }, [neighbor, outside])).toEqual({
      [neighbor]: name === "TestMain" ? "invalid_identifier" : "safe",
      [outside]: "invalid_identifier",
    });
  });

  it("leaves Go methods and variables of a test file out of test discovery", async () => {
    const file = "a_test.go";
    const source = [
      "package a",
      "",
      "type Suite struct{}",
      "",
      "func (Suite) TestMethod() {}",
      "",
      "var TestCount = 1",
      "",
      "func Test\u00c9clair() {}",
      "",
    ].join("\n");
    const go = { "go.mod": "module example.test/a\n\ngo 1.22\n", [file]: source };
    expect(await renaming(go, { file, line: 7, token: "TestCount" }, ["Count"])).toEqual({ Count: "safe" });
    // An upper-case letter outside ASCII also ends the prefix.
    expect(await renaming(go, { file, line: 9, token: "Test\u00c9clair" }, ["CheckEclair", "TestEclair"])).toEqual({
      CheckEclair: "invalid_identifier",
      TestEclair: "safe",
    });
    const { root, index } = await project(go);
    const method = index.byFile
      .get(fileIdentityKey(path.join(root, file)))
      ?.locals.find(({ localName }) => localName === "TestMethod");
    if (!method) throw new Error("missing method");
    const [verdict] = Object.values(await verdictsOf(root, index, method, ["checkMethod"]));
    expect(verdict).not.toContain("invalid_identifier");
  });

  it.each(warmBuildsWith(options))("follows a test name through edits like a cold build: $name", async (warm) => {
    const root = await roots.create("cg-shared-claims-tests-");
    const site = { file: "a_test.go", line: 5 };
    const answersOf = async (index: ProjectIndex, token: string) => {
      const found = await goToDefinition(index, await requestAt(root, { ...site, token }));
      if (found.status !== "ok") throw new Error(found.reason);
      return verdictsOf(root, index, found.definition, ["CheckVal", "TestValue"]);
    };
    const inTest = { CheckVal: "invalid_identifier", TestValue: "safe" };
    const inHelper = { CheckVal: "safe", TestValue: "invalid_identifier" };
    for (const [name, expected] of [
      ["TestVal", inTest],
      ["Testval", inHelper],
      ["TestVal", inTest],
    ] as const) {
      const source = `package a\n\nimport "testing"\n\nfunc ${name}(t *testing.T) {}\n`;
      await writeFiles(root, { "go.mod": "module example.test/a\n\ngo 1.22\n", [site.file]: source });
      expect(await answersOf(await buildProjectIndex(root, options), name)).toEqual(expected);
      expect(await answersOf(await warm.build(root, { timings: {} }), name)).toEqual(expected);
      // Reopened without an edit, the answers come from the cache alone.
      expect(await answersOf(await warm.build(root, { timings: {} }), name)).toEqual(expected);
    }
  });

  it.each(["setUp", "tearDown", "runTest", "tearDownClass", "asyncSetUp", "asyncTearDown"])(
    "preserves unittest's %s hook",
    async (name) => {
      const file = "test_val.py";
      const files = { [file]: `class ValTests:\n    def ${name}(self): pass\n    def helper(self): pass\n` };
      expect(await renaming(files, { file, line: 2, token: name }, ["prepare"])).toEqual({
        prepare: "invalid_identifier",
      });
      expect(await renaming(files, { file, line: 3, token: "helper" }, ["setUpClass"])).toEqual({
        setUpClass: "invalid_identifier",
      });
    },
  );

  it("leaves a nested Python helper and module variable out of test discovery", async () => {
    const file = "test_val.py";
    const files = { [file]: "test_count = 1\n\ndef wrapper():\n    def test_helper(): pass\n    test_helper()\n" };
    expect(await renaming(files, { file, line: 1, token: "test_count" }, ["count"])).toEqual({ count: "safe" });
    expect(await renaming(files, { file, line: 4, token: "test_helper" }, ["nested"])).toEqual({ nested: "safe" });
  });

  it("preserves module-level unittest fixtures in test modules only", async () => {
    const file = "testval.py";
    const files = { [file]: "def setUpModule(): pass\n\ndef prepare(): pass\n" };
    expect(await renaming(files, { file, line: 1, token: "setUpModule" }, ["tearDownModule"])).toEqual({
      tearDownModule: "invalid_identifier",
    });
    expect(await renaming(files, { file, line: 3, token: "prepare" }, ["tearDownModule"])).toEqual({
      tearDownModule: "invalid_identifier",
    });
    expect(
      await renaming({ "val.py": files[file] }, { file: "val.py", line: 1, token: "setUpModule" }, ["prepareModule"]),
    ).toEqual({ prepareModule: "safe" });
  });

  it("refuses an unexported Go name that another package reads", async () => {
    const go = {
      "go.mod": "module example.test/a\n\ngo 1.22\n",
      "lib/lib.go": "package lib\n\nfunc Load() int { return 1 }\n\nfunc Use() int { return 2 }\n",
      "lib/peer.go": "package lib\n\nfunc taken() {}\n",
      "main.go": 'package main\n\nimport "example.test/a/lib"\n\nfunc main() { println(lib.Load()) }\n',
    };
    expect(await renaming(go, { file: "lib/lib.go", line: 3, token: "Load" }, ["fetch", "Fetch"])).toEqual({
      fetch: "invalid_identifier",
      Fetch: "safe",
    });
    // Only the package itself uses `Use`; a sibling file of the package already declares `taken`.
    expect(await renaming(go, { file: "lib/lib.go", line: 5, token: "Use" }, ["read", "taken"])).toEqual({
      read: "safe",
      taken: "name_collision",
    });
  });

  it("counts a function's parameters and body as one scope", async () => {
    const go = {
      "go.mod": "module example.test/a\n\ngo 1.22\n",
      "a.go": [
        "package a",
        "",
        "func f(user int, idle string) int {",
        "\tn := user",
        "\tif n > 0 {",
        "\t\tvalue := 1",
        "\t\treturn value",
        "\t}",
        "\treturn n",
        "}",
        "",
      ].join("\n"),
    };
    // `n := n` does not compile, and the inner block uses neither name.
    expect(await renaming(go, { file: "a.go", line: 3, token: "user" }, ["n", "value"])).toEqual({
      n: "shadowing",
      value: "safe",
    });
    expect(await renaming(go, { file: "a.go", line: 4, token: "n" }, ["idle", "value"])).toEqual({
      idle: "shadowing",
      value: "safe",
    });
  });

  it("keeps a reserved word from a parameter that declares a field, and lets a field have it", async () => {
    const source = [
      "export class Repo {",
      "  size = 1;",
      "  constructor(private path: string) {}",
      "  get() { return this.path + this.size; }",
      "}",
      "",
    ].join("\n");
    const names = ["class", "store"];
    expect(await renaming({ "a.ts": source }, { file: "a.ts", line: 3, token: "path" }, names)).toEqual({
      class: "invalid_identifier",
      store: "safe",
    });
    expect(await renaming({ "a.ts": source }, { file: "a.ts", line: 2, token: "size" }, names)).toEqual({
      class: "safe",
      store: "safe",
    });
  });

  it.each([
    [
      "a TypeScript method and its fields",
      "a.ts",
      "export class Repo {\n  save() { return this.path + this.size; }\n  size = 1;\n  constructor(private path: string) {}\n}\nexport class Other { width = 1; }\n",
      { line: 2, token: "save" },
    ],
    [
      "a JavaScript method and its assigned fields",
      "a.js",
      "export class Repo {\n  save() { return 1; }\n  constructor(path, size) { this.path = path; this.size = size; }\n}\nexport class Other { constructor() { this.width = 1; } }\n",
      { line: 2, token: "save" },
    ],
    [
      "a Python method and its attributes",
      "a.py",
      "class Repo:\n    def save(self):\n        return 1\n\n    def __init__(self, path):\n        self.path = path\n        self.size = 1\n\n\nclass Other:\n    def __init__(self):\n        self.width = 1\n",
      { line: 2, token: "save" },
    ],
    [
      "a C field and its neighbours",
      "a.c",
      "struct Repo {\n  int save;\n  int path;\n  int size;\n};\nstruct Other { int width; };\n",
      { line: 2, token: "save" },
    ],
  ])("refuses for %s the name of a member of the same type only", async (_form, file, source, site) => {
    expect(await renaming({ [file]: source }, { file, ...site }, ["path", "size", "width"])).toEqual({
      path: "name_collision",
      size: "name_collision",
      width: "safe",
    });
  });
});

describe("a string that equals a member's name", () => {
  const python = {
    "a.py": [
      "class Store:",
      "    def save(self):",
      "        return 1",
      "",
      "    def load(self):",
      "        return 2",
      "",
      "",
      "def run(store):",
      '    return getattr(store, "save")()',
      "",
      "",
      'print("load the store", run(Store()), Store().save(), Store().load())',
      "",
    ].join("\n"),
  };

  it("makes that member's rename unsafe, and no other", async () => {
    expect(await renaming(python, { file: "a.py", line: 2, token: "save" }, ["keep"])).toEqual({
      keep: "unaccounted_occurrence",
    });
    // The text only contains `load`, and the module function `run` is no member.
    expect(await renaming(python, { file: "a.py", line: 5, token: "load" }, ["keep"])).toEqual({ keep: "safe" });
    expect(await coverageOf(python, { file: "a.py", line: 2, token: "save" })).toBe("complete");
  });

  it("does not read strings where no code finds a member by its name", async () => {
    const rust =
      'struct Store { save: u8 }\nfn main() { let s = Store { save: 1 }; println!("{} {}", "save", s.save); }\n';
    const answers = await renaming({ "main.rs": rust }, { file: "main.rs", line: 1, token: "save" }, ["keep"]);
    expect(answers["keep"]).not.toContain("unaccounted_occurrence");
    const c = 'struct store { int save; };\nint run(struct store *s) { puts("save"); return s->save; }\n';
    expect(await renaming({ "main.c": c }, { file: "main.c", line: 1, token: "save" }, ["keep"])).toEqual({
      keep: "safe",
    });
    const cpp = 'struct Store { int save() { return 1; } };\nint run(Store s) { puts("save"); return s.save(); }\n';
    expect(await renaming({ "main.cpp": cpp }, { file: "main.cpp", line: 1, token: "save" }, ["keep"])).toEqual({
      keep: "safe",
    });
  });

  it("reads a Go template field", async () => {
    const go = {
      "go.mod": "module example.test/a\n\ngo 1.22\n",
      "a.go": [
        "package a",
        "",
        "type Page struct{}",
        "",
        'func (Page) Title() string { return "page" }',
        'func (Page) Body() string  { return "Body text" }',
        "",
        'const view = "<h1>{{ .Title }}</h1>"',
        "",
      ].join("\n"),
    };
    expect(await renaming(go, { file: "a.go", line: 5, token: "Title" }, ["Head"])).toEqual({
      Head: "ambiguous_target,unaccounted_occurrence",
    });
    expect(await renaming(go, { file: "a.go", line: 6, token: "Body" }, ["Text"])).toEqual({
      Text: "ambiguous_target",
    });
  });
});

describe("a label that can name a parameter", () => {
  it.each([
    [
      "Python",
      "a.py",
      "def area(width, height):\n    return width * height\n\n\nprint(area(width=2, height=3))\n",
      { line: 1, token: "width" },
    ],
    [
      "PHP",
      "a.php",
      "<?php\nfunction area($width, $height) { return $width * $height; }\necho area(width: 2, height: 3);\n",
      { line: 2, token: "width" },
    ],
    [
      "Ruby",
      "a.rb",
      "def area(width:, height:)\n  width * height\nend\nputs area(width: 2, height: 3)\n",
      {
        line: 1,
        token: "width",
      },
    ],
    [
      "Swift",
      "a.swift",
      "func area(width: Int, height: Int) -> Int { width * height }\nprint(area(width: 2, height: 3))\n",
      { line: 1, token: "width" },
    ],
    [
      "Kotlin",
      "a.kt",
      "fun area(width: Int, height: Int): Int = width * height\nval size = area(width = 2, height = 3)\n",
      { line: 1, token: "width" },
    ],
  ])(
    "leaves a %s parameter partial at its label only in a call of its function",
    async (language, file, source, site) => {
      useTypeScriptEngine("a Ruby keyword", /Ruby/);
      const { root, index } = await project({ [file]: source });
      const answer = await referencesAt(root, index, { file, ...site });
      const { state, unaccountedOccurrence } = answer.referenceCoverage;
      const called = source.indexOf("width", source.lastIndexOf("area("));
      const isFollowed =
        language === "Python" ||
        (language === "PHP" && byEngine("an argument that PHP passes by name", false, true)) ||
        (language === "Kotlin" && byEngine("a Java or Kotlin call among overloads", false, true));
      if (isFollowed) {
        expect(state).toBe("complete");
        expect(answer.references.map((reference) => reference.range.start.index)).toContain(called);
      } else {
        expect([state, unaccountedOccurrence?.range.start.index]).toEqual(["partial", called]);
      }
      const start = source.lastIndexOf("area(");
      const other = `${source.slice(0, start)}volume${source.slice(start + "area".length)}`;
      expect(await coverageOf({ [file]: other }, { file, ...site })).toBe("complete");
    },
  );

  it("stays complete for a label in a call of another name", async () => {
    const files = {
      "a.py": [
        "def area(width):",
        "    return width",
        "",
        "",
        "class Box:",
        "    width = 1",
        "",
        "",
        'print(area(1), Box().width, dict(width=4), "{width}".format(width=5))',
        "",
      ].join("\n"),
    };
    expect(await coverageOf(files, { file: "a.py", line: 1, token: "width" })).toBe("complete");
  });

  it("reads a constructor's label under the name of its type and in a subclass", async () => {
    const box = "class Box:\n    def __init__(self, width=0):\n        self.size = width\n";
    const target = { file: "box.py", line: 2, token: "width" };
    const direct = "from box import Box\n\nprint(Box(width=3))\n";
    expect(await coverageOf({ "box.py": box, "use.py": direct }, target)).toBe("complete");
    const subclass =
      "from box import Box\n\n\nclass Frame(Box):\n    def __init__(self):\n        super().__init__(width=3)\n";
    expect(await coverageOf({ "box.py": box, "use.py": subclass }, target)).toBe("complete");
    const ruby = {
      "box.rb": "class Box\n  def initialize(width:)\n    @size = width\n  end\nend\n",
      "use.rb": "require_relative 'box'\nputs Box.new(width: 3)\n",
    };
    const width = byEngine("a Ruby keyword", "partial", "complete");
    expect(await coverageOf(ruby, { file: "box.rb", line: 2, token: "width" })).toBe(width);
  });
});

describe("a component's markup", () => {
  const helpers = { "helpers.ts": "export function format(value: number) {\n  return value;\n}\n" };
  const script = '<script setup lang="ts">\nimport { format } from "./helpers";\nconst total = 1;\n</script>\n';
  const target = { file: "helpers.ts", line: 1, token: "format" };

  it.each([
    ["an interpolation", "App.vue", "<template>\n  <p>{{ format(total) }}</p>\n</template>\n"],
    ["a bound attribute", "App.vue", '<template>\n  <p :title="format(total)">x</p>\n</template>\n'],
    ["an event", "App.vue", '<template>\n  <p @click="format">x</p>\n</template>\n'],
    ["a style binding", "App.vue", "<style>\np { width: v-bind(format); }\n</style>\n"],
    ["a Svelte brace", "App.svelte", "<p>{format(total)}</p>\n"],
    ["a Svelte handler", "App.svelte", "<p on:click={() => format(1)}>x</p>\n"],
    ["a Svelte action", "App.svelte", "<p use:format>x</p>\n"],
    ["a Svelte action with a value", "App.svelte", "<p title='x' use:format={total}>x</p>\n"],
    ["a Svelte transition with a value", "App.svelte", "<p transition:format={{ total }}>x</p>\n"],
    ["the name of a bound attribute", "App.vue", "<template>\n  <p :[all.format]='1'>x</p>\n</template>\n"],
  ])("leaves a list partial for a use in %s", async (_label, file, markup) => {
    expect(await coverageOf({ ...helpers, [file]: script + markup }, target)).toBe("partial");
  });

  it("keeps a list complete for words in the text of a page", async () => {
    const files = {
      ...helpers,
      "App.vue": `${script}<template>\n  <!-- {{ format(total) }} -->\n  <p title="format">format the {{ total }}</p>\n  <Card aria-format="x" @click.format="total" />\n</template>\n`,
      "App.svelte": `${script}<!-- {format} -->\n<p title="format">format the {total}</p>\n`,
    };
    expect(await coverageOf(files, target)).toBe("complete");
  });

  it.each([
    ["App.svelte", "<p title={state}>{state} {row.name}</p>{#each [1] as state}<i>{state}</i>{/each}\n"],
    ["App.svelte", "<Card onclose={() => close()} {state} />\n"],
    ["App.vue", '<template><p :title="state">{{ state }}</p></template>\n'],
    ["App.vue", '<template><Card :state="1" @close="state" /></template>\n'],
  ])("says nothing about a function of another module that a name in %s is spelled like: %s", async (file, markup) => {
    const setup = file.endsWith("vue") ? " setup" : "";
    const files = {
      "state.ts": "export function state() {\n  return 1;\n}\n",
      [file]: `<script${setup} lang="ts">\nimport Card from "kit";\nlet state = 0;\nconsole.log(state, Card);\n</script>\n${markup}`,
    };
    const site = { file: "state.ts", line: 1, token: "state" };
    expect(await coverageOf(files, site)).toBe("complete");
    expect(await renaming(files, site, ["fresh"])).toEqual({ fresh: "safe" });
  });

  it.each([
    ["in quotes", "App.svelte", '<p on:click={() => panel["save"]()}>x</p>\n'],
    ["in the quotes of a question", "App.svelte", "<p>{'save' in panel}</p>\n"],
    ["in the quotes of an argument", "App.svelte", "<p>{pick(panel, `save`)}</p>\n"],
    ["in quotes", "App.vue", "<template><p @click=\"panel['save']()\">{{ panel['save'] }}</p></template>\n"],
    ["behind a comment", "App.svelte", "<p>{panel./* now */ save()}</p>\n"],
    ["on the line behind a comment", "App.svelte", "<p>{panel // now\n  .save()}</p>\n"],
  ])("leaves a member open for its name %s in %s: %s", async (_label, file, markup) => {
    const script = "class Panel {\n  save() {}\n}\nconst panel = new Panel();\nconst pick = (all, key) => all[key];\n";
    const setup = file.endsWith("vue") ? " setup" : "";
    const files = { [file]: `<script${setup}>\n${script}</script>\n${markup}` };
    const site = { file, line: 3, token: "save" };
    expect(await coverageOf(files, site)).toBe("partial");
    expect(await renaming(files, site, ["fresh"])).toEqual({ fresh: "unaccounted_occurrence" });
  });

  it.each([
    ["a period in a comment", "App.svelte", "<p on:click={() => {\n  // All set.\n  isOpen();\n}}>x</p>\n", "partial"],
    [
      "a period in a comment",
      "App.vue",
      '<template><p @click="\n  // All set.\n  isOpen();\n">x</p></template>\n',
      "partial",
    ],
    ["a brace in quotes", "App.svelte", "<b>{'}'}</b><i>{isOpen()}</i>\n", "partial"],
    ["the colon of a short binding", "App.vue", "<template><Card :is-open /></template>\n", "partial"],
    ["no colon, or in front of a value", "App.vue", '<template><Card is-open :is-open="1" /></template>\n', "complete"],
  ])("reads a variable behind %s in %s: %s", async (_label, file, markup, state) => {
    const setup = file.endsWith("vue") ? " setup" : "";
    const script = 'import Card from "kit";\nconst isOpen = () => Card;\n';
    const files = { [file]: `<script${setup} lang="ts">\n${script}</script>\n${markup}` };
    const site = { file, line: 3, token: "isOpen" };
    expect(await coverageOf(files, site)).toBe(state);
    const answer = state === "complete" ? "safe" : "unaccounted_occurrence";
    expect(await renaming(files, site, ["fresh"])).toEqual({ fresh: answer });
  });

  it("reads the directive that Vue names after a variable", async () => {
    const script = "<script setup>\nconst vFocus = {};\nconst vIdle = {};\nconst focusTrap = {};\n</script>\n";
    const files = { "App.vue": `${script}<template>\n  <input v-focus />v-idle <p title="v-idle" />\n</template>\n` };
    expect(await coverageOf(files, { file: "App.vue", line: 2, token: "vFocus" })).toBe("partial");
    expect(await coverageOf(files, { file: "App.vue", line: 3, token: "vIdle" })).toBe("complete");
    expect(await coverageOf(files, { file: "App.vue", line: 4, token: "focusTrap" })).toBe("complete");
    const options = {
      "focus.ts": "export const focus = {};\n",
      "App.vue":
        '<script>\nimport { focus } from "./focus";\nexport default { directives: { focus } };\n</script>\n<template><input v-focus /></template>\n',
    };
    expect(await coverageOf(options, { file: "focus.ts", line: 1, token: "focus" })).toBe("partial");
    const names = await renaming(files, { file: "App.vue", line: 2, token: "vFocus" }, ["vCaret"]);
    expect(names).toEqual({ vCaret: "unaccounted_occurrence" });
  });

  it.each([
    ["calls it", "effect", "<button on:click={() => $effect()}>Run</button>"],
    ["calls a method of its value", "state", "<p>{$state.id()}</p>"],
    ["calls a method that a rune has too", "state", "<p>{$state.snapshot()}</p>"],
    ["passes it something", "derived", '<p>{$derived(" Hello ")}</p>'],
    ["reads it", "state", "<p>{$state.title}</p>"],
  ])("reads a Svelte store with the name of a rune where the markup %s", async (_label, name, markup) => {
    const store = `import { writable } from "svelte/store";\nexport const ${name} = writable({});\n`;
    const files = {
      "stores.ts": store,
      "Imported.svelte": `<script lang="ts">\nimport { ${name} } from "./stores";\n</script>\n${markup}\n`,
      "Own.svelte": `<script lang="ts">\n${store.replace("export ", "")}</script>\n${markup}\n`,
    };
    for (const site of [
      { file: "stores.ts", line: 2, token: name },
      { file: "Own.svelte", line: 3, token: name },
    ]) {
      expect(await coverageOf(files, site), site.file).toBe("partial");
      expect(await renaming(files, site, ["fresh"]), site.file).toEqual({ fresh: "unaccounted_occurrence" });
    }
  });

  it("reads a component tag in either spelling", async () => {
    const files = {
      "card.ts": "export const MyCard = { name: 'card' };\n",
      "App.vue":
        '<script setup>\nimport { MyCard } from "./card";\n</script>\n<template>\n  <my-card />\n</template>\n',
    };
    const site = { file: "card.ts", line: 1, token: "MyCard" };
    expect(await coverageOf(files, site)).toBe("partial");
    // A brace in the text of a page is none of code.
    const braces = files["App.vue"].replace("<my-card />", "<b>{</b><my-card /><b>}</b>");
    expect(await coverageOf({ ...files, "App.vue": braces }, site)).toBe("partial");
  });
});

describe("a value that a package gives back", () => {
  const app = "export class App {\n  start() { return 1; }\n}\n";

  it.each([
    ["a property of it", 'import { ctx } from "outside";\nctx.app.start();\n'],
    ["a name of it", 'import { current } from "outside";\ncurrent.start();\n'],
    ["a property taken apart", 'const { ctx: { app } } = require("outside");\napp.start();\n'],
    ["an instance", 'import { Box } from "outside";\nnew Box().app.start();\n'],
    [
      "a subclass",
      'import { Page } from "outside";\nexport class Home extends Page {\n  run() { return this.app.start(); }\n}\n',
    ],
  ])("can be one of the project, through %s", async (_way, use) => {
    const files = { "app.js": app, "use.js": use };
    const site = { file: "app.js", line: 2, token: "start" };
    expect(await coverageOf(files, site)).toBe("partial");
    expect(await renaming(files, site, ["launch"])).not.toEqual({ launch: "safe" });
  });

  it("can be one of the project behind a type of the package", async () => {
    const use = 'import type { Ctx } from "outside";\nexport const run = (ctx: Ctx) => ctx.app.start();\n';
    const files = { "app.ts": app, "use.ts": use };
    const answer = await renaming(files, { file: "app.ts", line: 2, token: "start" }, ["launch"]);
    expect(answer).not.toEqual({ launch: "safe" });
  });
});

describe("a page that takes a name from a module on the way", () => {
  const data = "export const name = 1;\nexport const other = 2;\n";
  const site = { file: "data.ts", line: 1, token: "name" };

  it.each([
    ["the name itself", "{ name }", 'export * from "./data";\n', "partial"],
    ["its alias", "{ title }", 'export { name as title } from "./data";\n', "partial"],
    [
      "the alias of an alias",
      "{ head }",
      'export { name as title } from "./data";\nexport { title as head } from "./index";\n',
      "partial",
    ],
    ["a default", "it", 'export { name as default } from "./data";\n', "partial"],
    ["the alias of another name", "{ title }", 'export { name, other as title } from "./data";\n', "complete"],
    ["another name", "{ other }", 'export { name as title, other } from "./data";\n', "complete"],
  ])("leaves its list open only for %s", async (_label, taken, index, expected) => {
    const files = {
      "data.ts": data,
      "index.ts": index,
      "Page.astro": `---\nimport ${taken} from "./index";\n---\n<h1>Home</h1>\n`,
    };
    expect(await coverageOf(files, site)).toBe(expected);
  });

  it("lets a rename keep the name that a clause gives", async () => {
    const files = (index: string, taken: string) => ({
      "data.ts": data,
      "index.ts": index,
      "Page.astro": `---\nimport { ${taken} } from "./index";\n---\n<h1>Home</h1>\n`,
    });
    const alias = files('export { name as title } from "./data";\n', "title");
    expect(await renaming(alias, site, ["fresh"])).toEqual({ fresh: "safe" });
    const direct = files('export * from "./data";\n', "name");
    expect(await renaming(direct, site, ["fresh"])).toEqual({ fresh: "unresolved_reference" });
  });
});

describe("files that share their names without an import", () => {
  it.each([
    ["Java", "java", "package app;\nclass %s {}\n", "package other;\nclass %s {}\n", "safe"],
    ["Kotlin", "kt", "package app\nclass %s\n", "package other\nclass %s\n", "safe"],
    // Another assembly may use a C# class, so its rename is never safe.
    ["C#", "cs", "namespace App;\nclass %s {}\n", "namespace Other;\nclass %s {}\n", "unresolved_reference"],
  ])("refuses a name of the same %s package, not of another", async (_language, extension, own, other, otherwise) => {
    const files = {
      [`app/Load.${extension}`]: own.replace("%s", "Load"),
      [`app/Taken.${extension}`]: own.replace("%s", "Taken"),
      [`other/Spare.${extension}`]: other.replace("%s", "Spare"),
    };
    const site = { file: `app/Load.${extension}`, line: 2, token: "Load" };
    const Taken = otherwise === "safe" ? "name_collision" : `name_collision,${otherwise}`;
    expect(await renaming(files, site, ["Taken", "Spare"])).toEqual({ Taken, Spare: otherwise });
  });

  it("refuses a name that another file of a Swift module declares", async () => {
    const files = { "Load.swift": "class Load {}\n", "Taken.swift": "class Taken {}\n" };
    const site = { file: "Load.swift", line: 1, token: "Load" };
    expect(await renaming(files, site, ["Taken", "Fresh"])).toEqual({ Taken: "name_collision", Fresh: "safe" });
  });
});

describe("a new name that a star export already gives to someone else", () => {
  const paint = "export function paint() { return 1; }\n";
  const draw = "export function draw() { return 2; }\n";
  const twoStars = 'export * from "./a";\nexport * from "./b";\n';

  it.each(["ts", "js"])("refuses the name in .%s files, also behind other stars", async (extension) => {
    const at = { file: `b.${extension}`, line: 1, token: "paint" };
    for (const index of [
      twoStars,
      'export * from "./a";\nexport * from "./inner";\n',
      'export * from "./b";\nexport const draw = 3;\n',
    ]) {
      const files = {
        [`a.${extension}`]: draw,
        [`b.${extension}`]: paint,
        [`inner.${extension}`]: 'export * from "./b";\n',
        [`index.${extension}`]: index,
      };
      expect(await renaming(files, at, ["draw", "fresh"]), index).toEqual({ draw: "duplicate_export", fresh: "safe" });
    }
  });

  it.each([
    ["another file has the name", 'export * from "./b";\n'],
    ["the file is passed on under a name of its own", 'export * from "./a";\nexport * as brush from "./b";\n'],
    ["the declaration has an alias there", 'export * from "./a";\nexport { paint as brush } from "./b";\n'],
    [
      "the alias has the old spelling",
      'export * from "./a";\nimport { paint as paint } from "./b";\nexport { paint };\n',
    ],
    [
      "the old name belongs to another declaration there",
      'export * from "./a";\nexport { other as paint } from "./b";\n',
    ],
  ])("keeps a rename safe where %s", async (_name, index) => {
    const files = { "a.ts": draw, "b.ts": `${paint}export function other() {}\n`, "index.ts": index };
    const at = { file: "b.ts", line: 1, token: "paint" };
    expect(await renaming(files, at, ["draw"])).toEqual({ draw: "safe" });
  });

  it("refuses the name at every overload, and not one that a sibling keeps to itself", async () => {
    const files = {
      "a.ts":
        "export const draw = 1;\nconst own = 2;\nconsole.log(own);\ninterface Shape { a: number }\nexport type { Shape as Form };\n",
      "b.ts": [
        "export function paint(): void;",
        "export function paint(size: number): void;",
        "export function paint(size?: number): void { console.log(size); }",
        "export type Brush = 1;",
        "",
      ].join("\n"),
      "index.ts": twoStars,
    };
    for (const line of [1, 2, 3]) {
      const answer = await renaming(files, { file: "b.ts", line, token: "paint" }, ["draw"]);
      expect(answer.draw, String(line)).toBe("duplicate_export");
    }
    const brush = { file: "b.ts", line: 4, token: "Brush" };
    expect(await renaming(files, brush, ["Shape", "own"])).toEqual({ Shape: "safe", own: "safe" });
  });

  it("leaves a CommonJS spread to the check that finds its unchanged key", async () => {
    const files = {
      "a.js": "function draw() { return 2; }\nexports.draw = draw;\n",
      "b.js": "function paint() { return 1; }\nexports.paint = paint;\n",
      "index.js": 'const a = require("./a"), b = require("./b");\nmodule.exports = { ...a, ...b };\n',
    };
    const answer = await renaming(files, { file: "b.js", line: 1, token: "paint" }, ["draw"]);
    expect(answer).toEqual({ draw: "safe" });
  });

  it("says nothing about a name that the file does not export", async () => {
    const files = {
      "a.ts": draw,
      "b.ts": `${paint}if (Date.now()) {\n  const paint = 3;\n  console.log(paint);\n}\n`,
      "main.ts": "export default function paint() { return 1; }\n",
      "index.ts": `${twoStars}export { default as brush } from "./main";\n`,
      "other.ts": 'export * from "./a";\nexport { default as paint } from "./main";\n',
    };
    expect(await renaming(files, { file: "b.ts", line: 3, token: "paint" }, ["draw"])).toEqual({ draw: "safe" });
    const main = await renaming(files, { file: "main.ts", line: 1, token: "paint" }, ["draw"]);
    expect(main.draw).not.toContain("duplicate_export");
  });

  it("refuses a name that a later Python star import would hide, unless `__all__` stops it", async () => {
    const files = {
      "pkg/a.py": "def draw():\n    return 2\n",
      "pkg/b.py": "def paint():\n    return 1\n",
      "pkg/inner.py": "from .b import *\n",
      "pkg/__init__.py": "from .a import *\nfrom .inner import *\n",
    };
    const at = { file: "pkg/b.py", line: 1, token: "paint" };
    expect(await renaming(files, at, ["draw", "fresh"])).toEqual({ draw: "duplicate_export", fresh: "safe" });
    // `paint` then comes from another file, which this rename leaves alone.
    const stopped = {
      ...files,
      "pkg/inner.py": "from .b import *\n__all__ = []\n",
      "pkg/other.py": "def paint():\n    return 3\n",
    };
    expect(await renaming(stopped, at, ["draw"])).toEqual({ draw: "safe" });
    const init = "from .a import *\nfrom .inner import *\nfrom .other import *\n";
    expect(await renaming({ ...stopped, "pkg/__init__.py": init }, at, ["draw"])).toEqual({ draw: "safe" });
  });

  it.each(warmBuildsWith(options))(
    "follows an index that starts and stops passing the name on: $name",
    async (warm) => {
      const root = await roots.create("cg-shared-claims-star-");
      await writeFiles(root, { "a.ts": draw, "b.ts": paint, "index.ts": 'export * from "./a";\n' });
      await warm.build(root, { timings: {} });
      const answer = async (index: ProjectIndex) => {
        const { definition } = await referencesAt(root, index, { file: "b.ts", line: 1, token: "paint" });
        const request = { root, handle: symbolId(definition), newName: "draw" };
        const { conflicts, edits } = await previewRenameInSnapshot(await snapshotOf(root, index), request);
        return [...conflicts.map(({ file, reason }) => `${reason} ${file}`), `edits ${edits.length}`];
      };
      for (const index of [twoStars, 'export * from "./a";\n', twoStars]) {
        await writeFiles(root, { "index.ts": index });
        const expected = index === twoStars ? ["duplicate_export index.ts", "edits 1"] : ["edits 1"];
        expect(await answer(await warm.build(root, { timings: {} }))).toEqual(expected);
        expect(await answer(await warm.build(root, { timings: {} }))).toEqual(expected);
      }
    },
  );
});

describe("a type from outside beside one of the project", () => {
  it.each(['Omit<Own, "x"> & Far', 'Far & Omit<Own, "x">', 'Omit<Own, "x"> & HTMLElement'])(
    "does not hide its members in %s",
    async (type) => {
      const files = {
        "own.ts": "export interface Own {\n  save(): void;\n  x: string;\n}\n",
        "use.ts": `import type { Far } from "far";\nimport type { Own } from "./own";\ntype Props = ${type};\nexport const run = (props: Props) => props.save();\n`,
      };
      const site = { file: "own.ts", line: 2, token: "save" };
      expect(await coverageOf(files, site)).toBe("partial");
      expect(await renaming(files, site, ["store"])).not.toEqual({ store: "safe" });
    },
  );
});

describe("a doubt that comes and goes with an edit", () => {
  const helpers = { "helpers.ts": "export function format(value: number) {\n  return value;\n}\n" };
  const format = { file: "helpers.ts", line: 1, token: "format" };
  const script = '<script>\nimport { format } from "./helpers";\n</script>\n';
  const store = "class Store:\n    def save(self):\n        return 1\n";
  const rows = [
    {
      name: "Vue markup",
      base: helpers,
      target: format,
      file: "App.vue",
      use: `${script}<template><p>{{ format(1) }}</p></template>\n`,
      plain: `${script}<template><p>format</p></template>\n`,
      doubt: { coverage: "partial App.vue:4:17", rename: "unsafe App.vue:4:17" },
    },
    {
      name: "Svelte markup",
      base: helpers,
      target: format,
      file: "App.svelte",
      use: `${script}<p>{format(1)}</p>\n`,
      plain: `${script}<p>format</p>\n`,
      doubt: { coverage: "partial App.svelte:4:5", rename: "unsafe App.svelte:4:5" },
    },
    {
      name: "a string that names a member",
      base: { "store.py": store },
      target: { file: "store.py", line: 2, token: "save" },
      file: "use.py",
      use: 'from store import Store\n\nprint(getattr(Store(), "save")())\n',
      plain: 'from store import Store\n\nprint(Store(), "save it")\n',
      doubt: { coverage: "complete", rename: "unsafe use.py:3:25" },
    },
  ];
  type Row = (typeof rows)[number];

  async function answersOf(root: string, index: ProjectIndex, { target }: Row) {
    const place = (file: string, { start }: { start: { line: number; column: number } }): string =>
      `${path.relative(root, path.resolve(root, file)).replaceAll("\\", "/")}:${start.line}:${start.column}`;
    const { definition, referenceCoverage } = await referencesAt(root, index, target);
    const { state, unaccountedOccurrence: at } = referenceCoverage;
    const request = { root, handle: symbolId(definition), newName: "fresh" };
    const { safe, unsafeSites } = await previewRenameInSnapshot(await snapshotOf(root, index), request);
    const places = unsafeSites.map(({ location }) => place(location.file, location.range));
    return {
      coverage: at ? `${state} ${place(at.file, at.range)}` : state,
      rename: safe ? "safe" : `unsafe ${places.join(" ")}`,
    };
  }

  const cases = rows.flatMap((row) => warmBuildsWith(options).map((warm) => ({ row, warm, name: warm.name })));
  it.each(cases)("matches a cold build for $row.name: $name", async ({ row, warm }) => {
    const root = await roots.create("cg-shared-claims-warm-");
    await writeFiles(root, { ...row.base, [row.file]: row.plain });
    await warm.build(root, { timings: {} });
    for (const source of [row.use, row.plain, row.use]) {
      await writeFiles(root, { [row.file]: source });
      const cold = await answersOf(root, await buildProjectIndex(root, options), row);
      expect(cold).toEqual(source === row.use ? row.doubt : { coverage: "complete", rename: "safe" });
      expect(await answersOf(root, await warm.build(root, { timings: {} }), row)).toEqual(cold);
      // Reopened without an edit, the answers come from the cache alone.
      expect(await answersOf(root, await warm.build(root, { timings: {} }), row)).toEqual(cold);
    }
  });
});
