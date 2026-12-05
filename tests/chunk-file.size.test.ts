import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LANG_CONFIGS } from "../src/bootstrap/tree-sitter-languages.js";
import { chunkFile, type Chunk } from "../src/chunking/chunk-file.js";
import { chunkSFCFile } from "../src/chunking/chunk-sfc.js";
import { chunkTextFile } from "../src/chunking/chunk-text-file.js";
import { estimateTokens } from "../src/chunking/tokenizer.js";
import * as nativeRuntime from "../src/native/tree-sitter-native.js";
import type { NativeSingleQueryExecution } from "../src/native/tree-sitter-native.js";
import { chunksOf, expectChunkInvariants } from "./helpers/chunks.js";

const samplesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "languages", "samples");

/** `text` cut into consecutive pieces of `size` characters. */
function piecesOf(text: string, size: number): string[] {
  const pieces: string[] = [];
  for (let start = 0; start < text.length; start += size) pieces.push(text.slice(start, start + size));
  return pieces;
}

describe("chunk query size", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The chunks of `source` and every capture text that the chunk query copied out of the native runtime. */
  function chunksAndCopiedTexts(source: string): { chunks: Chunk[]; copiedTexts: string[] } {
    const runQuery = nativeRuntime.getNativeSingleQueryExecution;
    const executions: NativeSingleQueryExecution[] = [];
    vi.spyOn(nativeRuntime, "getNativeSingleQueryExecution").mockImplementation((...args) => {
      const execution = runQuery(...args);
      executions.push(execution);
      return execution;
    });

    const chunks = chunksOf("javascript", source, 150, 400);

    // Every declarator's match captures the whole statement; only the names it binds come back as text.
    const copiedTexts = new Set<string>();
    for (const match of executions[0]?.matches ?? []) {
      for (const capture of match.captures) if (capture.text) copiedTexts.add(`${capture.name} ${capture.text}`);
    }
    return { chunks, copiedTexts: [...copiedTexts].sort() };
  }

  /** `declarators` as one `var` statement, with the offset where each declarator starts. */
  function varStatement(declarators: readonly string[]): { source: string; starts: number[] } {
    const starts: number[] = [];
    let offset = "var ".length;
    for (const declarator of declarators) {
      starts.push(offset);
      offset += declarator.length + 1;
    }
    return { source: `var ${declarators.join(",")};\n`, starts };
  }

  /** The indexes of the declarators that start in `chunk`. */
  const heldBy = (chunk: Chunk, starts: readonly number[]) =>
    starts.flatMap((start, index) => (chunk.startOffset! <= start && start < chunk.endOffset! ? [index] : []));

  it("copies only declaration names from the chunk query for a statement of 4,000 declarators", () => {
    const names = Array.from({ length: 4000 }, (_, index) => `a${index}`);
    const { source, starts } = varStatement(names.map((name, index) => `${name}=function(){return ${index}}`));

    const { chunks, copiedTexts } = chunksAndCopiedTexts(source);

    expect(copiedTexts).toEqual(names.map((name) => `chunk.name ${name}`).sort());
    // A statement that binds several names is one `module_var` declaration without a name; over the budget, it splits
    // into pieces that each list the names whose declarators start in them, so every name is listed once.
    expect(chunks[0]).toMatchObject({ type: "module_var", kind: "variable", startLine: 1 });
    expect(chunks.length).toBeGreaterThan(1);
    const held = chunks.map((chunk) => heldBy(chunk, starts));
    expect(chunks.map((chunk) => chunk.names)).toEqual(held.map((indexes) => indexes.map((index) => names[index])));
    expect(chunks.flatMap((chunk) => chunk.names)).toEqual(names);
    // A piece is named only by a declarator it holds alone.
    expect(chunks.map((chunk) => chunk.name)).toEqual(
      held.map((indexes) => (indexes.length === 1 ? names[indexes[0]!] : undefined)),
    );
    expect(chunks.every((chunk) => chunk.tokenCount <= 400)).toBe(true);
    expectChunkInvariants(source, chunks, "4,000 declarators");
  });

  it("copies only the names of the destructured declarators of a statement, never their patterns", () => {
    // One identifier binding among thousands of patterns: every pattern is a binding too, and lists its names.
    const patterns = Array.from({ length: 4000 }, (_, index) =>
      index % 2 ? `[b${index}]=list` : `{b${index}}=object`,
    );
    const { source, starts } = varStatement(["first=function(){return 0}", ...patterns]);
    const names = ["first", ...patterns.map((_, index) => `b${index}`)];
    // A pattern's name follows its bracket; `first` is its declarator whole.
    const tokens = starts.map((start, index) => (index ? start + 1 : start));

    const { chunks, copiedTexts } = chunksAndCopiedTexts(source);

    expect(copiedTexts).toEqual(names.map((name) => `chunk.name ${name}`).sort());
    expect(chunks[0]).toMatchObject({ type: "module_var", kind: "variable", startLine: 1 });
    expect(chunks.length).toBeGreaterThan(1);
    // Each piece lists the names whose tokens lie in it; only `first`, alone in a piece, would name it.
    const held = chunks.map((chunk) => heldBy(chunk, tokens));
    expect(chunks.map((chunk) => chunk.names)).toEqual(held.map((indexes) => indexes.map((index) => names[index])));
    expect(chunks.flatMap((chunk) => chunk.names)).toEqual(names);
    const startsAlone = (chunk: Chunk, at: number) => held[at]!.length === 1 && heldBy(chunk, starts).length === 1;
    expect(chunks.map((chunk) => chunk.name)).toEqual(
      chunks.map((chunk, at) => (startsAlone(chunk, at) && held[at]![0] === 0 ? "first" : undefined)),
    );
    expect(chunks.every((chunk) => chunk.tokenCount <= 400)).toBe(true);
    expectChunkInvariants(source, chunks, "4,000 destructured declarators");
  });
});

