import { rm } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { previewRenameInSnapshot, type AgentProjectSnapshot } from "../src/agent.js";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, goToDefinition } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { referenceDoubtSite } from "./helpers/coverage-witness.js";
import { byEngine, isInRust, useTypeScriptEngine } from "./helpers/engine.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { coldSnapshot, snapshotOf, writeFiles } from "./helpers/warm-builds.js";

type Mark = { file: string; line: number; column: number; name: string };
type Fixture = { files: Record<string, string>; marks: Record<string, Mark> };

function markedFixture(sources: Record<string, string>): Fixture {
  const marks: Record<string, Mark> = {};
  const files: Record<string, string> = {};
  for (const [file, source] of Object.entries(sources)) {
    files[file] = source
      .split("\n")
      .map((line, index) => {
        let removed = 0;
        return line.replace(
          /@(use|member|decoy)@([A-Za-z_][A-Za-z_0-9]*)/g,
          (tag, key: string, name: string, at: number) => {
            marks[key] = { file, line: index + 1, column: at - removed + 1, name };
            removed += tag.length - name.length;
            return name;
          },
        );
      })
      .join("\n");
  }
  return { files, marks };
}

async function receiverAnswers(snapshot: AgentProjectSnapshot, { marks }: Fixture) {
  const use = marks.use!;
  const useFile = normalizePath(path.join(snapshot.root, use.file));
  const atUse = (file: string, start: { line: number; column: number }) =>
    (file === use.file || file === useFile) && start.line === use.line && start.column === use.column;
  const goto = await goToDefinition(snapshot.index, { ...use, file: useFile });
  const result = goto.status === "ok" ? defNodeId(goto.definition) : goto.status;
  const edges = snapshot.symbolGraph.edges
    .filter((edge) => edge.label === "calls" && edge.site && atUse(edge.site.file, edge.site.range.start))
    .map((edge) => ({ caller: snapshot.symbolGraph.nodes.get(edge.from)?.name, target: edge.to }));
  const references: Record<
    string,
    {
      id: string;
      coverage: string;
      includes: boolean;
      safe: boolean;
      edits: boolean;
      doubt?: string;
    }
  > = {};
  for (const key of ["member", "decoy"]) {
    const declaration = marks[key];
    if (!declaration) continue;
    const file = normalizePath(path.join(snapshot.root, declaration.file));
    const def = snapshot.index.byFile
      .get(fileIdentityKey(file))
      ?.locals.find(
        (local) => local.range.start.line === declaration.line && local.range.start.column === declaration.column,
      );
    if (!def) throw new Error(`Missing ${key} at ${declaration.file}:${declaration.line}:${declaration.column}`);
    const refs = await findReferences(snapshot.index, { def });
    if (refs.status !== "ok") throw new Error(`Missing references to ${key}: ${refs.reason}`);
    const rename = await previewRenameInSnapshot(snapshot, {
      root: snapshot.root,
      handle: formatAgentSymbolHandle(declaration),
      newName: `renamed_${declaration.name}`,
    });
    const doubt = referenceDoubtSite(refs.referenceCoverage, snapshot.root);
    references[key] = {
      id: defNodeId(def),
      coverage: refs.referenceCoverage.state,
      includes: refs.references.some((ref) => atUse(ref.file, ref.range.start)),
      safe: rename.safe,
      edits: rename.edits.some((edit) => atUse(edit.file, edit.range.start)),
      ...(doubt && { doubt }),
    };
  }
  return { result, edges, references };
}

type ContainerCase = {
  name: string;
  files: Record<string, string>;
  target?: boolean;
  caller?: string;
  memberPartial?: boolean;
  /** The use opens the member as a likely one, so its list leaves it open. */
  memberUnlisted?: boolean;
  decoyPartial?: true;
  decoyDoubt?: string;
  memberRenameUnsafe?: true;
  decoyRenameUnsafe?: boolean;
};

