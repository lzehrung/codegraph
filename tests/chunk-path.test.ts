import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chunkFile, chunkIdAt, chunkPath, LANG_CONFIGS, type Chunk } from "../src/index.js";
import { createLinkedTempRoot, createTempRootRegistry, tryCreateDirectorySymlink } from "./helpers/filesystem.js";

const GREETER = [
  "/** Greets people. */",
  "export class Greeter {",
  '  prefix = "hi";',
  "  greet(name: string) {",
  "    return `${this.prefix} ${name}`;",
  "  }",
  "  bye() {",
  '    return "bye";',
  "  }",
  "}",
  "",
].join("\n");
// `b` starts in the middle of line 1, at the space before it.
const MID_LINE = "function a() { return 1; } function b() { return 2; }\nfunction c() { return 3; }\n";
const KLASS = ["class K {", "  one() {", "    return 1;", "  }", "", "  two() {", "    return 2;", "  }", "}", ""].join(
  "\n",
);

const roots = createTempRootRegistry();

afterEach(async () => {
  await roots.cleanup();
});

async function projectWith(files: Record<string, string>): Promise<string> {
  const root = await roots.create("codegraph-chunk-path-");
  for (const [file, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fsp.writeFile(path.join(root, file), text, "utf8");
  }
  return root;
}

function idOfChunkNamed(chunks: readonly Chunk[], name: string): string | undefined {
  return chunks.find((chunk) => chunk.names?.includes(name))?.id;
}

describe("chunkPath", () => {
  it("names the file by its root-relative path in every chunk and ID", async () => {
    const root = await projectWith({ "src/greeter.ts": GREETER });
    const options = { minTokens: 1, maxTokens: 24 };
    const expected = chunkFile({
      language: LANG_CONFIGS.typescript,
      source: GREETER,
      filePath: "src/greeter.ts",
      ...options,
    });

    const relative = await chunkPath({ root, file: path.join("src", "greeter.ts"), ...options });
    const absolute = await chunkPath({ root, file: path.join(root, "src", "greeter.ts"), ...options });

    expect(relative).toEqual(expected);
    expect(absolute).toEqual(expected);
    expect(relative.map((chunk) => [chunk.filePath, chunk.kind, chunk.names, chunk.depth])).toEqual([
      ["src/greeter.ts", "class", ["Greeter"], 0],
      ["src/greeter.ts", "method", ["greet"], 1],
      ["src/greeter.ts", "method", ["bye"], 1],
    ]);
    expect(relative.every((chunk) => chunk.id.startsWith("typescript:src/greeter.ts:"))).toBe(true);
  });

  it("gives two checkouts of a project the same chunks and IDs", async () => {
    const first = await projectWith({ "src/greeter.ts": GREETER });
    const second = await projectWith({ "src/greeter.ts": GREETER });

    const firstChunks = await chunkPath({ root: first, file: "src/greeter.ts", minTokens: 1, maxTokens: 24 });

    expect(await chunkPath({ root: second, file: "src/greeter.ts", minTokens: 1, maxTokens: 24 })).toEqual(firstChunks);
    expect(firstChunks).toHaveLength(3);
  });

  it("passes the layout through", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });
    const nested = chunkFile({
      language: LANG_CONFIGS.typescript,
      source: KLASS,
      filePath: "src/klass.ts",
      minTokens: 1,
      layout: "nested",
    });

    const partition = await chunkPath({ root, file: "src/klass.ts", minTokens: 1 });

    expect(await chunkPath({ root, file: "src/klass.ts", minTokens: 1, layout: "nested" })).toEqual(nested);
    expect(nested.map((chunk) => chunk.names)).toEqual([["K"], ["one"], ["two"]]);
    expect(partition.map((chunk) => chunk.names)).toEqual([["K"]]);
  });

  it("keeps the logical path under a root alias", async (context) => {
    const linked = await createLinkedTempRoot({
      realRootPrefix: "codegraph-chunk-path-real-",
      parentPrefix: "codegraph-chunk-path-alias-",
      linkName: "project",
    });
    if (!linked) {
      context.skip();
      return;
    }
    try {
      await fsp.mkdir(path.join(linked.realRoot, "src"));
      await fsp.writeFile(path.join(linked.realRoot, "src", "greeter.ts"), GREETER, "utf8");
      const expected = await chunkPath({ root: linked.realRoot, file: "src/greeter.ts" });

      const throughAlias = await chunkPath({ root: linked.linkedRoot, file: "src/greeter.ts" });
      // The real location as the file system resolves it: the temporary directory can itself sit behind a link.
      const physicalSpelling = await chunkPath({
        root: linked.linkedRoot,
        file: path.join(await fsp.realpath(linked.realRoot), "src", "greeter.ts"),
      });

      expect(throughAlias).toEqual(expected);
      expect(physicalSpelling).toEqual(expected);
      expect(new Set(throughAlias.map((chunk) => chunk.filePath))).toEqual(new Set(["src/greeter.ts"]));
    } finally {
      await fsp.rm(linked.parent, { recursive: true, force: true });
      await fsp.rm(linked.realRoot, { recursive: true, force: true });
    }
  });

  it("throws for a file outside the root, through a link too", async (context) => {
    const root = await projectWith({ "src/inside.ts": "export const inside = 1;\n" });
    const outside = await projectWith({ "outside.ts": "export const outside = 1;\n" });
    const outsideFile = path.join(outside, "outside.ts");

    await expect(chunkPath({ root, file: outsideFile })).rejects.toThrow(/outside project root/);
    await expect(chunkPath({ root, file: path.relative(root, outsideFile) })).rejects.toThrow(/outside project root/);
    await expect(chunkPath({ root, file: outsideFile, source: "export const given = 1;\n" })).rejects.toThrow(
      /outside project root/,
    );
    expect(await chunkPath({ root, file: "src/inside.ts" })).toHaveLength(1);

    if (!(await tryCreateDirectorySymlink(outside, path.join(root, "linked")))) {
      context.skip();
      return;
    }
    await expect(chunkPath({ root, file: "linked/outside.ts" })).rejects.toThrow(/outside project root/);
  });

  it("chunks the given source without reading the file", async () => {
    const root = await projectWith({ "src/stale.ts": "export const stale = 1;\n" });
    const source = "export function fresh() {\n  return 1;\n}\n";

    const given = await chunkPath({ root, file: "src/stale.ts", source, minTokens: 1 });
    const missing = await chunkPath({ root, file: "src/deleted.ts", source, minTokens: 1 });

    expect(given.map((chunk) => [chunk.filePath, chunk.text])).toEqual([["src/stale.ts", source]]);
    expect(missing.map((chunk) => [chunk.filePath, chunk.names])).toEqual([["src/deleted.ts", ["fresh"]]]);
    await expect(chunkPath({ root, file: ".", source })).rejects.toThrow(/project root, not a file/);
  });

  it("selects the language as codegraph chunk does", async () => {
    const root = await projectWith({
      "config.json": '{"port": 3000}\n',
      "guide.md": "# Guide\n\nInstall it.\n",
      "notes.txt": "def helper():\n    return 1\n",
    });

    const [json] = await chunkPath({ root, file: "config.json" });
    const [markdown] = await chunkPath({ root, file: "guide.md" });
    const [python] = await chunkPath({ root, file: "notes.txt", language: "python", minTokens: 1 });
    const [forcedText] = await chunkPath({ root, file: "notes.txt", language: "python", text: true });

    expect([json?.languageId, json?.mode, json?.fallback]).toEqual(["json", "text", undefined]);
    expect([markdown?.languageId, markdown?.fallback?.kind]).toEqual(["markdown", "no-grammar"]);
    expect([python?.languageId, python?.kind, python?.names]).toEqual(["python", "function", ["helper"]]);
    expect([forcedText?.languageId, forcedText?.mode, forcedText?.fallback]).toEqual(["python", "text", undefined]);
    await expect(chunkPath({ root, file: "notes.txt", language: "klingon" })).rejects.toThrow(
      'Unsupported language "klingon".',
    );
  });
});