describe("chunk character cap", () => {
  it("splits a line without whitespace at the character cap", () => {
    const entries = Array.from({ length: 60 }, (_, index) => `"key${index}":${index}`);
    const source = `{${entries.join(",")}}\n`;

    const chunks = chunkTextFile({ source, languageId: "json", maxChars: 100 });

    expect(chunks.map((chunk) => chunk.text)).toEqual(piecesOf(source, 100));
    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine])).toEqual(chunks.map(() => [1, 1]));
  });

  it("packs whole lines up to the character cap before splitting within a line", () => {
    const lines = Array.from({ length: 10 }, (_, index) => `line ${index} ${"y".repeat(20)}\n`);

    const chunks = chunkTextFile({ source: lines.join(""), maxChars: 100 });

    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.text])).toEqual([
      [1, 3, lines.slice(0, 3).join("")],
      [4, 6, lines.slice(3, 6).join("")],
      [7, 9, lines.slice(6, 9).join("")],
      [10, 10, lines[9]],
    ]);
  });

  it("never splits a surrogate pair or leaves a piece of only whitespace", () => {
    const emoji = chunkTextFile({ source: `${"\u{1F600}".repeat(30)}\n`, maxChars: 25 });
    const exact = chunkTextFile({ source: `${"x".repeat(200)}\n`, maxChars: 100 });

    // 25 code units would end inside a pair, so a piece holds 12 emoji.
    expect(emoji.map((chunk) => chunk.text)).toEqual([
      "\u{1F600}".repeat(12),
      "\u{1F600}".repeat(12),
      `${"\u{1F600}".repeat(6)}\n`,
    ]);
    // The newline after a line of exactly the cap goes with the line's last character.
    expect(exact.map((chunk) => chunk.text)).toEqual(["x".repeat(100), "x".repeat(99), "x\n"]);
  });

  it("splits a minified declaration into pieces of the cap that keep its name, the later ones under the first", () => {
    const values = Array.from({ length: 300 }, (_, index) => index).join(",");
    const source = `var data=[${values}];\n`;

    const chunks = chunkFile({ language: LANG_CONFIGS.javascript, source, filePath: "data.js", maxChars: 250 });

    expect(chunks.map((chunk) => [chunk.type, chunk.name, chunk.depth, chunk.text])).toEqual(
      piecesOf(source, 250).map((text, index) => ["module_var", "data", index ? 1 : 0, text]),
    );
    expect(chunks.slice(1).every((chunk) => chunk.parentId === chunks[0]?.id)).toBe(true);
  });

  it("splits a function of blank lines at the cap and tokenizes each character about once", () => {
    const blankLines = 12000;
    const source = `export function checksum(): number {\n${" \n".repeat(blankLines)}  return 173;\n}\n`;
    let calls = 0;
    let characters = 0;

    const chunks = chunksOf("typescript", source, 1, 320, (text) => {
      calls++;
      characters += text.length;
      return estimateTokens(text);
    });

    // The search index's 320 tokens allow 5,120 characters. The header takes 37 of them with 2,541 blank lines; the
    // rest of the blank lines fit no piece with the code, so three pieces of the cap hold only them.
    expect(
      chunks.map((chunk) => [
        chunk.type,
        chunk.name,
        chunk.depth,
        chunk.startLine,
        chunk.endLine,
        chunk.tokenCount,
        chunk.text.length,
      ]),
    ).toEqual([
      ["function", "checksum", 0, 1, 2542, 8, 5119],
      ["function", "checksum", 1, 2543, 5102, 0, 5120],
      ["function", "checksum", 1, 5103, 7662, 0, 5120],
      ["function", "checksum", 1, 7663, 10222, 0, 5120],
      ["function", "checksum", 1, 10223, 12002, 3, 3572],
      ["function", "checksum", 1, 12003, 12003, 1, 2],
    ]);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
    // The source is counted a few times at most, in a few dozen calls, however many blank lines it holds.
    expect(characters).toBeLessThan(3 * source.length);
    expect(calls * 20).toBeLessThan(blankLines);
  });

  it("keeps every chunk of the language and SFC samples within the cap", () => {
    for (const sampleFile of fs.readdirSync(samplesDir)) {
      const source = fs.readFileSync(path.join(samplesDir, sampleFile), "utf8");
      const extension = path.extname(sampleFile).slice(1);
      for (const minTokens of [1, 150]) {
        const label = `${sampleFile} at minTokens ${minTokens}`;
        let chunks: Chunk[];
        if (extension === "vue" || extension === "svelte") {
          chunks = chunkSFCFile({ source, filePath: sampleFile, framework: extension, minTokens, maxChars: 120 });
        } else {
          const language = LANG_CONFIGS[sampleFile.split(".")[0]!]!;
          chunks = chunkFile({ language, source, filePath: sampleFile, minTokens, maxChars: 120 });
        }
        expect(Math.max(...chunks.map((chunk) => chunk.text.length)), label).toBeLessThanOrEqual(120);
        // Merging joins only siblings under one parent, so the chunks still partition the source.
        expectChunkInvariants(source, chunks, label);
      }
    }
  });

  it("rejects a cap that cannot hold one character", () => {
    expect(() => chunkTextFile({ source: "\u{1F600}\n", maxChars: 1 })).toThrow(
      new RangeError("maxChars is smaller than one character"),
    );
  });
});

