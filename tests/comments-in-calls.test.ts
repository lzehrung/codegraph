import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSymbolGraphDetailed } from "../src/graphs/symbol-graph-detailed.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { buildProjectIndex, findReferences, goToDefinition } from "../src/index.js";
import { withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import {
  BLOCK_COMMENT,
  itemsAt,
  LINE_COMMENT,
  listWithComment,
  type CommentPlace,
} from "./helpers/comment-placement.js";

/**
 * Each row writes four functions, one per place a comment can sit in the parentheses of the declaration and of the call.
 * The call has as many arguments as the declaration has parameters, and an overloading language also declares a plain
 * overload with one more parameter, which a counted comment would make the call match.
 */
type Row = {
  file: string;
  declare: (name: string, params: string) => string;
  param: (position: number) => string;
  /** A function that calls `name` with `args`. */
  call: (name: string, args: string) => string;
  wrap?: (body: string) => string;
  overloads?: boolean;
  /** The comment spellings the language has besides none. */
  comments: Record<string, string>;
};

const SLASH_COMMENTS = { block: BLOCK_COMMENT, line: LINE_COMMENT };
const HASH_COMMENTS = { line: "# flag\n" };
const inClass = (body: string): string => `class A {\n${body}\n}\n`;
const typed = (position: number): string => `int p${position}`;
const cLike = {
  declare: (name: string, params: string) => `int ${name}(${params}) { return 1; }`,
  param: typed,
  call: (name: string, args: string) => `int use${name}() { return ${name}(${args}); }`,
  comments: SLASH_COMMENTS,
};
const script = (file: string, param: Row["param"]): Row => ({
  file,
  declare: (name, params) => `function ${name}(${params}) { return 1; }`,
  param,
  call: (name, args) => `function use${name}() { return ${name}(${args}); }`,
  comments: SLASH_COMMENTS,
});

const ROWS: Record<string, Row> = {
  java: { ...cLike, file: "A.java", wrap: inClass, overloads: true },
  csharp: { ...cLike, file: "A.cs", wrap: inClass, overloads: true },
  cpp: { ...cLike, file: "a.cpp", wrap: (body) => `struct A {\n${body}\n};\n`, overloads: true },
  c: { ...cLike, file: "a.c" },
  kotlin: {
    file: "A.kt",
    declare: (name, params) => `fun ${name}(${params}): Int = 1`,
    param: (position) => `p${position}: Int`,
    call: (name, args) => `fun use${name}(): Int = ${name}(${args})`,
    wrap: inClass,
    overloads: true,
    comments: SLASH_COMMENTS,
  },
  swift: {
    file: "A.swift",
    declare: (name, params) => `func ${name}(${params}) -> Int { return 1 }`,
    param: (position) => `_ p${position}: Int`,
    call: (name, args) => `func use${name}() -> Int { return ${name}(${args}) }`,
    wrap: inClass,
    overloads: true,
    comments: SLASH_COMMENTS,
  },
  rust: {
    file: "a.rs",
    declare: (name, params) => `fn ${name}(${params}) -> i32 { 1 }`,
    param: (position) => `p${position}: i32`,
    call: (name, args) => `fn use${name}() -> i32 { ${name}(${args}) }`,
    comments: SLASH_COMMENTS,
  },
  go: {
    file: "a.go",
    declare: (name, params) => `func ${name}(${params}) int { return 1 }`,
    param: (position) => `p${position} int`,
    call: (name, args) => `func use${name}() int { return ${name}(${args}) }`,
    wrap: (body) => `package a\n${body}\n`,
    comments: SLASH_COMMENTS,
  },
  typescript: script("a.ts", (position) => `p${position}: number`),
  tsx: script("a.tsx", (position) => `p${position}: number`),
  javascript: script("a.js", (position) => `p${position}`),
  php: {
    file: "a.php",
    declare: (name, params) => `function ${name}(${params}) { return 1; }`,
    param: (position) => `$p${position}`,
    call: (name, args) => `function use${name}() { return ${name}(${args}); }`,
    wrap: (body) => `<?php\n${body}\n`,
    comments: { ...SLASH_COMMENTS, hash: "# flag\n" },
  },
  python: {
    file: "a.py",
    declare: (name, params) => `def ${name}(${params}):\n    return 1`,
    param: (position) => `p${position}`,
    call: (name, args) => `def use${name}():\n    return ${name}(${args})`,
    comments: HASH_COMMENTS,
  },
  ruby: {
    file: "a.rb",
    declare: (name, params) => `def ${name}(${params})\n  1\nend`,
    param: (position) => `p${position}`,
    call: (name, args) => `def use${name}\n  ${name}(${args})\nend`,
    comments: HASH_COMMENTS,
  },
  zig: {
    file: "a.zig",
    declare: (name, params) => `fn ${name}(${params}) i32 { return 1; }`,
    param: (position) => `p${position}: i32`,
    call: (name, args) => `fn use${name}() i32 { return ${name}(${args}); }`,
    comments: { line: "// flag\n" },
  },
};

const FUNCTIONS: ReadonlyArray<{ name: string; place: CommentPlace }> = [
  { name: "fFirst", place: "first" },
  { name: "fMiddle", place: "middle" },
  { name: "fLast", place: "last" },
  { name: "fOnly", place: "only" },
];

type Spot = { line: number; column: number };

/** Each language has one case without comments, one with them in both, and one each with the comment on one side. */
function casesOf(row: Row): Array<[string, string, boolean, boolean]> {
  const styles = Object.entries(row.comments);
  const [firstStyle, firstComment] = styles[0]!;
  return [
    ["no comment", "", false, false],
    ...styles.map(([style, comment]): [string, string, boolean, boolean] => [
      `${style} comments in the declaration and the call`,
      comment,
      true,
      true,
    ]),
    [`${firstStyle} comments in the declaration only`, firstComment, true, false],
    [`${firstStyle} comments in the call only`, firstComment, false, true],
  ];
}

describe.each(Object.entries(ROWS))("comments in %s calls and parameter lists", (_language, row) => {
  it.each(casesOf(row))("resolves calls with %s", async (_title, comment, inDeclaration, inCall) => {
    const functions = FUNCTIONS.map(({ name, place }) => {
      const count = place === "only" ? 0 : 2;
      const narrow = row.declare(name, listWithComment(itemsAt(place, row.param), place, inDeclaration ? comment : ""));
      const wider = row.declare(name, [...itemsAt(place, row.param), row.param(count + 1)].join(", "));
      const call = row.call(name, listWithComment(itemsAt(place, String), place, inCall ? comment : ""));
      return { name, narrow, wider: row.overloads ? wider : undefined, call };
    });
    const body = functions.flatMap(({ wider, narrow, call }) => [wider, narrow, call]).filter(Boolean);
    const source = (row.wrap ?? ((text) => `${text}\n`))(body.join("\n"));
    const spot = (text: string, name: string): Spot => {
      const offset = source.indexOf(text) + text.search(new RegExp(`\\b${name}\\(`));
      const before = source.slice(0, offset).split("\n");
      return { line: before.length, column: before.at(-1)!.length + 1 };
    };
    await withBatch3Fixture("cg-call-comments-", { [row.file]: source }, async ({ root }) => {
      const file = path.join(root, row.file);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const targets: string[] = [];
      for (const { name, narrow, wider, call } of functions) {
        const use = spot(call, name);
        const declaration = spot(narrow, name);
        const target = await goToDefinition(index, { file, ...use });
        expect(target, name).toMatchObject({ status: "ok", definition: { range: { start: declaration } } });
        if (target.status === "ok") targets.push(defNodeId(target.definition));
        const references = await findReferences(index, { file, ...declaration });
        expect(references, name).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
        const linesOf = (result: typeof references): number[] =>
          result.status === "ok" ? result.references.map(({ range }) => range.start.line) : [];
        expect(linesOf(references), name).toContain(use.line);
        if (!wider) continue;
        const widerReferences = await findReferences(index, { file, ...spot(wider, name) });
        expect(widerReferences, name).toMatchObject({ status: "ok" });
        expect(linesOf(widerReferences), name).not.toContain(use.line);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges.filter((edge) => edge.label === "calls").map((edge) => edge.to);
      expect(calls.sort()).toEqual(targets.sort());
    });
  });
});

describe("comments among Swift argument labels", () => {
  it.each([
    ["first", "/* flag */ a: 1, b: 2"],
    ["between labels", "a: 1, /* flag */ b: 2"],
    ["last", "a: 1, b: 2 /* flag */"],
    ["on a line of their own", "a: 1,\n      // flag\n      b: 2"],
  ])("picks the overload that the labels name with a comment %s", async (_place, args) => {
    const source = [
      "class A {",
      "  func f(a: Int, b: Int) -> Int { return 1 }",
      "  func f(a: Int, c: Int) -> Int { return 2 }",
      `  func run() -> Int { return f(${args}) }`,
      "}",
      "",
    ].join("\n");
    await withBatch3Fixture("cg-swift-label-comments-", { "A.swift": source }, async ({ root }) => {
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const use = source.split("\n").findIndex((line) => line.includes("return f(")) + 1;
      const column = source.split("\n")[use - 1]!.indexOf("f(") + 1;
      const target = await goToDefinition(index, { file: path.join(root, "A.swift"), line: use, column });
      expect(target).toMatchObject({ status: "ok", definition: { range: { start: { line: 2 } } } });
    });
  });
});
