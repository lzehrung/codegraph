import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../src/index.js";
import { mkTmpDir, normalizeTestPath } from "./helpers/filesystem.js";
import { useTypeScriptEngine } from "./helpers/engine.js";
import {
  CSHARP_NEARER_RECEIVER_CASES,
  csharpNearerReceiverFixture,
  CSHARP_GENERIC_RECEIVER_FILES,
  CSHARP_QUALIFIED_RECEIVER_BOUNDARY_FILES,
  CSHARP_QUALIFIED_RECEIVER_TYPES,
  csharpQualifiedReceiverFixture,
} from "./helpers/csharp-qualified-receiver-fixture.js";

/**
 * Declared-type receiver proof: Kotlin companion-object factories and extension functions, C#
 * member calls on constructed nested or generic locals and through a `using` alias to a type,
 * member calls on explicitly typed parameters (Java, Kotlin, C#), and C++ member calls on an
 * explicitly typed local/pointer). Each case asserts goToDefinition, findReferences (including
 * `referenceCoverage.state`), and a `buildSymbolGraphDetailed` `calls` edge, plus a decoy that
 * must NOT match.
 */

const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(prefix: string, files: Record<string, string>) {
  const root = normalizeTestPath(await mkTmpDir(prefix));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  }
  const index = await buildProjectIndex(root, { cache: "off" });
  return { root, index, f: (rel: string) => normalizeTestPath(path.join(root, rel)) };
}

function locate(text: string, needle: string, occurrence = 0): { line: number; column: number } {
  let idx = -1;
  for (let i = 0; i <= occurrence; i += 1) {
    idx = text.indexOf(needle, idx + 1);
    if (idx < 0) throw new Error(`needle "${needle}" occurrence ${occurrence} not found`);
  }
  const before = text.slice(0, idx);
  const lastNewline = before.lastIndexOf("\n");
  return { line: before.split("\n").length, column: idx - lastNewline };
}