describe("text chunk blank lines", () => {
  const punctuation = "0,1,2,3,4,5,6,7,8,9,".repeat(3);

  it("joins a blank line before a minified line to the line's first piece at the default limits", () => {
    const array = `[${Array.from({ length: 250 }, (_, index) => index % 10).join(",")}]\n`;
    const chunks = chunkTextFile({ source: `\n${array}`, languageId: "json" });

    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount])).toEqual([
      [1, 2, 400],
      [2, 2, 101],
    ]);
    expect(chunks[0]?.text.startsWith("\n[0,1,2,")).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(`\n${array}`);
  });

  it("joins a blank line after a line split at maxTokens to the line's last piece", () => {
    const tail = chunkTextFile({ source: `${punctuation}\n\n`, maxTokens: 20 });

    expect(tail.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount, chunk.text])).toEqual([
      [1, 1, 20, punctuation.slice(0, 20)],
      [1, 1, 20, punctuation.slice(20, 40)],
      [1, 2, 20, `${punctuation.slice(40)}\n\n`],
    ]);
  });

  it("gives a blank line between two split lines to the piece before it", () => {
    const source = `${punctuation}\n\n${punctuation}\n`;
    const chunks = chunkTextFile({ source, maxTokens: 20 });

    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount])).toEqual([
      [1, 1, 20],
      [1, 1, 20],
      [1, 2, 20],
      [3, 3, 20],
      [3, 3, 20],
      [3, 3, 20],
    ]);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
  });

  it("keeps whole short lines and their blank lines together", () => {
    expect(chunkTextFile({ source: "one two three\n\nfour five\n" }).map((chunk) => chunk.text)).toEqual([
      "one two three\n\nfour five\n",
    ]);
  });

  it("keeps a blank line that does not fit an oversized line's last piece for the next line", () => {
    const shape = (source: string, options: { maxTokens?: number } = {}) => {
      const chunks = chunkTextFile({ source, ...options });
      expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
      return chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount, chunk.text.length]);
    };
    // 401 one-token characters, then a blank line that fits the next line exactly at the default 6,400 characters.
    expect(shape(`${"!".repeat(401)}\n${" ".repeat(6398)}\nx`)).toEqual([
      [1, 1, 400, 400],
      [1, 1, 1, 2],
      [2, 3, 1, 6400],
    ]);
    // One space less, and the blank line fits the oversized line's last piece instead.
    expect(shape(`${"!".repeat(401)}\n${" ".repeat(6397)}\nx`)).toEqual([
      [1, 1, 400, 400],
      [1, 2, 1, 6400],
      [3, 3, 1, 1],
    ]);
    expect(shape(`!!!!!\n${" ".repeat(62)}\nx`, { maxTokens: 4 })).toEqual([
      [1, 1, 4, 4],
      [1, 1, 1, 2],
      [2, 3, 1, 64],
    ]);
  });

  it("gives the blank lines after an oversized line to its last piece while they fit, and the rest to the next line", () => {
    // At 4 tokens and 16 characters, a line of ten `!` is over the budget and is split into pieces of four.
    const bang = "!".repeat(10);
    const source = [bang, " ", " ", "  ", bang, ...Array<string>(9).fill(" "), bang, "", "!!", " ", " ", ""].join("\n");

    const chunks = chunkTextFile({ source, maxTokens: 4, maxChars: 16 });

    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount, chunk.text])).toEqual([
      [1, 1, 4, "!!!!"],
      [1, 1, 4, "!!!!"],
      // The three blank lines fit the last piece, which ends with them.
      [1, 4, 2, "!!\n \n \n  \n"],
      [5, 5, 4, "!!!!"],
      [5, 5, 4, "!!!!"],
      // Six of the nine blank lines fit; the other three lead into the next oversized line.
      [5, 11, 2, "!!\n \n \n \n \n \n \n"],
      [12, 15, 4, " \n \n \n!!!!"],
      [15, 15, 4, "!!!!"],
      [15, 16, 2, "!!\n\n"],
      // A line within the budget starts a range of its own, and the blank lines after it join it.
      [17, 19, 2, "!!\n \n \n"],
    ]);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
  });

  it("splits a run of blank lines longer than maxChars between oversized lines into pieces of the cap", () => {
    const bang = "!".repeat(10);
    const source = `${[bang, ...Array<string>(30).fill(" "), bang, " ", "  ", "   ", bang, " ", " ", " "].join("\n")}\n`;

    const chunks = chunkTextFile({ source, maxTokens: 4, maxChars: 16 });

    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount, chunk.text])).toEqual([
      [1, 1, 4, "!!!!"],
      [1, 1, 4, "!!!!"],
      // Six blank lines fit the last piece; the other 24 fit no piece, so three pieces of the cap hold only them.
      [1, 7, 2, "!!\n \n \n \n \n \n \n"],
      [8, 15, 0, " \n".repeat(8)],
      [16, 23, 0, " \n".repeat(8)],
      [24, 31, 0, " \n".repeat(8)],
      [32, 32, 4, "!!!!"],
      [32, 32, 4, "!!!!"],
      [32, 35, 2, "!!\n \n  \n   \n"],
      [36, 36, 4, "!!!!"],
      [36, 36, 4, "!!!!"],
      [36, 39, 2, "!!\n \n \n \n"],
    ]);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
  });

  it("packs thousands of blank lines after oversized lines without tokenizing a piece for each blank line", () => {
    const work = (blankLines: number) => {
      const source = Array.from({ length: 3 }, () => `${"!".repeat(401)}\n${" \n".repeat(blankLines)}`).join("");
      let calls = 0;
      let characters = 0;
      const chunks = chunkTextFile({
        source,
        tokenizer: (text) => {
          calls++;
          characters += text.length;
          return estimateTokens(text);
        },
      });
      expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
      return {
        calls,
        characters,
        shape: chunks.map((chunk) => [chunk.startLine, chunk.endLine, chunk.tokenCount, chunk.text.length]),
      };
    };

    const small = work(4000);
    const large = work(16000);

    // 3,199 blank lines fill the last piece of each oversized line to the default 6,400 characters; the other 801 lead
    // into the next oversized line, and the 801 after the last one fit no piece.
    expect(small.shape).toEqual([
      [1, 1, 400, 400],
      [1, 3200, 1, 6400],
      [3201, 4002, 400, 2002],
      [4002, 7201, 1, 6400],
      [7202, 8003, 400, 2002],
      [8003, 11202, 1, 6400],
      [11203, 12003, 0, 1602],
    ]);
    // Four times the blank lines add pieces of the cap, not a tokenizer call or a re-tokenized piece for every line.
    expect(large.calls).toBeLessThan(small.calls * 2);
    expect(large.characters).toBeLessThan(small.characters * 2);
  });
});

