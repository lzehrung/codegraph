import {
  RECEIVER_FORMS,
  type CallFormOmission,
  type Language,
  type MatrixCell,
  type MatrixExtraEdge,
  type ReceiverForm,
} from "../types.js";

/** One declaration, a same-named member of another owner, and one use per project. */
type ReceiverExamples = {
  file: string;
  prelude?: string;
  owner: (name: string) => string;
  forms: Record<ReceiverForm, string | { reason: string }>;
};

const explicitSelf = { reason: "A field read requires an explicit receiver." };
const noPromotion = { reason: "Constructor parameters do not declare properties." };
const noInheritance = { reason: "There is no class inheritance." };
const noLoopAnnotation = { reason: "The iteration binding does not take a type annotation." };
const noAnnotation = { reason: "The language has no written parameter type." };

const typescript: ReceiverExamples = {
  file: "main.ts",
  owner: (name) => `class ${name} { count = 0; save() {} }`,
  forms: {
    "typed-parameter": "function run(r: Repo) { r.save(); }",
    "bare-field": explicitSelf,
    "this-field": "class Host { repo: Repo = new Repo(); run() { this.repo.save(); } }",
    "constructor-property": "class Host { constructor(private repo: Repo) {} run() { this.repo.save(); } }",
    "inherited-field":
      "class Base { repo: Repo = new Repo(); } class Host extends Base { run() { this.repo.save(); } }",
    "typed-loop": noLoopAnnotation,
    "constructor-local": "function run() { const r = new Repo(); r.save(); }",
    "member-read": "function run(r: Repo) { return r.count; }",
    "untyped-shadow": "const r = new Repo(); function run(r) { r.save(); }",
  },
};

