import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildSymbolGraphDetailed, type DetailedSymbolGraph } from "../src/graphs/symbol-graph-detailed.js";
import { buildProjectIndex, findReferences, goToDefinition } from "../src/index.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";

const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function project(prefix: string, files: Record<string, string>): Promise<{ root: string; index: ProjectIndex }> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  for (const [file, source] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source, "utf8");
  }
  const index = await buildProjectIndex(root, { cache: "off" });
  return { root, index };
}

function at(source: string, phrase: string, token = phrase, occurrence = 0): { line: number; column: number } {
  let from = 0;
  let phraseAt = -1;
  for (let index = 0; index <= occurrence; index += 1) {
    phraseAt = source.indexOf(phrase, from);
    if (phraseAt < 0) throw new Error(`missing ${phrase}`);
    from = phraseAt + phrase.length;
  }
  const tokenOffset = phrase.indexOf(token);
  if (tokenOffset < 0) throw new Error(`missing ${token} in ${phrase}`);
  const start = phraseAt + tokenOffset;
  const prefix = source.slice(0, start);
  const line = prefix.split("\n").length;
  const column = start - prefix.lastIndexOf("\n");
  return { line, column };
}

function fileIn(root: string, name: string): string {
  return path.join(root, name);
}

function baseName(file: string): string {
  return path.basename(file);
}

async function phpRoleImportProject() {
  const declarations = [
    "<?php",
    "namespace Lib;",
    "class Base {}",
    "function Base(): string { return 'function'; }",
    "const Base = 'constant';",
    "",
  ].join("\n");
  const functionOnly = [
    "<?php",
    "namespace FunctionOnly;",
    "use function Lib\\Base;",
    "function callIt() { return Base(); }",
    "function makeIt() { return new Base(); }",
    "function readIt() { return Base; }",
    "",
  ].join("\n");
  const constOnly = [
    "<?php",
    "namespace ConstOnly;",
    "use const Lib\\Base;",
    "function readIt() { return Base; }",
    "function callIt() { return Base(); }",
    "function makeIt() { return new Base(); }",
    "",
  ].join("\n");
  const { root, index } = await project("cg-php-role-import-", {
    "lib.php": declarations,
    "function-only.php": functionOnly,
    "const-only.php": constOnly,
  });
  return { root, index, declarations, functionOnly, constOnly };
}