describe("one long line", () => {
  it("chunks thousands of declarations on one line without searching the line for a line break at each gap", () => {
    for (const separator of [" ", ";"]) {
      const work = (count: number) => {
        const source = Array.from({ length: count }, (_, index) => `function f${index}(){return 1}`).join(separator);
        const isSource = (context: unknown) =>
          (typeof context === "string" || context instanceof String) && context.length === source.length;
        let characters = 0;
        const indexOf = vi.spyOn(String.prototype, "indexOf");
        const lastIndexOf = vi.spyOn(String.prototype, "lastIndexOf");
        try {
          const chunks = chunksOf("javascript", source, 1, 320, (text) => {
            characters += text.length;
            return estimateTokens(text);
          });
          expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
          expect(chunks.filter((chunk) => chunk.type === "function")).toHaveLength(count);
          const sourceSearches = [indexOf, lastIndexOf].flatMap((spy) =>
            spy.mock.calls.filter(([search], call) => search === "\n" && isSource(spy.mock.contexts[call])),
          );
          return { characters, sourceSearches: sourceSearches.length };
        } finally {
          indexOf.mockRestore();
          lastIndexOf.mockRestore();
        }
      };
      const small = work(1000);
      const large = work(4000);
      // Line breaks come from the file's table of them; a search of the whole line at each gap grew with its square.
      expect([small.sourceSearches, large.sourceSearches], JSON.stringify(separator)).toEqual([0, 0]);
      // Four times the declarations tokenize about four times the characters.
      expect(large.characters, JSON.stringify(separator)).toBeLessThan(small.characters * 5);
    }
  });
});