const examples: Record<Language, ReceiverExamples> = {
  ts: typescript,
  tsx: { ...typescript, file: "main.tsx" },
  js: {
    file: "main.js",
    owner: typescript.owner,
    forms: {
      "typed-parameter": noAnnotation,
      "bare-field": explicitSelf,
      "this-field": "class Host { repo = new Repo(); run() { this.repo.save(); } }",
      "constructor-property": noPromotion,
      "inherited-field": "class Base { repo = new Repo(); } class Host extends Base { run() { this.repo.save(); } }",
      "typed-loop": noLoopAnnotation,
      "constructor-local": "function run() { const r = new Repo(); r.save(); }",
      "member-read": "function run() { const r = new Repo(); return r.count; }",
      "untyped-shadow": "const r = new Repo(); function run(r) { r.save(); }",
    },
  },
  java: {
    file: "Main.java",
    prelude: "package app;",
    owner: (name) => `class ${name} { int count; void save() {} }`,
    forms: {
      "typed-parameter": "class Host { void run(Repo r) { r.save(); } }",
      "bare-field": "class Host { Repo repo; void run() { repo.save(); } }",
      "this-field": "class Host { Repo repo; void run() { this.repo.save(); } }",
      "constructor-property": "record Host(Repo repo) { void run() { this.repo.save(); } }",
      "inherited-field": "class Base { Repo repo; } class Host extends Base { void run() { repo.save(); } }",
      "typed-loop": "class Host { void run(Repo[] items) { for (Repo r : items) r.save(); } }",
      "constructor-local": "class Host { void run() { var r = new Repo(); r.save(); } }",
      "member-read": "class Host { int run(Repo r) { return r.count; } }",
      "untyped-shadow":
        "class Host { Repo r; void run(java.util.List<Other> items) { items.forEach(r -> r.save()); } }",
    },
  },
  kotlin: {
    file: "Main.kt",
    prelude: "package app",
    owner: (name) => `class ${name} { val count = 0; fun save() {} }`,
    forms: {
      "typed-parameter": "fun run(r: Repo) { r.save() }",
      "bare-field": "class Host { lateinit var repo: Repo; fun run() { repo.save() } }",
      "this-field": "class Host { val repo: Repo = Repo(); fun run() { this.repo.save() } }",
      "constructor-property": "class Host(val repo: Repo) { fun run() { repo.save() } }",
      "inherited-field":
        "open class Base { val repo: Repo = Repo() }\nclass Host : Base() { fun run() { repo.save() } }",
      "typed-loop": "fun run(items: List<Repo>) { for (r: Repo in items) r.save() }",
      "constructor-local": "fun run() { val r = Repo(); r.save() }",
      "member-read": "fun run(r: Repo) = r.count",
      "untyped-shadow": "class Host(val r: Repo) { fun run(items: List<Other>) { items.forEach { r -> r.save() } } }",
    },
  },
  csharp: {
    file: "Main.cs",
    prelude: "namespace App;",
    owner: (name) => `class ${name} { public int count; public void save() {} }`,
    forms: {
      "typed-parameter": "class Host { void run(Repo r) { r.save(); } }",
      "bare-field": "class Host { Repo repo; void run() { repo.save(); } }",
      "this-field": "class Host { Repo repo { get; set; } void run() { this.repo.save(); } }",
      "constructor-property": "record Host(Repo repo) { void run() { this.repo.save(); } }",
      "inherited-field": "class Base { protected Repo repo; } class Host : Base { void run() { repo.save(); } }",
      "typed-loop": "class Host { void run(Repo[] items) { foreach (Repo r in items) r.save(); } }",
      "constructor-local": "class Host { void run() { var r = new Repo(); r.save(); } }",
      "member-read": "class Host { int run(Repo r) => r.count; }",
      "untyped-shadow": "class Host { Repo r; void run(Other[] items) { foreach (var r in items) r.save(); } }",
    },
  },
  php: {
    file: "main.php",
    prelude: "<?php",
    owner: (name) => `class ${name} { public int $count = 0; public function save() {} }`,
    forms: {
      "typed-parameter": "function run(Repo $r) { $r->save(); }",
      "bare-field": explicitSelf,
      "this-field": "class Host { private Repo $repo; function run() { $this->repo->save(); } }",
      "constructor-property":
        "class Host { function __construct(private Repo $repo) {} function run() { $this->repo->save(); } }",
      "inherited-field":
        "class Base { protected Repo $repo; } class Host extends Base { function run() { $this->repo->save(); } }",
      "typed-loop": noLoopAnnotation,
      "constructor-local": "function run() { $r = new Repo(); $r->save(); }",
      "member-read": "function run(Repo $r) { return $r->count; }",
      "untyped-shadow": "$r = new Repo(); function run($r) { $r->save(); }",
    },
  },
  python: {
    file: "main.py",
    owner: (name) => `class ${name}:\n    count: int = 0\n    def save(self): pass`,
    forms: {
      "typed-parameter": "def run(r: Repo): r.save()",
      "bare-field": explicitSelf,
      "this-field": "class Host:\n    repo: Repo\n    def run(self): self.repo.save()",
      "constructor-property": noPromotion,
      "inherited-field": "class Base:\n    repo: Repo\nclass Host(Base):\n    def run(self): self.repo.save()",
      "typed-loop": noLoopAnnotation,
      "constructor-local": "def run():\n    r = Repo()\n    r.save()",
      "member-read": "class Host:\n    repo: Repo\n    def run(self): return self.repo.count",
      "untyped-shadow": "r = Repo()\ndef run(r): r.save()",
    },
  },
  swift: {
    file: "Main.swift",
    owner: (name) => `class ${name} { var count: Int = 0; func save() {} }`,
    forms: {
      "typed-parameter": "func run(_ r: Repo) { r.save() }",
      "bare-field": "class Host { var repo: Repo = Repo(); func run() { repo.save() } }",
      "this-field": "class Host { var repo: Repo = Repo(); func run() { self.repo.save() } }",
      "constructor-property": noPromotion,
      "inherited-field": "class Base { var repo: Repo = Repo() }\nclass Host: Base { func run() { repo.save() } }",
      "typed-loop": "func run(_ items: [Repo]) { for r: Repo in items { r.save() } }",
      "constructor-local": "func run() { let r = Repo(); r.save() }",
      "member-read": "func run(_ r: Repo) -> Int { return r.count }",
      "untyped-shadow": "let r = Repo()\nfunc run(_ items: [Other]) { items.forEach { r in r.save() } }",
    },
  },
  cpp: {
    file: "main.cpp",
    owner: (name) => `struct ${name} { int count; void save() {} };`,
    forms: {
      "typed-parameter": "void run(Repo& r) { r.save(); }",
      "bare-field": "struct Host { Repo repo; void run() { repo.save(); } };",
      "this-field": "struct Host { Repo repo; void run() { this->repo.save(); } };",
      "constructor-property": noPromotion,
      "inherited-field": "struct Base { Repo repo; }; struct Host : Base { void run() { repo.save(); } };",
      "typed-loop": "void run(Repo (&items)[2]) { for (Repo& r : items) r.save(); }",
      "constructor-local": "void run() { Repo r{}; r.save(); }",
      "member-read": "int run(Repo& r) { return r.count; }",
      "untyped-shadow": "Repo r; void run() { auto call = [](auto r) { r.save(); }; call(Other{}); }",
    },
  },
  c: {
    file: "main.c",
    owner: (name) => `struct ${name} { int count; void (*save)(void); };`,
    forms: {
      "typed-parameter": "void run(struct Repo *r) { r->save(); }",
      "bare-field": explicitSelf,
      "this-field": { reason: "C has no this/self receiver." },
      "constructor-property": noPromotion,
      "inherited-field": noInheritance,
      "typed-loop": "void run(struct Repo *items) { for (struct Repo *r = items; r; ++r) r->save(); }",
      "constructor-local": { reason: "C has no constructors." },
      "member-read": "int run(struct Repo *r) { return r->count; }",
      "untyped-shadow": { reason: "Local variables and parameters require declaration types." },
    },
  },
  go: {
    file: "main.go",
    prelude: "package app",
    owner: (name) => `type ${name} struct { count int }\nfunc (r ${name}) save() {}`,
    forms: {
      "typed-parameter": "func run(r *Repo) { r.save() }",
      "bare-field": explicitSelf,
      "this-field": "type Host struct { repo Repo }\nfunc (h Host) run() { h.repo.save() }",
      "constructor-property": noPromotion,
      "inherited-field":
        "type Base struct { repo Repo }\ntype Host struct { Base }\nfunc (h Host) run() { h.repo.save() }",
      "typed-loop": "func run(items []*Repo) { for _, r := range items { r.save() } }",
      "constructor-local": "func run() { r := Repo{}; r.save() }",
      "member-read": "func run(r Repo) int { return r.count }",
      "untyped-shadow": "var r Repo\nfunc run(items []Other) { rs := items; for _, r := range rs { r.save() } }",
    },
  },
  rust: {
    file: "lib.rs",
    owner: (name) => `struct ${name} { count: i32 }\nimpl ${name} { fn save(&self) {} }`,
    forms: {
      "typed-parameter": "fn run(r: &Repo) { r.save(); }",
      "bare-field": explicitSelf,
      "this-field": "struct Host { repo: Repo }\nimpl Host { fn run(&self) { self.repo.save(); } }",
      "constructor-property": noPromotion,
      "inherited-field": noInheritance,
      "typed-loop": noLoopAnnotation,
      "constructor-local": "fn run() { let r = Repo { count: 0 }; r.save(); }",
      "member-read": "fn run(r: &Repo) -> i32 { r.count }",
      "untyped-shadow": "fn run(r: Repo, items: Vec<Other>) { for r in items { r.save(); } }",
    },
  },
  zig: {
    file: "main.zig",
    owner: (name) => `const ${name} = struct { count: i32, fn save(_: ${name}) void {} };`,
    forms: {
      "typed-parameter": "fn run(r: Repo) void { r.save(); }",
      "bare-field": explicitSelf,
      "this-field": "const Host = struct { repo: Repo, fn run(self: Host) void { self.repo.save(); } };",
      "constructor-property": noPromotion,
      "inherited-field": noInheritance,
      "typed-loop": noLoopAnnotation,
      "constructor-local": "fn run() void { const r = Repo{ .count = 0 }; r.save(); }",
      "member-read": "fn run(r: Repo) i32 { return r.count; }",
      "untyped-shadow": { reason: "Zig rejects shadowing a local binding." },
    },
  },
  ruby: {
    file: "main.rb",
    owner: (name) => `class ${name}\n  def count; 0; end\n  def save; end\nend`,
    forms: {
      "typed-parameter": noAnnotation,
      "bare-field": "class Host\n  def initialize; @repo = Repo.new; end\n  def run; @repo.save; end\nend",
      "this-field": "class Host\n  def repo; Repo.new; end\n  def run; self.repo.save; end\nend",
      "constructor-property": noPromotion,
      "inherited-field":
        "class Base\n  def initialize; @repo = Repo.new; end\nend\nclass Host < Base\n  def run; @repo.save; end\nend",
      "typed-loop": noLoopAnnotation,
      "constructor-local": "def run; r = Repo.new; r.save; end",
      "member-read": "def run; r = Repo.new; r.count; end",
      "untyped-shadow": "def run(items); r = Repo.new; items.each { |r| r.save }; end",
    },
  },
};