describe("Ruby and PHP cross-file navigation", () => {
  it("resolves PHP new self, static, and parent, and leaves an unproven parent unresolved", async () => {
    const source = [
      "<?php",
      "class ParentDecoy {}",
      "class Base {",
      "  function __construct() {}",
      "}",
      "class Child extends Base {",
      "  function makeSelf() { return new self(); }",
      "  function makeStatic() { return new static(); }",
      "  function makeParent() { return new parent(); }",
      "  function makeFolded() { return new SELF(); }",
      "}",
      "class Orphan {",
      "  function makeParent() { return new parent(); }",
      "}",
      "function outside() { return new self(); }",
      "",
    ].join("\n");
    const { root, index } = await project("cg-", { "box.php": source });
    const file = fileIn(root, "box.php");
    const selfGoto = await goToDefinition(index, { file, ...at(source, "new self()", "self") });
    const staticGoto = await goToDefinition(index, { file, ...at(source, "new static()", "static") });
    const parentGoto = await goToDefinition(index, { file, ...at(source, "new parent()", "parent") });
    const foldedGoto = await goToDefinition(index, { file, ...at(source, "new SELF()", "SELF") });
    const orphanGoto = await goToDefinition(index, {
      file,
      ...at(source, "return new parent();", "parent", 1),
    });
    const outsideGoto = await goToDefinition(index, {
      file,
      ...at(source, "function outside() { return new self(); }", "self"),
    });
    expect(selfGoto.status).toBe("ok");
    expect(staticGoto.status).toBe("ok");
    expect(parentGoto.status).toBe("ok");
    expect(foldedGoto.status).toBe("ok");
    if (
      selfGoto.status !== "ok" ||
      staticGoto.status !== "ok" ||
      parentGoto.status !== "ok" ||
      foldedGoto.status !== "ok"
    ) {
      return;
    }
    expect(selfGoto.definition.range.start.line).toBe(6);
    expect(staticGoto.definition.range.start.line).toBe(6);
    expect(foldedGoto.definition.range.start.line).toBe(6);
    expect(parentGoto.definition.range.start.line).toBe(3);
    expect(parentGoto.definition.range.start.line).not.toBe(2);
    expect(orphanGoto.status).toBe("not_found");
    expect(outsideGoto.status).toBe("not_found");

    const graph = await buildSymbolGraphDetailed(index);
    const child = typeNode(graph, "box.php", "Child");
    const base = typeNode(graph, "box.php", "Base");
    const decoy = typeNode(graph, "box.php", "ParentDecoy");
    expect(edgeBetween(graph, functionNode(graph, "box.php", "makeSelf"), child, "instantiates")).toBe(true);
    expect(edgeBetween(graph, functionNode(graph, "box.php", "makeStatic"), child, "instantiates")).toBe(true);
    expect(edgeBetween(graph, functionNode(graph, "box.php", "makeStatic"), base, "instantiates")).toBe(false);
    const childParent = methodOf(graph, "box.php", "Child", "makeParent");
    expect(edgeBetween(graph, childParent, base, "instantiates")).toBe(true);
    expect(edgeBetween(graph, childParent, decoy, "instantiates")).toBe(false);
    expect(edgeBetween(graph, childParent, child, "instantiates")).toBe(false);
    const orphanMethod = methodOf(graph, "box.php", "Orphan", "makeParent");
    expect(graph.edges.some((edge) => edge.label === "instantiates" && edge.from === orphanMethod)).toBe(false);
    const outside = functionNode(graph, "box.php", "outside");
    expect(graph.edges.some((edge) => edge.label === "instantiates" && edge.from === outside)).toBe(false);
  });

  it("resolves a PHP base to the namespace class instead of a same-named local function", async () => {
    const base = ["<?php", "namespace Acme;", "class Base {}", ""].join("\n");
    const child = ["<?php", "namespace Acme;", "function Base() {}", "class Child extends Base {}", ""].join("\n");
    const orphan = ["<?php", "namespace Unrelated;", "function Base() {}", "class Orphan extends Base {}", ""].join(
      "\n",
    );
    const { root, index } = await project("cg-php-class-role-", {
      "base.php": base,
      "child.php": child,
      "orphan.php": orphan,
    });
    const resolved = await goToDefinition(index, {
      file: fileIn(root, "child.php"),
      ...at(child, "extends Base", "Base"),
    });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(baseName(resolved.definition.file)).toBe("base.php");
    expect(resolved.definition.range.start.line).toBe(3);
    const unresolved = await goToDefinition(index, {
      file: fileIn(root, "orphan.php"),
      ...at(orphan, "extends Base", "Base"),
    });
    expect(unresolved.status).toBe("not_found");

    const graph = await buildSymbolGraphDetailed(index);
    const childType = typeNode(graph, "child.php", "Child");
    const baseType = typeNode(graph, "base.php", "Base");
    const localFunction = functionNode(graph, "child.php", "Base");
    expect(edgeBetween(graph, childType, baseType, "extends")).toBe(true);
    expect(edgeBetween(graph, childType, localFunction, "extends")).toBe(false);
    const orphanType = typeNode(graph, "orphan.php", "Orphan");
    const orphanFunction = functionNode(graph, "orphan.php", "Base");
    expect(edgeBetween(graph, orphanType, orphanFunction, "extends")).toBe(false);
    expect(graph.edges.some((edge) => edge.from === orphanType && edge.label === "extends")).toBe(false);
  });

  it("does not instantiate a PHP function or constant imported without a class binding", async () => {
    const { root, index, functionOnly, constOnly } = await phpRoleImportProject();
    for (const [name, source] of [
      ["function-only.php", functionOnly],
      ["const-only.php", constOnly],
    ] as const) {
      const created = await goToDefinition(index, { file: fileIn(root, name), ...at(source, "new Base()", "Base") });
      expect(created.status, name).toBe("not_found");
    }

    const graph = await buildSymbolGraphDetailed(index);
    for (const name of ["function-only.php", "const-only.php"]) {
      const make = functionNode(graph, name, "makeIt");
      expect(
        graph.edges.some((edge) => edge.from === make && edge.label === "instantiates"),
        name,
      ).toBe(false);
    }
  });

  it("keeps PHP interface uses out of references to a same-file function with that name", async () => {
    const source = [
      "<?php",
      "namespace SameNs;",
      "interface Face { public function ping(): void; }",
      "function Face(): void {}",
      "class Child implements Face { public function ping(): void {} }",
      "",
    ].join("\n");
    const { root, index } = await project("cg-php-face-role-", { "same.php": source });
    const file = fileIn(root, "same.php");
    const resolved = await goToDefinition(index, { file, ...at(source, "implements Face", "Face") });
    expect(resolved.status).toBe("ok");
    if (resolved.status !== "ok") return;
    expect(resolved.definition.range.start.line).toBe(3);
    const graph = await buildSymbolGraphDetailed(index);
    expect(
      edgeBetween(graph, typeNode(graph, "same.php", "Child"), typeNode(graph, "same.php", "Face"), "implements"),
    ).toBe(true);

    const functionRefs = await findReferences(index, { file, ...at(source, "function Face", "Face") });
    expect(functionRefs.status).toBe("ok");
    if (functionRefs.status !== "ok") return;
    expect(functionRefs.referenceCoverage.state).toBe("complete");
    expect(functionRefs.references.map((reference) => reference.range.start.line)).toEqual([4]);

    const interfaceRefs = await findReferences(index, { file, ...at(source, "interface Face", "Face") });
    expect(interfaceRefs.status).toBe("ok");
    if (interfaceRefs.status !== "ok") return;
    expect(interfaceRefs.references.map((reference) => reference.range.start.line)).toContain(5);
    expect(interfaceRefs.references.map((reference) => reference.range.start.line)).not.toContain(4);
  });

  it("resolves same-file PHP function and constant names despite a colliding class", async () => {
    const source = [
      "<?php",
      "namespace SameNs;",
      "function Base(): string { return 'fn'; }",
      "const Base = 'const';",
      "class Base {}",
      "function call(): string { return Base(); }",
      "function readConst(): string { return Base; }",
      "class Only {}",
      "function missingCall(): mixed { return Only(); }",
      "function missingConst(): mixed { return Only; }",
      "",
    ].join("\n");
    const { root, index } = await project("cg-php-same-file-roles-", { "same.php": source });
    const file = fileIn(root, "same.php");
    const call = await goToDefinition(index, { file, ...at(source, "return Base();", "Base") });
    const constant = await goToDefinition(index, { file, ...at(source, "return Base;", "Base") });
    expect([call.status, constant.status]).toEqual(["ok", "ok"]);
    if (call.status !== "ok" || constant.status !== "ok") return;
    expect(call.definition.range.start.line).toBe(3);
    expect(constant.definition.range.start.line).toBe(4);
    for (const phrase of ["return Only();", "return Only;"]) {
      const missing = await goToDefinition(index, { file, ...at(source, phrase, "Only") });
      expect(missing.status, phrase).toBe("not_found");
    }

    const [functionRefs, constRefs] = await Promise.all([
      findReferences(index, { file, ...at(source, "function Base", "Base") }),
      findReferences(index, { file, ...at(source, "const Base", "Base") }),
    ]);
    expect(functionRefs.status).toBe("ok");
    expect(constRefs.status).toBe("ok");
    if (functionRefs.status !== "ok" || constRefs.status !== "ok") return;
    expect(functionRefs.references.map((reference) => reference.range.start.line)).toEqual([3, 6]);
    expect(constRefs.references.map((reference) => reference.range.start.line)).toEqual([4, 7]);

    const graph = await buildSymbolGraphDetailed(index);
    expect(
      edgeBetween(graph, functionNode(graph, "same.php", "call"), functionNode(graph, "same.php", "Base"), "calls"),
    ).toBe(true);
    const missingCaller = functionNode(graph, "same.php", "missingCall");
    expect(graph.edges.some((edge) => edge.from === missingCaller && edge.label === "calls")).toBe(false);
  });

  it("resolves PHP bare constant fetches and calls only through imports of their own role", async () => {
    const { root, index, declarations, functionOnly, constOnly } = await phpRoleImportProject();
    const wrongConstant = await goToDefinition(index, {
      file: fileIn(root, "function-only.php"),
      ...at(functionOnly, "return Base;", "Base"),
    });
    const wrongCall = await goToDefinition(index, {
      file: fileIn(root, "const-only.php"),
      ...at(constOnly, "return Base();", "Base"),
    });
    expect(wrongConstant.status).toBe("not_found");
    expect(wrongCall.status).toBe("not_found");
    const functionCall = await goToDefinition(index, {
      file: fileIn(root, "function-only.php"),
      ...at(functionOnly, "return Base();", "Base"),
    });
    const constantFetch = await goToDefinition(index, {
      file: fileIn(root, "const-only.php"),
      ...at(constOnly, "return Base;", "Base"),
    });
    expect(functionCall.status).toBe("ok");
    expect(constantFetch.status).toBe("ok");
    if (functionCall.status !== "ok" || constantFetch.status !== "ok") return;
    expect(functionCall.definition.range.start.line).toBe(at(declarations, "function Base", "Base").line);
    expect(constantFetch.definition.range.start.line).toBe(at(declarations, "const Base", "Base").line);
    const lib = fileIn(root, "lib.php");
    const functionRefs = await findReferences(index, { file: lib, ...at(declarations, "function Base", "Base") });
    const constRefs = await findReferences(index, { file: lib, ...at(declarations, "const Base", "Base") });
    expect(functionRefs.status).toBe("ok");
    expect(constRefs.status).toBe("ok");
    if (functionRefs.status !== "ok" || constRefs.status !== "ok") return;
    const functionUses = functionRefs.references
      .filter((reference) => baseName(reference.file) === "function-only.php" && reference.range.start.line >= 4)
      .map((reference) => reference.range.start.line);
    const constantUses = constRefs.references
      .filter((reference) => baseName(reference.file) === "const-only.php" && reference.range.start.line >= 4)
      .map((reference) => reference.range.start.line);
    expect(functionUses).toEqual([4]);
    expect(constantUses).toEqual([4]);

    const graph = await buildSymbolGraphDetailed(index);
    expect(
      edgeBetween(
        graph,
        functionNode(graph, "const-only.php", "callIt"),
        functionNode(graph, "lib.php", "Base"),
        "calls",
      ),
    ).toBe(false);
  });

  it("resolves PHP use by qualified name and rejects a required same-name decoy", async () => {
    const actual = ["<?php", "namespace App\\Utils;", "class UtilityClass {}", ""].join("\n");
    const decoy = ["<?php", "namespace Other;", "class Widget {}", ""].join("\n");
    const good = [
      "<?php",
      "namespace Client;",
      "use App\\Utils\\UtilityClass;",
      "class Good extends UtilityClass {}",
      "",
    ].join("\n");
    const bad = [
      "<?php",
      "namespace Client;",
      "require './decoy.php';",
      "use Missing\\Widget;",
      "class Bad extends Widget {}",
      "",
    ].join("\n");
    const { root, index } = await project("cg-php-use-qualified-", {
      "actual.php": actual,
      "decoy.php": decoy,
      "good.php": good,
      "bad.php": bad,
    });
    const bound = await goToDefinition(index, {
      file: fileIn(root, "good.php"),
      ...at(good, "extends UtilityClass", "UtilityClass"),
    });
    expect(bound.status).toBe("ok");
    if (bound.status !== "ok") return;
    expect(baseName(bound.definition.file)).toBe("actual.php");
    const unbound = await goToDefinition(index, {
      file: fileIn(root, "bad.php"),
      ...at(bad, "extends Widget", "Widget"),
    });
    expect(unbound.status).toBe("not_found");

    const graph = await buildSymbolGraphDetailed(index);
    const goodType = typeNode(graph, "good.php", "Good");
    const actualType = typeNode(graph, "actual.php", "UtilityClass");
    const badType = typeNode(graph, "bad.php", "Bad");
    const decoyType = typeNode(graph, "decoy.php", "Widget");
    expect(edgeBetween(graph, goodType, actualType, "extends")).toBe(true);
    expect(edgeBetween(graph, badType, decoyType, "extends")).toBe(false);
    expect(graph.edges.some((edge) => edge.from === badType && edge.label === "extends")).toBe(false);
  });
  it("treats PHP constructor promotions as properties and ignores plain and non-constructor promotions", async () => {
    const source = [
      "<?php",
      "class Box {",
      "  function readFirst() { return $this->x; }",
      "  function __construct(public int $x, int $plain) {}",
      "  function foo(public int $y) { return $this->y; }",
      "  function read($x) { return $this->x; }",
      "  function missing() { return $this->plain; }",
      "}",
      "class Other {",
      "  public $x;",
      "  function read() { return $this->x; }",
      "}",
      "",
    ].join("\n");
    const { root, index } = await project("cg-", { "box.php": source });
    const file = fileIn(root, "box.php");
    const propertyGoto = await goToDefinition(index, { file, ...at(source, "return $this->x;", "x", 1) });
    const earlyGoto = await goToDefinition(index, { file, ...at(source, "return $this->x;", "x") });
    const plainGoto = await goToDefinition(index, { file, ...at(source, "$this->plain", "plain") });
    const promotedMethodGoto = await goToDefinition(index, { file, ...at(source, "$this->y", "y") });
    const otherGoto = await goToDefinition(index, { file, ...at(source, "return $this->x;", "x", 2) });
    expect(propertyGoto.status).toBe("ok");
    expect(earlyGoto.status).toBe("ok");
    if (propertyGoto.status !== "ok" || earlyGoto.status !== "ok") return;
    expect(propertyGoto.definition.range.start.line).toBe(4);
    expect(earlyGoto.definition.range.start.line).toBe(4);
    expect(propertyGoto.definition.localName).toBe("$x");
    expect(plainGoto.status).toBe("not_found");
    expect(promotedMethodGoto.status).toBe("not_found");
    expect(otherGoto.status).toBe("ok");
    if (otherGoto.status !== "ok") return;
    expect(otherGoto.definition.range.start.line).toBe(10);

    const references = await findReferences(index, { file, ...at(source, "public int $x", "$x") });
    expect(references.status).toBe("ok");
    if (references.status !== "ok") return;
    const lines = references.references.map((reference) => reference.range.start.line);
    expect(lines).toContain(3);
    expect(lines).toContain(6);
    expect(lines).not.toContain(7);
    expect(lines).not.toContain(11);
    const module = [...index.byFile.values()].find((entry) => path.basename(entry.file) === "box.php");
    expect(module?.locals.some((local) => local.localName === "$y" && local.isMember)).toBe(false);
    const plain = module?.locals.find((local) => local.localName === "$plain");
    if (byEngine("a PHP variable", false, true)) expect(plain).toMatchObject({ functionScoped: true });
    else expect(plain).toBeUndefined();
  });

  it("resolves Ruby block parameters inside the block and not outside it", async () => {
    const source = [
      "def run",
      "  item = 1",
      "  [1, 2].each do |item|",
      "    item",
      "  end",
      "  [3].each { |item| item }",
      "  item",
      "end",
      "",
    ].join("\n");
    const { root, index } = await project("cg-", { "blocks.rb": source });
    const file = fileIn(root, "blocks.rb");
    const inner = await goToDefinition(index, { file, ...at(source, "    item", "item") });
    const param = await goToDefinition(index, { file, ...at(source, "do |item|", "item") });
    const after = await goToDefinition(index, { file, ...at(source, "  item\nend", "item") });
    const brace = await goToDefinition(index, { file, ...at(source, "item }", "item") });
    expect(inner.status).toBe("ok");
    expect(param.status).toBe("ok");
    expect(after.status).toBe("ok");
    expect(brace.status).toBe("ok");
    if (inner.status !== "ok" || param.status !== "ok" || after.status !== "ok" || brace.status !== "ok") return;
    expect(inner.definition.range.start.line).toBe(3);
    expect(param.definition.range.start.line).toBe(3);
    expect(inner.definition.range.start.column).toBe(param.definition.range.start.column);
    expect(after.definition.range.start.line).toBe(2);
    expect(brace.definition.range.start.line).toBe(6);
    expect(brace.definition.range.start.column).not.toBe(param.definition.range.start.column);

    const references = await findReferences(index, { file, ...at(source, "do |item|", "item") });
    expect(references.status).toBe("ok");
    if (references.status !== "ok") return;
    const lines = references.references.map((reference) => reference.range.start.line);
    expect(lines).toContain(3);
    expect(lines).toContain(4);
    expect(lines).not.toContain(2);
    expect(lines).not.toContain(6);
    expect(lines).not.toContain(7);
  });
});