describe("chunkIdAt", () => {
  it("finds a chunk that starts in the middle of a line", async () => {
    const root = await projectWith({ "src/mid-line.ts": MID_LINE });
    const options = { root, file: "src/mid-line.ts", minTokens: 1 };
    const chunks = await chunkPath(options);
    const [a, b, c] = ["a", "b", "c"].map((name) => idOfChunkNamed(chunks, name));
    expect(chunks.map((chunk) => [chunk.startLine, chunk.startOffset])).toEqual([
      [1, 0],
      [1, MID_LINE.indexOf(" function b")],
      [2, MID_LINE.indexOf("function c")],
    ]);

    expect(await chunkIdAt({ ...options, at: { offset: MID_LINE.indexOf("function b") } })).toBe(b);
    expect(await chunkIdAt({ ...options, at: { offset: MID_LINE.indexOf(" function b") } })).toBe(b);
    expect(await chunkIdAt({ ...options, at: { offset: MID_LINE.indexOf("return 1") } })).toBe(a);
    expect(await chunkIdAt({ ...options, at: { line: 1 } })).toBe(a);
    expect(await chunkIdAt({ ...options, at: { line: 2 } })).toBe(c);
  });

  it("finds the chunk that holds the whitespace between two chunks", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });
    // The class splits into its head and its methods; the blank line joins `one`, the indentation after it `two`.
    const options = { root, file: "src/klass.ts", minTokens: 1, maxTokens: 8 };
    const chunks = await chunkPath(options);
    const one = idOfChunkNamed(chunks, "one");
    const two = idOfChunkNamed(chunks, "two");
    const blankLine = KLASS.indexOf("\n\n") + 1;
    expect(one).toBeDefined();
    expect(two).toBeDefined();

    expect(await chunkIdAt({ ...options, at: { offset: blankLine - 1 } })).toBe(one);
    expect(await chunkIdAt({ ...options, at: { offset: blankLine } })).toBe(one);
    expect(await chunkIdAt({ ...options, at: { offset: blankLine + 1 } })).toBe(two);
    expect(await chunkIdAt({ ...options, at: { line: 5 } })).toBe(one);
    expect(await chunkIdAt({ ...options, at: { line: 6 } })).toBe(two);
  });

  it("finds the innermost chunk in the nested layout", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });
    const partition = { root, file: "src/klass.ts", minTokens: 1 };
    const nested = { ...partition, layout: "nested" as const };
    const nestedChunks = await chunkPath(nested);
    const klass = idOfChunkNamed(nestedChunks, "K");
    const one = idOfChunkNamed(nestedChunks, "one");
    const insideOne = KLASS.indexOf("return 1");
    expect(klass).toBeDefined();
    expect(one).toBeDefined();
    expect(one).not.toBe(klass);

    expect(await chunkIdAt({ ...nested, at: { offset: insideOne } })).toBe(one);
    expect(await chunkIdAt({ ...nested, at: { line: 2 } })).toBe(one);
    expect(await chunkIdAt({ ...nested, at: { line: 3 } })).toBe(one);
    expect(await chunkIdAt({ ...nested, at: { line: 1 } })).toBe(klass);
    expect(await chunkIdAt({ ...partition, at: { offset: insideOne } })).toBe(klass);
    expect(await chunkIdAt({ ...partition, at: { line: 3 } })).toBe(klass);
  });

  it("returns undefined outside the file and for a blank file", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS, "src/blank.ts": "  \n\n" });
    const options = { root, file: "src/klass.ts", minTokens: 1 };
    expect(await chunkIdAt({ ...options, at: { offset: KLASS.length - 1 } })).toBeDefined();
    expect(await chunkIdAt({ ...options, at: { line: 9 } })).toBeDefined();

    for (const at of [{ offset: -1 }, { offset: KLASS.length }, { line: 0 }, { line: 10 }]) {
      expect(await chunkIdAt({ ...options, at }), JSON.stringify(at)).toBeUndefined();
    }
    for (const at of [{ offset: 0 }, { line: 1 }]) {
      expect(await chunkIdAt({ root, file: "src/blank.ts", at }), JSON.stringify(at)).toBeUndefined();
    }
  });

  it("throws for a file outside the root", async () => {
    const root = await projectWith({ "src/klass.ts": KLASS });
    const outside = await projectWith({ "outside.ts": KLASS });

    await expect(chunkIdAt({ root, file: path.join(outside, "outside.ts"), at: { line: 1 } })).rejects.toThrow(
      /outside project root/,
    );
  });
});