const missing: Partial<Record<Language, readonly ReceiverForm[]>> = {
  js: ["this-field", "inherited-field"],
  php: ["this-field", "constructor-property", "inherited-field"],
  cpp: ["untyped-shadow"],
  zig: ["this-field", "member-read"],
  ruby: ["bare-field", "this-field", "inherited-field"],
};

const enclosingFieldExamples = {
  java: {
    field: "Repo repo;",
    bases:
      "class Base { protected Other repo; }\nclass Indirect extends Base {}\nclass Empty {}\nclass Gen<T> { protected Other repo; }\ninterface Consts { Other repo = new Other(); }",
    cases: {
      inner: ["class Inner extends Base { void run() { repo.save(); } }"],
      indirect: ["class Inner extends Indirect { void run() { repo.save(); } }"],
      anonymous: ["void setup() { new Base() { void run() { repo.save(); } }; }"],
      local: ["void setup() { class Local extends Base { void run() { repo.save(); } } }"],
      generic: ["class Inner extends Gen<Other> { void run() { repo.save(); } }"],
      "project-interface": ["class Inner implements Consts { void run() { repo.save(); } }"],
      "external-interface": ["class Inner implements Runnable { public void run() { repo.save(); } }"],
      "external-class": ["class Inner extends Thread { public void run() { repo.save(); } }"],
      "empty-inner": ["class Inner { void run() { repo.save(); } }", true],
      "empty-anonymous": ["void setup() { new Empty() { void run() { repo.save(); } }; }", true],
      "empty-local": ["void setup() { class Local { void run() { repo.save(); } } }", true],
      "static-nested": ["static class Nested { void run() { repo.save(); } }"],
    },
  },
  kotlin: {
    field: "val repo: Repo = Repo()",
    bases:
      "open class Base(val repo: Other = Other())\nopen class Indirect : Base()\nopen class Empty\nopen class Gen<T>(val repo: Other = Other())\ninterface Consts { val repo: Other get() = Other() }",
    cases: {
      inner: ["inner class Inner : Base() { fun run() { repo.save() } }"],
      indirect: ["inner class Inner : Indirect() { fun run() { repo.save() } }"],
      anonymous: ["val obj = object : Base() { fun run() { repo.save() } }"],
      local: ["fun setup() { class Local : Base() { fun run() { repo.save() } } }"],
      generic: ["inner class Inner : Gen<Int>() { fun run() { repo.save() } }"],
      "project-interface": ["inner class Inner : Consts { fun run() { repo.save() } }"],
      "external-interface": ["inner class Inner : Runnable { override fun run() { repo.save() } }"],
      "external-class": ["inner class Inner : Thread() { override fun run() { repo.save() } }"],
      "empty-inner": ["inner class Inner { fun run() { repo.save() } }", true],
      "empty-anonymous": ["val obj = object { fun run() { repo.save() } }", true],
      "empty-local": ["fun setup() { class Local : Empty() { fun run() { repo.save() } } }", true],
      "non-inner": ["class Nested { fun run() { repo.save() } }"],
    },
  },
} satisfies Record<"java" | "kotlin", { field: string; bases: string; cases: Record<string, [string, true?]> }>;