function functionNode(graph: DetailedSymbolGraph, file: string, name: string): string {
  const matches = [...graph.nodes.values()].filter(
    (node) => node.kind === "function" && node.name === name && path.basename(node.file) === file,
  );
  expect(matches, `${name} in ${file}`).toHaveLength(1);
  return matches[0]?.id ?? "";
}

function methodOf(graph: DetailedSymbolGraph, file: string, owner: string, name: string): string {
  const owners = [...graph.nodes.values()].filter(
    (node) => node.kind !== "function" && node.name === owner && path.basename(node.file) === file,
  );
  expect(owners, owner).toHaveLength(1);
  const ownerId = owners[0]?.id ?? "";
  const methods = graph.edges
    .filter((edge) => edge.label === "member_of" && edge.to === ownerId)
    .map((edge) => graph.nodes.get(edge.from))
    .filter((node) => node?.kind === "function" && node.name === name);
  expect(methods, `${owner}.${name}`).toHaveLength(1);
  return methods[0]?.id ?? "";
}

function typeNode(graph: DetailedSymbolGraph, file: string, name: string): string {
  const matches = [...graph.nodes.values()].filter(
    (node) => node.kind !== "function" && node.name === name && path.basename(node.file) === file,
  );
  expect(matches, name).toHaveLength(1);
  return matches[0]?.id ?? "";
}