describe("declared-type receiver proof", () => {
  describe("member call on an explicitly typed parameter", () => {
    it("resolves Java void use(Greeter g) { g.hello(); } across files with an import", async () => {
      const declText = 'package a;\npublic class Greeter {\n  public String hello() { return "hi"; }\n}\n';
      const useText =
        "package b;\nimport a.Greeter;\npublic class User {\n  public String use(Greeter g) { return g.hello(); }\n}\n";
      const p = await fixture("cg-java-", { "a/Greeter.java": declText, "b/User.java": useText });

      const goto = await goToDefinition(p.index, { file: p.f("b/User.java"), ...locate(useText, "hello", 0) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(goto.definition.localName).toBe("hello");
        expect(goto.definition.range.start.line).toBe(3);
      }

      const refs = await findReferences(p.index, { file: p.f("a/Greeter.java"), ...locate(declText, "hello", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references).toHaveLength(2);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "hello");
      expect(calls).toHaveLength(1);
    });

    it("resolves C# member calls through a using-imported typed parameter", async () => {
      const declText = 'namespace A;\npublic class Greeter {\n  public string Hello() { return "hi"; }\n}\n';
      const useText =
        "using A;\nnamespace B;\npublic class User {\n  public string Use(Greeter g) { return g.Hello(); }\n}\n";
      const p = await fixture("cg-csharp-", { "a/Greeter.cs": declText, "b/User.cs": useText });

      const goto = await goToDefinition(p.index, { file: p.f("b/User.cs"), ...locate(useText, "Hello", 0) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);

      const refs = await findReferences(p.index, { file: p.f("a/Greeter.cs"), ...locate(declText, "Hello", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references).toHaveLength(2);
        expect(refs.referenceCoverage.state).toBe("complete");
      }
    });

    it("resolves Kotlin member calls through an imported typed parameter", async () => {
      const declText = 'package a\nclass Greeter {\n  fun hello(): String = "hi"\n}\n';
      const useText = "package b\nimport a.Greeter\nfun use(g: Greeter): String { return g.hello() }\n";
      const p = await fixture("cg-kotlin-", { "a/Greeter.kt": declText, "b/User.kt": useText });

      const goto = await goToDefinition(p.index, { file: p.f("b/User.kt"), ...locate(useText, "hello", 0) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);

      const refs = await findReferences(p.index, { file: p.f("a/Greeter.kt"), ...locate(declText, "hello", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") expect(refs.references).toHaveLength(2);
    });

    it("keeps a Java local's written type after an assignment, not a subclass override", async () => {
      const text = [
        "public class P {",
        '  static class Greeter { String hello() { return "hi"; } }',
        '  static class Other extends Greeter { String hello() { return "nope"; } }',
        "  static String use(Object raw) {",
        "    Greeter g = (Greeter) raw;",
        "    g = new Other();",
        "    return g.hello();",
        "  }",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-decoy-", { "P.java": text });
      const goto = await goToDefinition(p.index, { file: p.f("P.java"), ...locate(text, "hello", 2) });
      expect(goto).toMatchObject({ status: "ok", definition: { range: { start: { line: 2 } } } });
    });

    it("decoy: a generic type parameter T is not a proven receiver type", async () => {
      const text = [
        "public class Box<T> {",
        '  static class Other { String hello() { return "nope"; } }',
        "  String use(T item) {",
        "    return item.hello();",
        "  }",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-generic-decoy-", { "Box.java": text });
      const goto = await goToDefinition(p.index, { file: p.f("Box.java"), ...locate(text, "hello", 1) });
      expect(goto.status).toBe("not_found");
    });
  });

  describe("C++ member call on an explicitly typed local/pointer", () => {
    it("resolves a stack-local receiver (Box b; b.run();)", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const hpp = "class Box {\npublic:\n  int run();\n};\n";
      const cpp = '#include "box.hpp"\nint Box::run() { return 1; }\n';
      const use = '#include "box.hpp"\nint callWithLocal() {\n  Box b;\n  return b.run();\n}\n';
      const p = await fixture("cg-local-", { "box.hpp": hpp, "box.cpp": cpp, "use.cpp": use });

      const goto = await goToDefinition(p.index, { file: p.f("use.cpp"), ...locate(use, "run", 0) });
      expect(goto.status).toBe("ok");
      // C++ goToDefinition targets the class-body prototype (box.hpp), not the out-of-line
      // definition in box.cpp.
      if (goto.status === "ok") {
        expect(goto.definition.range.start.line).toBe(3);
        expect(path.basename(goto.definition.file)).toBe("box.hpp");
      }

      const refs = await findReferences(p.index, { file: p.f("box.cpp"), ...locate(cpp, "run", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.length).toBeGreaterThanOrEqual(3);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "run");
      expect(calls).toHaveLength(1);
    });

    it("resolves a pointer receiver (Box* p = raw; p->run();)", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const hpp = "class Box {\npublic:\n  int run();\n};\n";
      const cpp = '#include "box.hpp"\nint Box::run() { return 1; }\n';
      const use = '#include "box.hpp"\nint callWithPointer(Box* raw) {\n  Box* p = raw;\n  return p->run();\n}\n';
      const p = await fixture("cg-pointer-", { "box.hpp": hpp, "box.cpp": cpp, "use.cpp": use });

      const goto = await goToDefinition(p.index, { file: p.f("use.cpp"), ...locate(use, "run", 0) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(goto.definition.range.start.line).toBe(3);
        expect(path.basename(goto.definition.file)).toBe("box.hpp");
      }
    });

    it("decoy: an auto-deduced local from a factory method is not a proven receiver type", async () => {
      useTypeScriptEngine("a member of a known C or C++ value");
      const hpp = "class Box {\npublic:\n  int run();\n  static Box make();\n};\n";
      const cpp = '#include "box.hpp"\nint Box::run() { return 1; }\nBox Box::make() { return Box(); }\n';
      const use = '#include "box.hpp"\nint callWithAuto() {\n  auto b = Box::make();\n  return b.run();\n}\n';
      const p = await fixture("cg-auto-decoy-", { "box.hpp": hpp, "box.cpp": cpp, "use.cpp": use });
      const goto = await goToDefinition(p.index, { file: p.f("use.cpp"), ...locate(use, "run", 0) });
      expect(goto.status).toBe("not_found");
    });

    it("decoy: a same-named method on an unrelated type does not match a typed local of a different type", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const text = [
        "class Box {",
        "public:",
        "  int run();",
        "};",
        "class Widget {",
        "public:",
        "  int run();",
        "};",
        "int Box::run() { return 1; }",
        "int Widget::run() { return 2; }",
        "int use() {",
        "  Box b;",
        "  return b.run();",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-type-decoy-", { "use.cpp": text });
      const goto = await goToDefinition(p.index, { file: p.f("use.cpp"), ...locate(text, "run", 4) });
      expect(goto.status).toBe("ok");
      // Resolves to Box's own prototype (line 3), never Widget's (line 7) or either
      // out-of-line definition (lines 9-10).
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });
  });

  describe("Kotlin companion-object factory", () => {
    it("resolves Widget.create() to the companion-object member", async () => {
      const text =
        "class Widget(val id: Int) {\n  companion object {\n    fun create(): Widget = Widget(0)\n  }\n}\nfun use(): Widget = Widget.create()\n";
      const p = await fixture("cg-companion-", { "w.kt": text });

      const goto = await goToDefinition(p.index, { file: p.f("w.kt"), ...locate(text, "create", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);

      const refs = await findReferences(p.index, { file: p.f("w.kt"), ...locate(text, "create", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references).toHaveLength(2);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "create");
      expect(calls).toHaveLength(1);
    });

    it("decoy: a same-named instance member on another type is not the companion factory", async () => {
      const text = [
        "class Widget(val id: Int) {",
        "  companion object {",
        "    fun create(): Widget = Widget(0)",
        "  }",
        "}",
        "class Gadget(val id: Int) {",
        "  fun create(): Gadget = this",
        "}",
        "fun use(g: Gadget): Gadget = g.create()",
        "",
      ].join("\n");
      const p = await fixture("cg-decoy-", { "w.kt": text });
      const goto = await goToDefinition(p.index, { file: p.f("w.kt"), ...locate(text, "create", 2) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(7);
    });
  });

  describe("Kotlin extension function", () => {
    it("resolves w.describe() to fun Widget.describe() through a proven receiver", async () => {
      const text =
        'class Widget(val id: Int)\nfun Widget.describe(): String = "widget"\nfun use(): String {\n  val w = Widget(0)\n  return w.describe()\n}\n';
      const p = await fixture("cg-extension-", { "w.kt": text });

      const goto = await goToDefinition(p.index, { file: p.f("w.kt"), ...locate(text, "describe", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(2);

      const refs = await findReferences(p.index, { file: p.f("w.kt"), ...locate(text, "describe", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") expect(refs.references).toHaveLength(2);

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter(
        (edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "describe",
      );
      expect(calls).toHaveLength(1);
    });

    it("decoy: a receiver of an unrelated type with its own same-named member is not the extension function", async () => {
      const text = [
        "class Widget(val id: Int)",
        "class Gadget(val id: Int) {",
        '  fun describe(): String = "gadget"',
        "}",
        'fun Widget.describe(): String = "widget"',
        "fun use(): String {",
        "  val g = Gadget(0)",
        "  return g.describe()",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-decoy-", { "w.kt": text });
      const goto = await goToDefinition(p.index, { file: p.f("w.kt"), ...locate(text, "describe", 2) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });
  });

  describe("C# member call on a constructed nested/generic local", () => {
    it("resolves i.Value() for var i = new Outer.Inner();", async () => {
      const text =
        "public class Outer {\n  public class Inner {\n    public int Value() => 42;\n  }\n}\npublic class User {\n  public int Use() {\n    var i = new Outer.Inner();\n    return i.Value();\n  }\n}\n";
      const p = await fixture("cg-nested-", { "n.cs": text });

      const goto = await goToDefinition(p.index, { file: p.f("n.cs"), ...locate(text, "Value", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);

      const refs = await findReferences(p.index, { file: p.f("n.cs"), ...locate(text, "Value", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references).toHaveLength(2);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Value");
      expect(calls).toHaveLength(1);
    });

    it("resolves b.Get() for var b = new Box<int>();", async () => {
      const text =
        "public class Box<T> {\n  public T Item = default!;\n  public T Get() => Item;\n}\npublic class User {\n  public int Use() {\n    var b = new Box<int>();\n    return b.Get();\n  }\n}\n";
      const p = await fixture("cg-generic-", { "g.cs": text });

      const goto = await goToDefinition(p.index, { file: p.f("g.cs"), ...locate(text, "Get", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });

    it("decoy: a same-named member on an unrelated nested type does not match", async () => {
      const text = [
        "public class Outer {",
        "  public class Inner {",
        "    public int Value() => 42;",
        "  }",
        "}",
        "public class Other {",
        "  public class Nested {",
        "    public int Value() => 99;",
        "  }",
        "}",
        "public class User {",
        "  public int Use() {",
        "    var i = new Outer.Inner();",
        "    return i.Value();",
        "  }",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-decoy-", { "n.cs": text });
      const goto = await goToDefinition(p.index, { file: p.f("n.cs"), ...locate(text, "Value", 2) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });
  });

  describe("C# using alias to a concrete type", () => {
    it("resolves p.Sum() for PT p = new PT(); given using PT = N.Point;", async () => {
      const text =
        "using PT = N.Point;\nnamespace N {\n  public class Point {\n    public int Sum() => 1;\n  }\n}\nnamespace N {\n  public class User {\n    public int Use() {\n      PT p = new PT();\n      return p.Sum();\n    }\n  }\n}\n";
      const p = await fixture("cg-alias-", { "pt.cs": text });

      const goto = await goToDefinition(p.index, { file: p.f("pt.cs"), ...locate(text, "Sum", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(4);

      const refs = await findReferences(p.index, { file: p.f("pt.cs"), ...locate(text, "Sum", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references).toHaveLength(2);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Sum");
      expect(calls).toHaveLength(1);
    });

    it("resolves p.Sum() when namespace N is split across files and Point lives in one of them", async () => {
      const point = "namespace N {\n  public class Point {\n    public int Sum() => 1;\n  }\n}\n";
      const other = "namespace N {\n  public class Widget {\n    public int Sum() => 2;\n  }\n}\n";
      const decoy = "namespace M {\n  public class Point {\n    public int Sum() => 9;\n  }\n}\n";
      const use =
        "using PT = N.Point;\nnamespace Z {\n  public class User {\n    public int Use() {\n      PT p = new PT();\n      return p.Sum();\n    }\n  }\n}\n";
      const p = await fixture("cg-alias-split-", {
        "Point.cs": point,
        "Other.cs": other,
        "Decoy.cs": decoy,
        "Use.cs": use,
      });

      const aliasGoto = await goToDefinition(p.index, { file: p.f("Use.cs"), ...locate(use, "PT", 1) });
      expect(aliasGoto.status).toBe("ok");
      if (aliasGoto.status === "ok") {
        expect(normalizeTestPath(aliasGoto.definition.file)).toBe(p.f("Point.cs"));
        expect(aliasGoto.definition.localName).toBe("Point");
      }

      const goto = await goToDefinition(p.index, { file: p.f("Use.cs"), ...locate(use, "Sum", 0) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(normalizeTestPath(goto.definition.file)).toBe(p.f("Point.cs"));
        expect(goto.definition.range.start.line).toBe(3);
      }

      const refs = await findReferences(p.index, { file: p.f("Point.cs"), ...locate(point, "Sum", 0) });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.some((ref) => normalizeTestPath(ref.file) === p.f("Use.cs"))).toBe(true);
        expect(refs.references.some((ref) => normalizeTestPath(ref.file) === p.f("Decoy.cs"))).toBe(false);
        expect(refs.referenceCoverage.state).toBe("complete");
      }

      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Sum");
      expect(calls).toHaveLength(1);
      expect(normalizeTestPath(graph.nodes.get(calls[0]!.to)?.file ?? "")).toBe(p.f("Point.cs"));

      const fileTargets = p.index.graph.edges
        .filter((edge) => normalizeTestPath(edge.from) === p.f("Use.cs") && edge.to.type === "file")
        .map((edge) => normalizeTestPath(edge.to.type === "file" ? edge.to.path : ""));
      expect(fileTargets).toEqual([p.f("Point.cs")]);
    });

    it("control: a using namespace alias (using NS = N;) still resolves NS.Point", async () => {
      const text =
        "namespace N {\n  public class Point {\n    public int Sum() => 1;\n  }\n}\nusing NS = N;\nnamespace M {\n  public class User {\n    public int Use() {\n      NS.Point p = new NS.Point();\n      return p.Sum();\n    }\n  }\n}\n";
      const p = await fixture("cg-control-", { "pt.cs": text });
      const goto = await goToDefinition(p.index, { file: p.f("pt.cs"), ...locate(text, "Sum", 1) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });

    it("decoy: a same-named member on an unrelated type is not the aliased type", async () => {
      const text = [
        "namespace N {",
        "  public class Point {",
        "    public int Sum() => 1;",
        "  }",
        "}",
        "namespace N2 {",
        "  public class Other {",
        "    public int Sum() => 2;",
        "  }",
        "}",
        "using PT = N.Point;",
        "namespace N {",
        "  public class User {",
        "    public int Use() {",
        "      PT p = new PT();",
        "      return p.Sum();",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-decoy-", { "pt.cs": text });
      const goto = await goToDefinition(p.index, { file: p.f("pt.cs"), ...locate(text, "Sum", 2) });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(3);
    });
  });
  describe("declared field chains", () => {
    const cases = [
      {
        language: "ts",
        extension: "ts",
        member: "find",
        source: [
          "class Repo { find(): number { return 1; } }",
          "class Other { find(): number { return -1; } }",
          "class Middle { repo: Repo; }",
          "class Host { repo: Repo; middle: Middle; raw = new Repo(); run(a: Middle) {",
          "  this.repo.find();",
          "  this.middle.repo.find();",
          "  a.repo.find();",
          "  this.raw.find();",
          "} }",
        ].join("\n"),
      },
      {
        language: "java",
        extension: "java",
        member: "find",
        source: [
          "class Repo { int find() { return 1; } }",
          "class Other { int find() { return -1; } }",
          "class Middle { Repo repo; }",
          "class Host { Repo repo; Middle middle; Object raw; int run(Middle a) {",
          "  this.repo.find();",
          "  this.middle.repo.find();",
          "  a.repo.find();",
          "  return this.raw.find();",
          "} }",
        ].join("\n"),
      },
      {
        language: "csharp",
        extension: "cs",
        member: "Find",
        source: [
          "class Repo { public int Find() { return 1; } }",
          "class Other { public int Find() { return -1; } }",
          "class Middle { public Repo repo; }",
          "class Host { public Repo repo; public Middle middle; public object raw; public int Run(Middle a) {",
          "  this.repo.Find();",
          "  this.middle.repo.Find();",
          "  a.repo.Find();",
          "  return this.raw.Find();",
          "} }",
        ].join("\n"),
      },
      {
        language: "kotlin",
        extension: "kt",
        member: "find",
        source: [
          "class Repo {",
          "  fun find(): Int = 1",
          "}",
          "class Other {",
          "  fun find(): Int = -1",
          "}",
          "class Middle { val repo: Repo = Repo() }",
          "class Host {",
          "  val repo: Repo = Repo()",
          "  val middle: Middle = Middle()",
          "  val raw get() = Repo()",
          "  fun run(a: Middle): Int {",
          "    this.repo.find()",
          "    this.middle.repo.find()",
          "    a.repo.find()",
          "    return this.raw.find()",
          "  }",
          "}",
        ].join("\n"),
      },
    ];

    for (const { language, extension, member, source } of cases) {
      it(`resolves ${language} typed field hops without attributing unannotated or unrelated members`, async () => {
        useTypeScriptEngine("a member of a known Java or Kotlin value", /\bkotlin\b/);
        const filename = `fields.${extension}`;
        const p = await fixture(`cg-field-chain-${language}-`, { [filename]: source });
        const file = p.f(filename);
        const declaration = locate(source, `${member}(`);
        const decoy = locate(source, `${member}(`, 1);
        const expectedUses = [2, 3, 4].map((occurrence) => locate(source, `${member}(`, occurrence));
        const raw = locate(source, `${member}(`, 5);
        // In TypeScript the initializer proves the field of `Host` has type `Repo`.
        const rawIsProven = language === "ts";
        if (rawIsProven) expectedUses.push(raw);
        for (const use of expectedUses) {
          const result = await goToDefinition(p.index, { file, ...use });
          expect(result.status, `${language} receiver call at line ${use.line}`).toBe("ok");
          if (result.status === "ok") expect(result.definition.range.start.line).toBe(declaration.line);
        }
        if (!rawIsProven) expect((await goToDefinition(p.index, { file, ...raw })).status).toBe("not_found");

        const refs = await findReferences(p.index, { file, ...declaration });
        expect(refs.status).toBe("ok");
        if (refs.status === "ok") {
          for (const use of expectedUses) {
            expect(refs.references.some((ref) => ref.range.start.line === use.line)).toBe(true);
          }
          expect(refs.references.some((ref) => ref.range.start.line === decoy.line)).toBe(false);
          expect(refs.references.some((ref) => ref.range.start.line === raw.line)).toBe(rawIsProven);
        }
        const graph = await buildSymbolGraphDetailed(p.index);
        const calls = graph.edges.filter(
          (edge) =>
            edge.label === "calls" && graph.nodes.get(edge.from)?.name === (language === "csharp" ? "Run" : "run"),
        );
        expect(
          calls
            .filter((edge) => edge.to.endsWith(`::${member}::${source.indexOf(`${member}(`)}`))
            .map((edge) => edge.site?.range.start.line)
            .sort(),
        ).toEqual(expectedUses.map((use) => use.line));
        expect(
          calls.some((edge) =>
            edge.to.endsWith(`::${member}::${source.indexOf(`${member}(`, source.indexOf(`${member}(`) + 1)}`),
          ),
        ).toBe(false);
        expect(calls.some((edge) => edge.site?.range.start.line === raw.line)).toBe(rawIsProven);
      });
    }

    it("never resolves a C# qualified field type to a same-named type of the current namespace", async () => {
      const other = "namespace B { public class Repo { public int Find() { return 1; } } }\n";
      const source = [
        "namespace A {",
        "  public class Repo { public int Find() { return -1; } }",
        "  public class Host {",
        "    public B.Repo repo = new B.Repo();",
        "    public int Run() { return this.repo.Find(); }",
        "  }",
        "}",
        "",
      ].join("\n");
      const p = await fixture("cg-field-chain-qualified-cs-", { "B.cs": other, "Host.cs": source });
      const file = p.f("Host.cs");
      // `B.Repo` names namespace B; the last segment alone named the local decoy `A.Repo`.
      const result = await goToDefinition(p.index, { file, ...locate(source, "Find(", 1) });
      if (result.status === "ok") expect(path.basename(result.definition.file)).toBe("B.cs");
      const decoyLine = locate(source, "Find(").line;
      const refs = await findReferences(p.index, { file, ...locate(source, "Find(") });
      if (refs.status === "ok") {
        expect(
          refs.references.filter((ref) => ref.range.start.line !== decoyLine).map((ref) => ref.range.start.line),
        ).toEqual([]);
      }
      const graph = await buildSymbolGraphDetailed(p.index);
      const decoyId = `::Find::${source.indexOf("Find(")}`;
      expect(
        graph.edges.some(
          (edge) =>
            edge.label === "calls" &&
            graph.nodes.get(edge.from)?.name === "Run" &&
            edge.to.endsWith(decoyId) &&
            edge.to.includes("Host.cs"),
        ),
      ).toBe(false);
    });

    const shadowCases = [
      {
        language: "Java",
        files: {
          "decoy/Repo.java": "package decoy;\npublic class Repo { public int find() { return -1; } }\n",
          "app/Host.java": [
            "package app;",
            "import decoy.Repo;",
            "class Host<Repo> {",
            "  Repo repo;",
            "  int run() { return this.repo.find(); }",
            "}",
            "",
          ].join("\n"),
        },
        use: "app/Host.java",
        member: "find(",
      },
      {
        language: "TypeScript",
        files: {
          "host.ts": [
            "class Repo { find(): number { return -1; } }",
            "class Host<Repo> {",
            "  repo!: Repo;",
            "  run(): number { return this.repo.find(); }",
            "}",
            "",
          ].join("\n"),
        },
        use: "host.ts",
        member: "find(",
      },
      {
        language: "C#",
        files: {
          "Host.cs": [
            "public class Repo { public int Find() { return -1; } }",
            "public class Host<Repo> {",
            "  public Repo repo;",
            "  public int Run() { return this.repo.Find(); }",
            "}",
            "",
          ].join("\n"),
        },
        use: "Host.cs",
        member: "Find(",
      },
    ];
    for (const { language, files, use, member } of shadowCases) {
      it(`leaves a ${language} field typed by a shadowing type parameter unresolved`, async () => {
        const p = await fixture(`cg-field-chain-type-param-${language}-`, files);
        const source = files[use as keyof typeof files]!;
        const file = p.f(use);
        const result = await goToDefinition(p.index, {
          file,
          ...locate(source, member, source.split(member).length - 2),
        });
        expect(result.status).toBe("not_found");
        const graph = await buildSymbolGraphDetailed(p.index);
        const decoyCalls = graph.edges.filter(
          (edge) =>
            edge.label === "calls" &&
            ["run", "Run"].includes(graph.nodes.get(edge.from)?.name ?? "") &&
            graph.nodes.get(edge.to)?.name === member.slice(0, -1),
        );
        expect(decoyCalls).toEqual([]);
      });
    }
  });
});

describe("C# qualified receiver consumer agreement", () => {
  it.each(CSHARP_QUALIFIED_RECEIVER_TYPES)("agrees on %s receiver proofs and the namespace decoy", async (type) => {
    const data = csharpQualifiedReceiverFixture(type);
    const p = await fixture("cg-csharp-qualified-agreement-", data.files);
    const graph = await buildSymbolGraphDetailed(p.index);
    for (const file of ["Value.cs", "Other.cs"] as const) {
      const expected = file === "Value.cs" ? data.calls : [data.decoyCall];
      const calls = graph.edges.filter(
        (edge) =>
          edge.label === "calls" &&
          graph.nodes.get(edge.to)?.file === p.f(file) &&
          graph.nodes.get(edge.to)?.name === "Run",
      );
      expect(calls.map((edge) => edge.site?.range.start.line)).toEqual(expected);
      for (const line of expected) {
        const result = await goToDefinition(p.index, {
          file: p.f("Use.cs"),
          line,
          column: data.lines[line - 1]!.indexOf("Run") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(p.f(file));
      }
      const refs = await findReferences(p.index, {
        file: p.f(file),
        line: 1,
        column: data.files[file].indexOf("Run") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected qualified receiver references");
      expect(refs.referenceCoverage.state).toBe("complete");
      expect(
        refs.references.filter((site) => site.file === p.f("Use.cs")).map((site) => site.range.start.line),
      ).toEqual(expected);
    }
  });
});

describe("C# qualified receiver boundaries", () => {
  it("respects nearer namespaces while explicit aliases and global qualifiers bypass them", async () => {
    const p = await fixture("cg-csharp-qualified-shadow-", CSHARP_QUALIFIED_RECEIVER_BOUNDARY_FILES);
    const lines = CSHARP_QUALIFIED_RECEIVER_BOUNDARY_FILES["Use.cs"].split("\n");
    for (const [line, target] of [
      [4, "Shadow.cs"],
      [5, "Value.cs"],
      [6, "Value.cs"],
      [7, null],
    ] as const) {
      const result = await goToDefinition(p.index, {
        file: p.f("Use.cs"),
        line,
        column: lines[line - 1]!.indexOf("Run") + 1,
      });
      expect(result.status).toBe(target ? "ok" : "not_found");
      if (target && result.status === "ok") expect(result.definition.file).toBe(p.f(target));
    }
    const graph = await buildSymbolGraphDetailed(p.index);
    const calls = graph.edges
      .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Run")
      .map((edge) => [edge.site?.range.start.line, path.basename(graph.nodes.get(edge.to)!.file)]);
    expect(calls).toEqual([
      [4, "Shadow.cs"],
      [5, "Value.cs"],
      [6, "Value.cs"],
    ]);
    const refs = await findReferences(p.index, {
      file: p.f("Value.cs"),
      line: 1,
      column: CSHARP_QUALIFIED_RECEIVER_BOUNDARY_FILES["Value.cs"].indexOf("Run") + 1,
    });
    expect(refs.status).toBe("ok");
    if (refs.status !== "ok") throw new Error("Expected qualified boundary references");
    expect(refs.referenceCoverage.state).toBe("partial");
    expect(refs.references.filter((site) => site.file === p.f("Use.cs")).map((site) => site.range.start.line)).toEqual([
      5, 6,
    ]);
  });

  it.each(["peer", "using", "static"] as const)(
    "rejects bare and wrong-arity generic receiver types through %s",
    async (scope) => {
      const owner =
        scope === "static"
          ? "public class Outer { public class Prompt<T> { public int Count() => 1; } }"
          : "public class Prompt<T> { public int Count() => 1; }";
      const lines = [
        scope === "static" ? "using static Models.Outer;" : "using Models;",
        scope === "peer" ? "namespace Models;" : "namespace Client;",
        "public class Use {",
        "  public int Bare(Prompt obj) { return obj.Count(); }",
        "  public int Wrong(Prompt<int, int> obj) { return obj.Count(); }",
        "  public int Good(Prompt<int> obj) { return obj.Count(); }",
        "}",
        "",
      ];
      const p = await fixture("cg-csharp-receiver-arity-boundary-", {
        "Prompt.cs": `namespace Models; ${owner}\n`,
        "Use.cs": lines.join("\n"),
      });
      for (const line of [4, 5, 6]) {
        for (const token of ["Prompt", "Count"]) {
          const result = await goToDefinition(p.index, {
            file: p.f("Use.cs"),
            line,
            column: lines[line - 1]!.indexOf(token) + 1,
          });
          expect(result.status, `${scope}: ${line}:${token}`).toBe(line === 6 ? "ok" : "not_found");
          if (result.status === "ok") expect(result.definition.file).toBe(p.f("Prompt.cs"));
        }
      }
      const graph = await buildSymbolGraphDetailed(p.index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Count")
        .map((edge) => graph.nodes.get(edge.from)?.name);
      expect(calls).toEqual(["Good"]);
      const refs = await findReferences(p.index, {
        file: p.f("Prompt.cs"),
        line: 1,
        column: `namespace Models; ${owner}`.indexOf("Count") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.filter((ref) => ref.file === p.f("Use.cs")).map((ref) => ref.range.start.line)).toEqual([
          6,
        ]);
        expect(refs.referenceCoverage.state).toBe("partial");
      }
    },
  );

  it("keeps generic-qualified receiver types unresolved instead of selecting a namespace decoy", async () => {
    const p = await fixture("cg-csharp-generic-receiver-", CSHARP_GENERIC_RECEIVER_FILES);
    const lines = CSHARP_GENERIC_RECEIVER_FILES["Use.cs"].split("\n");
    for (const line of [2, 3, 4]) {
      const result = await goToDefinition(p.index, {
        file: p.f("Use.cs"),
        line,
        column: lines[line - 1]!.indexOf("Run") + 1,
      });
      expect(result.status).toBe("not_found");
    }
    const graph = await buildSymbolGraphDetailed(p.index);
    expect(graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Run")).toEqual(
      [],
    );
    const refs = await findReferences(p.index, {
      file: p.f("Decoy.cs"),
      line: 1,
      column: CSHARP_GENERIC_RECEIVER_FILES["Decoy.cs"].indexOf("Run") + 1,
    });
    expect(refs.status).toBe("ok");
    if (refs.status !== "ok") throw new Error("Expected generic receiver decoy references");
    expect(refs.referenceCoverage.state).toBe("partial");
    expect(refs.references.map((site) => site.file)).toEqual([p.f("Decoy.cs")]);
  });
});

describe("C# nearer qualified receiver roots", () => {
  it.each(CSHARP_NEARER_RECEIVER_CASES)("keeps $root bound to its $scope root", async ({ root, scope }) => {
    const data = csharpNearerReceiverFixture(root, scope);
    const p = await fixture("cg-csharp-nearer-receiver-", data.files);
    const graph = await buildSymbolGraphDetailed(p.index);
    for (const line of [...data.calls, data.globalCall]) {
      const target = line === data.globalCall ? "Global.cs" : data.target;
      const result = await goToDefinition(p.index, {
        file: p.f("Use.cs"),
        line,
        column: data.lines[line - 1]!.indexOf("Run") + 1,
      });
      expect(result.status).toBe(target ? "ok" : "not_found");
      if (target && result.status === "ok") expect(result.definition.file).toBe(p.f(target));
    }
    const calls = graph.edges
      .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Run")
      .map((edge) => [edge.site?.range.start.line, path.basename(graph.nodes.get(edge.to)!.file)]);
    const expected = data.target ? data.calls.map((line) => [line, data.target]) : [];
    expect(calls).toEqual([...expected, [data.globalCall, "Global.cs"]]);
    for (const declaration of [{ file: "Global.cs", line: 1 } as const, data.declaration]) {
      const global = declaration.file === "Global.cs";
      const refs = await findReferences(p.index, {
        file: p.f(declaration.file),
        line: declaration.line,
        column: data.files[declaration.file].split("\n")[declaration.line - 1]!.indexOf("Run") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected nearer receiver references");
      expect(refs.referenceCoverage.state).toBe(data.target ? "complete" : "partial");
      let expectedLines = data.target ? data.calls : [];
      if (global) expectedLines = [data.globalCall];
      const useSites = refs.references.filter((site) => site.file === p.f("Use.cs"));
      expect(
        useSites.filter((site) => site.range.start.line !== declaration.line).map((site) => site.range.start.line),
      ).toEqual(expectedLines);
    }
  });
});

describe("rest and variadic parameters hold a collection of their type", () => {
  it("leaves a TypeScript rest parameter's array method unresolved and resolves a plain parameter's method", async () => {
    const text = [
      "class Item { reverse(): number { return 1; } }",
      "class Decoy { reverse(): number { return 2; } }",
      "export function many(...xs: Item[]): unknown { return xs.reverse(); }",
      "export function one(x: Item): number { return x.reverse(); }",
      "",
    ].join("\n");
    const p = await fixture("cg-ts-rest-", { "m.ts": text });
    const file = p.f("m.ts");
    // The rest parameter is an array: its `reverse` is `Array.reverse`, never `Item.reverse`.
    expect((await goToDefinition(p.index, { file, ...locate(text, "reverse", 2) })).status).toBe("not_found");
    const plain = await goToDefinition(p.index, { file, ...locate(text, "reverse", 3) });
    expect(plain.status).toBe("ok");
    if (plain.status === "ok") expect(plain.definition.range.start.line).toBe(1);
    const refs = await findReferences(p.index, { file, ...locate(text, "reverse", 0) });
    expect(refs.status).toBe("ok");
    if (refs.status === "ok") {
      expect(refs.references.map((reference) => reference.range.start.line).sort()).toEqual([1, 4]);
    }
  });

  it("leaves a Go variadic parameter's receiver unresolved and resolves a plain parameter's method", async () => {
    const text = [
      "package main",
      "",
      "type Item struct{}",
      "func (Item) Len() int { return 1 }",
      "type Decoy struct{}",
      "func (Decoy) Len() int { return 2 }",
      "// A variadic parameter is a slice, which has no methods: the call is not valid Go, and must name no declaration.",
      "func many(xs ...Item) int { return xs.Len() }",
      "func one(x Item) int { return x.Len() }",
      "",
    ].join("\n");
    const p = await fixture("cg-go-variadic-", { "main.go": text });
    const file = p.f("main.go");
    expect((await goToDefinition(p.index, { file, ...locate(text, "Len", 2) })).status).toBe("not_found");
    const plain = await goToDefinition(p.index, { file, ...locate(text, "Len", 3) });
    expect(plain.status).toBe("ok");
    if (plain.status === "ok") expect(plain.definition.range.start.line).toBe(4);
    const refs = await findReferences(p.index, { file, ...locate(text, "Len", 0) });
    expect(refs.status).toBe("ok");
    if (refs.status === "ok") {
      const lines = refs.references.map((reference) => reference.range.start.line);
      // Go lists a same-named method of another type as a candidate, but never the variadic parameter's call.
      expect(lines).toContain(9);
      expect(lines).not.toContain(8);
    }
  });
});