// Reduced from the receiver census. For the negative cases the member may exist on the value's type,
// but the receiver's own declaration does not prove that owner.
const CONTAINERS: ContainerCase[] = [
  {
    name: "Go traversal assignment",
    files: {
      "main.go": `package main
  type Node struct { @member@next *Node }
  func walk(head *Node) {
    @decoy@next := head
    for next != nil { next = next.@use@next }
  }
`,
    },
    // An assignment never changes the type of a Go variable.
    ...({ target: true } as const),
  },
  {
    name: "Kotlin same-spelled local",
    files: {
      "main.kt": `class Thing { fun @member@name(): String = "" }
fun <T> open(xs: List<T>): T = xs[0]
fun run(things: List<Thing>) {
    val @decoy@name = open(things)
    val v = name.@use@name()
}
`,
    },
    memberPartial: true,
    decoyPartial: true,
  },
  {
    name: "C++ lambda local in the initializer",
    files: {
      "main.cpp": `#include <functional>
struct Thing { std::function<int()> name; };
template <class F> Thing pick(Thing x, F f) { return x; }
int probe(Thing t) {
    auto x = pick(t, [] { int @decoy@name = 1; return name; });
    return x.@use@name();
}
`,
    },
  },
  {
    name: "PHP function declared in the initializer",
    files: {
      "main.php": `<?php
class Thing { public function @member@name() { return ""; } }
function make($f) { return $f(); }
function run() {
    $x = make(function () { function @decoy@name() {} return new Thing(); });
    return $x->@use@name();
}
`,
    },
    memberPartial: true,
    // The function of the same name stands at the top of the program, where a call inside of `make` declares it.
    decoyRenameUnsafe: byEngine("a PHP name that code works out", false, true),
  },
  {
    name: "Ruby method declared in the initializer",
    files: {
      "main.rb": `class Thing
  def @member@name; ""; end
end
def make; Thing.new; end
def run
  x = (def @decoy@name; end; make)
  x.@use@name()
end
`,
    },
    memberPartial: true,
    decoyPartial: true,
  },
  {
    name: "Rust closure parameter in the initializer",
    files: {
      "main.rs": `struct Thing { id: u32 }
impl Thing { fn @member@name(&self) {} }
fn run(things: &[Thing]) {
    let x = things.iter().max_by_key(|@decoy@name| name.id).unwrap();
    x.@use@name();
}
`,
    },
    memberPartial: true,
  },
  {
    name: "Zig same-spelled local",
    target: isInRust("zig"),
    files: {
      "main.zig": `const Thing = struct { ${isInRust("zig") ? "@member@" : ""}name: *const fn () void };
fn pick(t: Thing) Thing { return t; }
fn run(t: Thing) void {
    const @decoy@name = pick(t);
    name.@use@name();
}
`,
    },
  },
  {
    name: "written parameter type",
    files: {
      "main.ts":
        "class Box { @member@run() {} }\nclass Decoy { @decoy@run() {} }\nfunction probe(b: Box) { b.@use@run(); }\n",
    },
    target: true,
    caller: "probe",
  },
  {
    name: "constructed local",
    files: {
      "main.js":
        "class Box { @member@run() {} }\nclass Decoy { @decoy@run() {} }\nfunction probe() { const b = new Box(); b.@use@run(); }\n",
    },
    target: true,
    caller: "probe",
  },
  {
    name: "keyword receiver",
    files: {
      "main.java":
        "class Box { void @member@run() {} void probe() { this.@use@run(); } }\nclass Decoy { void @decoy@run() {} }\n",
    },
    target: true,
    caller: "probe",
  },
  {
    name: "Zig container constant",
    files: {
      "owner.zig": "pub const Box = struct { pub fn @member@run() usize { return 1; } };\n",
      "use.zig": 'const ns = @import("owner.zig");\npub fn probe() usize { return ns.Box.@use@run(); }\n',
      "decoy.zig": "pub const Other = struct { pub fn @decoy@run() usize { return 2; } };\n",
    },
    target: true,
    caller: "probe",
  },
  {
    name: "Kotlin enum entry body",
    files: {
      "main.kt": `enum class TimeoutFactory {
    Base { override fun @member@newTimeout() = 1 },
    Forwarding { override fun newTimeout() = Base.@use@newTimeout() };
    abstract fun newTimeout(): Int
}
`,
      "other.kt": "package other\nfun @decoy@newTimeout() = 0\n",
    },
    target: true,
    memberRenameUnsafe: true,
  },
  ...["struct S", "struct", "class S"].map(
    (specifier): ContainerCase => ({
      name: `C++ inline ${specifier} instance`,
      files: {
        "main.cpp": `${specifier} { public: int @member@go() { return 1; } } obj;
struct Decoy { int @decoy@go() { return 2; } };
int run() { return obj.@use@go(); }
`,
      },
      target: true,
      caller: "run",
    }),
  ),
  {
    name: "C++ local anonymous struct instance",
    files: {
      "main.cpp": `struct Decoy { int @decoy@go() { return 2; } };
int run() { struct { int @member@go() { return 1; } } obj; return obj.@use@go(); }
`,
    },
    target: true,
    caller: "run",
  },
  {
    name: "C++ anonymous union instance",
    files: {
      "main.cpp": `union { int @member@count; float fl; } obj;
struct Decoy { int @decoy@count; };
int run() { return obj.@use@count; }
`,
    },
    target: true,
  },
  {
    name: "C++ static anonymous struct instance",
    files: {
      "main.cpp": `static struct { int @member@count; } obj;
struct Decoy { int @decoy@count; };
int run() { return obj.@use@count; }
`,
    },
    target: true,
  },
  {
    name: "C++ inline aggregate field",
    files: {
      "main.cpp": `struct Decoy { int @decoy@count; };
struct Outer {
  struct { int @member@count; } obj;
  int run() { return obj.@use@count; }
};
`,
    },
    target: true,
  },
  ...[
    ["global", "$obj = new class { function @member@go() {} };\n$obj->@use@go();"],
    ["with a base", "$obj = new class extends Base { function @member@go() {} };\n$obj->@use@go();"],
    ["local", "function run() { $obj = new class { function @member@go() {} }; $obj->@use@go(); }"],
    ["wrapped", "$obj = $alias = @(clone new class { function @member@go() {} });\n$obj->@use@go();"],
  ].map(
    ([name, source]): ContainerCase => ({
      name: `PHP anonymous class (${name})`,
      files: {
        "main.php": `<?php
class Base {}
class Decoy { function @decoy@go() {} }
${source}
`,
      },
      target: true,
      // What a variable at the top of a file holds is only likely, and a call in a function has an edge.
      ...(name === "local"
        ? byEngine("a PHP member behind a written type", {}, { caller: "run" })
        : byEngine("a PHP call at the top of a file", {}, { memberUnlisted: true, decoyDoubt: "main.php:5:7" })),
    }),
  ),
  {
    name: "PHP reassignment over an anonymous class",
    files: {
      "main.php": `<?php
class Decoy { function @decoy@go() {} }
function run() {
    $obj = new class { function @member@go() {} };
    $obj = factory();
    $obj->@use@go();
}
`,
    },
    decoyPartial: true,
    // Nobody knows what the factory returns.
    ...byEngine("a PHP variable", {}, { memberPartial: true, decoyDoubt: "main.php:6:11" }),
  },
  {
    name: "Go parameter with an inline interface",
    files: {
      "main.go": `package main
type Decoy interface { @decoy@goCall() }
func run(o interface{ @member@goCall() }) { o.@use@goCall() }
`,
    },
    target: true,
    caller: "run",
    ...({ memberRenameUnsafe: true, decoyRenameUnsafe: true } as const),
  },
  {
    name: "Ruby runtime class factory",
    files: {
      "main.rb": `@decoy@make = 0
Kls = Class.new do
  def self.@member@make; 1; end
end
Kls.@use@make
`,
    },
    memberPartial: true,
    decoyDoubt: "main.rb:5:5",
  },
  {
    name: "Swift same-spelled local",
    files: {
      "main.swift": `struct Thing { func @member@name() {} }
func pick(_ things: [Thing]) -> Thing { things[0] }
func run(_ things: [Thing]) {
    let @decoy@name = pick(things)
    name.@use@name()
}
`,
    },
    memberPartial: true,
  },
];