function edgeBetween(graph: DetailedSymbolGraph, from: string, to: string, label: string): boolean {
  return graph.edges.some((edge) => edge.from === from && edge.to === to && edge.label === label);
}

describe("Ruby scope-resolution class names follow their lexical nesting", () => {
  it("exports `class Inner::Tool` inside `module Outer` as Outer::Inner::Tool and `class ::Top` as Top", async () => {
    const use = ["require_relative 'defs'", "Outer::Inner::Tool.new", "Inner::Tool.new", "Top.new", ""];
    const { root, index } = await project("cg-ruby-scope-name-", {
      "defs.rb": "module Outer\n  module Inner\n  end\n  class Inner::Tool\n  end\n  class ::Top\n  end\nend\n",
      "use.rb": use.join("\n"),
    });
    const file = path.join(root, "use.rb").replace(/\\/g, "/");
    const at = async (line: number, token: string) =>
      await goToDefinition(index, { file, line, column: use[line - 1]!.lastIndexOf(token) + 1 });

    const nested = await at(2, "Tool");
    expect(nested.status).toBe("ok");
    if (nested.status === "ok") expect(nested.definition.range.start.line).toBe(4);
    // At the top level `Inner` is not defined, so `Inner::Tool` names nothing.
    expect((await at(3, "Tool")).status).toBe("not_found");
    const top = await at(4, "Top");
    expect(top.status).toBe("ok");
    if (top.status === "ok") expect(top.definition.range.start.line).toBe(6);
  });
});