describe("default token estimate", () => {
  it("counts ASCII words and punctuation", () => {
    expect(estimateTokens("const total = add(a, b);")).toBe(10);
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens(" \t\r\n")).toBe(0);
  });

  it("counts each character outside ASCII on its own and a surrogate pair once", () => {
    expect(estimateTokens("// café 日本語 \u{1F600}")).toBe(8);
    // A no-break space is whitespace.
    expect(estimateTokens("a\u00a0b")).toBe(2);
  });

  it("counts a long identifier in pieces of 8 characters", () => {
    expect(estimateTokens("abcdefgh")).toBe(1);
    expect(estimateTokens("abcdefghi")).toBe(2);
    expect(estimateTokens("snake_case_name_2")).toBe(3);
    expect(estimateTokens("getUserAccountSettingsForCurrentSession")).toBe(5);
  });

  it("counts text with long runs of whitespace like the same text with one space for each run", () => {
    const texts = [
      `abc${" ".repeat(100)}def`,
      `abcdefgh${" ".repeat(40)}ijklmnop`,
      `const a = 1;\n${" \n".repeat(500)}const b = 2;`,
      `x${" ".repeat(31)}y${" ".repeat(32)}z${" ".repeat(33)}w`,
      `${" ".repeat(64)}start`,
      `end${" ".repeat(200)}`,
      `a${" ".repeat(20)}\u00a0${" ".repeat(20)}b`,
      `é${" ".repeat(50)}\u{1F600}${" \t".repeat(40)}!`,
    ];
    for (const text of texts) {
      expect(estimateTokens(text), JSON.stringify(text.slice(0, 24))).toBe(estimateTokens(text.replace(/\s+/gu, " ")));
    }
    expect(estimateTokens(" \n".repeat(100_000))).toBe(0);
    expect(estimateTokens(`${" \n".repeat(100_000)}x`)).toBe(1);
  });

  it("is the default token count of grammar and text chunks, and a tokenizer still replaces it", () => {
    const source = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const byDefault = chunkFile({ language: LANG_CONFIGS.typescript, source, minTokens: 1 });
    const byLength = chunkFile({
      language: LANG_CONFIGS.typescript,
      source,
      minTokens: 1,
      tokenizer: (text) => text.length,
    });

    expect(byDefault.map((chunk) => [chunk.type, chunk.name, chunk.tokenCount])).toEqual([["function", "add", 21]]);
    expect(byLength.map((chunk) => [chunk.type, chunk.name, chunk.tokenCount])).toEqual([["function", "add", 70]]);
    expect(chunkTextFile({ source: "alpha beta, gamma\n" }).map((chunk) => chunk.tokenCount)).toEqual([4]);
  });

  it("bounds a minified line by its punctuation without a character cap", () => {
    // A whitespace word count saw this line as one token.
    const entries = Array.from({ length: 200 }, (_, index) => `"k${index}":${index}`);
    const source = `{${entries.join(",")}}\n`;

    const chunks = chunkTextFile({ source, languageId: "json", maxTokens: 100, maxChars: Number.POSITIVE_INFINITY });

    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((chunk) => chunk.tokenCount <= 100 && chunk.tokenCount === estimateTokens(chunk.text))).toBe(
      true,
    );
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
  });
});