function enclosingFieldCells(language: "java" | "kotlin"): MatrixCell[] {
  const { file, prelude, owner } = examples[language];
  const { field, bases, cases } = enclosingFieldExamples[language];
  const baseFile = language === "java" ? "Base.java" : "Base.kt";
  const repo = { file, line: 2, token: "save" };
  const other = { file, line: 3, token: "save" };
  return Object.entries(cases).map(([variant, [body, reachesOuter]]) => {
    const outer = reachesOuter || variant.startsWith("external-");
    const staticNested = variant === "static-nested" || variant === "non-inner";
    let expected: MatrixCell["expected"] = other;
    if (outer) expected = repo;
    if (staticNested) expected = "not_found";
    return {
      id: `${language}/enclosing-field-${variant}`,
      language,
      callForm: "inherited-field",
      files: {
        [file]: `${prelude}\n${owner("Repo")}\n${owner("Other")}\nclass Host {\n  ${field}\n  ${body}\n}\n`,
        [baseFile]: `${prelude}\n${bases}\n`,
      },
      use: { file, line: 6, token: "save" },
      expected,
      decoy: outer ? other : repo,
      decoyKind: "callable",
      edge: { label: "calls", fromFile: file, fromName: "run", atUse: true },
      ...(staticNested ? { decoyAmbiguous: true } : {}),
      ...(language === "kotlin" && variant === "external-class"
        ? {
            knownGap: {
              reason: "A member inherited from an unread class leaves the enclosing receiver unproven.",
              repro: body,
              classification: "common-code-miss" as const,
            },
          }
        : {}),
    };
  });
}

