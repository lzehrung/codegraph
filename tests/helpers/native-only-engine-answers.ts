/** Public answers for languages that no longer have a TypeScript reader. */
import type { EngineDifferenceProgram } from "./engine-differences.js";

export const NATIVE_ONLY_ENGINE_ANSWERS = {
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
    rust: {
      gotos: ["p/Service.kt:3:5"],
      kinds: ["function"],
      references: ["complete app/Use.kt:5:13 p/Service.kt:3:5"],
      safe: [true],
      calls: ["app/Use.kt:run -> p/Service.kt:open @app/Use.kt:5:13"],
    },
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
    rust: { gotos: [], kinds: [], references: ["complete main.tf:1:11"], safe: [true], calls: [] },
  },
  "a Terraform variable file with a mistake": {
    why: "Nobody knows which variables it sets, so it can set each of them.",
    files: { "main.tf": 'variable "region" {}\n', "terraform.tfvars": 'place = "eu\n' },
    uses: [],
    declarations: [{ file: "main.tf", line: 1, token: "region" }],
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
    rust: {
      gotos: ["other/main.tf:1:9"],
      kinds: ["output"],
      references: ["complete child/main.tf:1:9", "complete main.tf:6:22 other/main.tf:1:9"],
      safe: [true, true],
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
    rust: {
      gotos: ["main.c:4:12"],
      kinds: ["function"],
      references: ["partial main.c:2:12 main.c:4:12", "partial main.c:2:12 main.c:4:12"],
      safe: [false, false],
      calls: [],
    },
  },
} satisfies Record<string, Omit<EngineDifferenceProgram, "typescript">>;