it.each(CONTAINERS)("resolves members only through a proven container: $name", async (row) => {
  useTypeScriptEngine("a Ruby call on a known value", /Ruby/);
  useTypeScriptEngine("a member of a known C or C++ value", /en container: 'C\+\+ lambda local in the initializer'/u);
  useTypeScriptEngine("a member of a known Java or Kotlin value", /\bKotlin\b/);
  const scratch = await mkTmpDir("cg-receiver-container-");
  const root = path.join(scratch, "project");
  const disk = { cache: "disk", cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  try {
    const fixture = markedFixture(row.files);
    await writeFiles(root, fixture.files);
    const snapshot = await coldSnapshot(root);
    const answers = await receiverAnswers(snapshot, fixture);
    const { member, decoy } = answers.references;
    expect(answers.result).toBe(row.target ? member?.id : "not_found");
    expect(answers.edges).toEqual(row.caller ? [{ caller: row.caller, target: member?.id }] : []);
    if (member) {
      expect(member).toMatchObject({
        includes: !!row.target && !row.memberUnlisted,
        edits: !!row.target && !row.memberUnlisted,
        coverage: row.memberPartial || row.memberUnlisted ? "partial" : "complete",
        safe: !row.memberPartial && !row.memberUnlisted && !row.memberRenameUnsafe,
      });
    }
    expect(decoy).toMatchObject({
      includes: false,
      edits: false,
      coverage: row.decoyPartial || row.decoyDoubt ? "partial" : "complete",
      safe: !row.decoyPartial && !row.decoyDoubt && !row.decoyRenameUnsafe,
    });
    expect(decoy?.doubt).toBe(row.decoyDoubt);
    for (const options of [memory, disk]) {
      await buildProjectIndex(root, options);
      const warm = await buildProjectIndexIncremental(root, options);
      expect(await receiverAnswers(await snapshotOf(root, warm), fixture), `${options.cache} update`).toEqual(answers);
    }
    closeDiskCacheDatabase(root, disk);
    clearMemoryCache();
    const reopened = await buildProjectIndex(root, disk);
    expect(await receiverAnswers(await snapshotOf(root, reopened), fixture), "reopened disk").toEqual(answers);
  } finally {
    closeDiskCacheDatabase(root, disk);
    clearMemoryCache();
    await rm(scratch, { recursive: true, force: true });
  }
});

type ShadowCase = {
  name: string;
  file: string;
  source: string;
  // The Swift controls prove the type through the new binding too, not from the old one.
  resolvedShadow?: "decoy";
};

const SHADOWS: ShadowCase[] = [
  {
    name: "JavaScript function parameter",
    file: "main.js",
    source: `class Outer { @member@use() {} }
class Inner { @decoy@use() {} }
const item = new Outer();
function run(BINDER) {
  item.@use@use();
}
run(new Inner());
`,
  },
  {
    name: "TypeScript catch variable over a typed parameter",
    file: "main.ts",
    source: `class Outer { @member@use() {} }
class Inner { @decoy@use() {} }
function run(item: Outer) {
  try { throw new Inner(); } catch (BINDER) {
    item.@use@use();
  }
}
`,
  },
  {
    name: "TypeScript for-of variable over a typed parameter",
    file: "main.ts",
    source: `class Outer { @member@use() {} }
class Inner { @decoy@use() {} }
function run(item: Outer, others: Inner[]) {
  for (const BINDER of others) {
    item.@use@use();
  }
}
`,
    ...{ resolvedShadow: "decoy" as const },
  },
  {
    name: "Python with variable",
    file: "main.py",
    source: `class Outer:
    def @member@use(self): pass
class Inner:
    def @decoy@use(self): pass
item = Outer()
def run(context):
    with context as BINDER:
        item.@use@use()
`,
  },
  {
    name: "Go range variable",
    file: "main.go",
    source: `package main
type Outer struct{}
func (Outer) @member@use() {}
type Inner struct{}
func (Inner) @decoy@use() {}
func run(others []Inner) {
    item := Outer{}
    for _, BINDER := range others {
        _ = BINDER
        item.@use@use()
    }
    item.use()
}
`,
    resolvedShadow: "decoy",
  },
  {
    name: "Java lambda parameter over a field",
    file: "Main.java",
    source: `import java.util.List;
class Outer { void @member@use() {} }
class Inner { void @decoy@use() {} }
class Main {
    Outer item = new Outer();
    void run(List<Inner> others) {
        others.forEach(BINDER -> item.@use@use());
    }
}
`,
  },
  {
    name: "C++ structured binding",
    file: "main.cpp",
    source: `#include <utility>
struct Outer { void @member@use() {} };
struct Inner { void @decoy@use() {} };
void run(std::pair<Inner, int>& pair) {
    Outer item;
    {
        auto& [BINDER, n] = pair;
        item.@use@use();
    }
    item.use();
}
`,
  },
  {
    name: "Ruby block parameter",
    file: "main.rb",
    source: `class Outer
  def @member@use; end
end
class Inner
  def @decoy@use; end
end
def run(others)
  item = Outer.new
  others.each { |BINDER| item.@use@use }
  item.use
end
`,
  },
  {
    name: "Rust match binding",
    file: "main.rs",
    source: `struct Outer;
impl Outer { fn @member@apply(&self) {} }
struct Inner;
impl Inner { fn @decoy@apply(&self) {} }
fn run(value: Option<Inner>) {
    let item = Outer;
    match value {
        Some(BINDER) => { item.@use@apply(); }
        None => {}
    }
    item.apply();
}
`,
  },
  {
    name: "Swift optional binding with a typed source",
    file: "main.swift",
    source: `struct Outer { func @member@use() {} }
struct Inner { func @decoy@use() {} }
func run(_ source: Inner?) {
    let item = Outer()
    if let BINDER = source { item.@use@use() }
}
`,
    resolvedShadow: "decoy",
  },
  {
    name: "Swift capture of a typed value",
    file: "main.swift",
    source: `struct Outer { func @member@use() {} }
struct Inner { func @decoy@use() {} }
func run(_ source: Inner) {
    let item = Outer()
    _ = { [BINDER = source] in item.@use@use() }
}
`,
    resolvedShadow: "decoy",
  },
];

it.each(SHADOWS)("takes a receiver type only from its binding: $name", async (row) => {
  useTypeScriptEngine("a member of a known C or C++ value", / its binding: 'C\+\+ structured binding'/u);
  useTypeScriptEngine("a member of a known Java or Kotlin value", /\bJava\b/);
  const scratch = await mkTmpDir("cg-receiver-binding-");
  const root = path.join(scratch, "project");
  const disk = { cache: "disk", cacheDir: path.join(scratch, "cache"), threads: 1, logLevel: "silent" } as const;
  const memory = { cache: "memory", threads: 1, logLevel: "silent" } as const;
  try {
    for (const options of [memory, disk]) {
      for (const binding of ["other", "item", "other"]) {
        const fixture = markedFixture({ [row.file]: row.source.replaceAll("BINDER", binding) });
        await writeFiles(root, fixture.files);
        const cold = await receiverAnswers(await coldSnapshot(root), fixture);
        const target = binding === "item" ? row.resolvedShadow : "member";
        expect(cold.result).toBe(target ? cold.references[target]?.id : "not_found");
        expect(cold.edges).toEqual(target ? [{ caller: "run", target: cold.references[target]?.id }] : []);
        const isAlike = row.file.endsWith(".ts");
        for (const [key, answer] of Object.entries(cold.references)) {
          expect(answer).toMatchObject({
            coverage: target ? "complete" : "partial",
            safe: !!target && !isAlike,
            includes: target === key,
            edits: target === key,
          });
        }
        const warm = await buildProjectIndexIncremental(root, options);
        expect(await receiverAnswers(await snapshotOf(root, warm), fixture)).toEqual(cold);
        if (options.cache === "disk") {
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          const reopened = await buildProjectIndex(root, disk);
          expect(await receiverAnswers(await snapshotOf(root, reopened), fixture)).toEqual(cold);
        }
      }
    }
  } finally {
    closeDiskCacheDatabase(root, disk);
    clearMemoryCache();
    await rm(scratch, { recursive: true, force: true });
  }
});