export function writtenReceivers(language: Language): { cells: MatrixCell[]; omissions: CallFormOmission[] } {
  const cells: MatrixCell[] = [];
  const omissions: CallFormOmission[] = [];
  const { file, prelude, owner, forms } = examples[language];
  for (const callForm of RECEIVER_FORMS) {
    const use = forms[callForm];
    if (typeof use !== "string") {
      omissions.push({ callForm, reason: use.reason });
      continue;
    }
    const read = callForm === "member-read";
    const shadow = callForm === "untyped-shadow";
    const token = read ? "count" : "save";
    const lines: string[] = prelude ? [prelude] : [];
    const append = (source: string) => {
      const block = source.split("\n");
      const line = lines.length + 1 + block.findIndex((text) => text.includes(token));
      lines.push(...block);
      return { file, token, line };
    };
    const repo = append(owner("Repo"));
    const other = append(owner("Other"));
    const site = append(use);
    const from = { fromFile: file, fromName: "run" };
    // Arrays, slices and the JVM collection callbacks here give a type to the shadowing variable.
    let expected: MatrixCell["expected"] = repo;
    if (shadow) {
      const typed = ["csharp", "go", "java", "kotlin", "rust"].includes(language);
      expected = typed ? other : "not_found";
    }
    const reason = shadow
      ? "References report complete coverage despite the unknown lambda parameter."
      : "The receiver does not reach its declared member.";
    // Data reads and C function pointers are not method calls. A Ruby accessor is one.
    let extraEdges: MatrixExtraEdge[] | undefined;
    if (language === "c" || (read && language !== "ruby")) {
      extraEdges = [{ label: "calls", ...from, absent: true }];
      if (language === "c") extraEdges.push({ label: "uses", ...from });
      if (language === "python") extraEdges.push({ label: "uses", ...from });
    }
    cells.push({
      id: `${language}/${callForm}`,
      language,
      callForm,
      files: { [file]: `${lines.join("\n")}\n` },
      use: site,
      expected,
      decoy: shadow ? repo : other,
      decoyKind: "callable",
      ...(extraEdges ? { extraEdges } : { edge: { label: "calls" as const, ...from, atUse: true } }),
      ...(expected === "not_found" ? { decoyAmbiguous: true } : {}),
      ...(missing[language]?.includes(callForm)
        ? { knownGap: { reason, repro: use, classification: "common-code-miss" } }
        : {}),
    });
  }
  if (language === "java" || language === "kotlin") cells.push(...enclosingFieldCells(language));
  if (language === "zig") {
    cells.push({
      id: "zig/typed-parameter-selector-decoy",
      language,
      callForm: "typed-parameter",
      files: {
        "main.zig": [
          'const api = @import("api.zig");',
          "pub fn run(receiver: api.Repo, save: i32) i32 {",
          "    const result = receiver.save();",
          "    return result + save;",
          "}",
          "",
        ].join("\n"),
        "api.zig": "pub const Repo = struct { pub fn save(_: @This()) i32 { return 1; } };\n",
      },
      use: { file: "main.zig", line: 3, token: "save" },
      expected: { file: "api.zig", line: 1, token: "save" },
      decoy: { file: "main.zig", line: 2, token: "save" },
      decoyKind: "callable",
      edge: { label: "calls", fromFile: "main.zig", fromName: "run", atUse: true },
    });
  }
  return { cells, omissions };
}
