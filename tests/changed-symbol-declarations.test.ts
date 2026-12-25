import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { analyzeImpactFromDiff, analyzeImpactStreaming } from "../src/impact/index.js";
import { buildProjectIndex } from "../src/index.js";
import { createCodegraphMcpHandlers } from "../src/mcp/server.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";
import { locateChangedSymbols } from "./helpers/changed-symbols.js";

type ChangedLineTarget = {
  name: string;
  /** The 1-based line whose edit changes the symbol. */
  line: number;
  /** Whether the symbol is a local or a parameter of a function. */
  functionScoped: boolean;
};

type LanguageCase = {
  label: string;
  file: string;
  source: string[];
  targets: ChangedLineTarget[];
};

const languageCases: LanguageCase[] = [
  {
    label: "TypeScript",
    file: "service.ts",
    source: [
      "export function topLevel(first: number): number {",
      "  const local = first + 1;",
      "  function nested(inner: number): number {",
      "    return inner;",
      "  }",
      "  return nested(local);",
      "}",
      "function privateHelper(arg: number) {",
      "  return arg;",
      "}",
      "export class Service {",
      "  run(value: number) {",
      "    return value;",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "topLevel", line: 1, functionScoped: false },
      { name: "local", line: 2, functionScoped: true },
      { name: "nested", line: 3, functionScoped: true },
      { name: "privateHelper", line: 8, functionScoped: false },
      { name: "Service", line: 11, functionScoped: false },
      { name: "run", line: 12, functionScoped: false },
    ],
  },
  {
    label: "JavaScript",
    file: "service.js",
    source: [
      "export function topLevel(first) {",
      "  const local = first + 1;",
      "  function nested(inner) {",
      "    return inner;",
      "  }",
      "  return nested(local);",
      "}",
      "export class Service {",
      "  run(value) {",
      "    const total = value;",
      "    return total;",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "topLevel", line: 1, functionScoped: false },
      { name: "local", line: 2, functionScoped: true },
      { name: "nested", line: 3, functionScoped: true },
      { name: "Service", line: 8, functionScoped: false },
      { name: "run", line: 9, functionScoped: false },
      { name: "total", line: 10, functionScoped: true },
    ],
  },
  {
    label: "Python",
    file: "service.py",
    source: [
      "def top_level(first):",
      "    local = first + 1",
      "    def nested(inner):",
      "        return inner",
      "    return nested(local)",
      "",
      "class Service:",
      "    def run(self, value):",
      "        total = value",
      "        return total",
      "",
    ],
    targets: [
      { name: "top_level", line: 1, functionScoped: false },
      { name: "local", line: 2, functionScoped: true },
      { name: "nested", line: 3, functionScoped: true },
      { name: "Service", line: 7, functionScoped: false },
      { name: "run", line: 8, functionScoped: false },
      { name: "total", line: 9, functionScoped: true },
    ],
  },
  {
    label: "Java",
    file: "Service.java",
    source: [
      "class Service {",
      "  int run(int value) {",
      "    int local = value;",
      "    return local;",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 2, functionScoped: false },
      { name: "value", line: 2, functionScoped: true },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "C#",
    file: "Service.cs",
    source: [
      "class Service {",
      "  int Run(int value) {",
      "    var local = value;",
      "    return local;",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "Run", line: 2, functionScoped: false },
      { name: "value", line: 2, functionScoped: true },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "Go",
    file: "service.go",
    source: ["package main", "func TopLevel(first int) int {", "  local := first + 1", "  return local", "}", ""],
    targets: [
      { name: "TopLevel", line: 2, functionScoped: false },
      { name: "first", line: 2, functionScoped: true },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "Kotlin",
    file: "Service.kt",
    source: [
      "class Service {",
      "  fun run(value: Int): Int {",
      "    val local = value",
      "    return local",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 2, functionScoped: false },
      { name: "value", line: 2, functionScoped: true },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "Rust",
    file: "service.rs",
    source: [
      "struct Service;",
      "impl Service {",
      "  fn run(&self, value: i32) -> i32 {",
      "    let local = value;",
      "    local",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 3, functionScoped: false },
      { name: "value", line: 3, functionScoped: true },
      { name: "local", line: 4, functionScoped: true },
    ],
  },
  {
    label: "Swift",
    file: "Service.swift",
    source: [
      "class Service {",
      "  func run(_ value: Int) -> Int {",
      "    let local = value",
      "    return local",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 2, functionScoped: false },
      { name: "value", line: 2, functionScoped: true },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "Ruby",
    file: "service.rb",
    source: ["class Service", "  def run(value)", "    local = value", "    local", "  end", "end", ""],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 2, functionScoped: false },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "C",
    file: "service.c",
    source: ["int top_level(int first) {", "  int local = first + 1;", "  return local;", "}", ""],
    targets: [
      { name: "top_level", line: 1, functionScoped: false },
      { name: "local", line: 2, functionScoped: true },
    ],
  },
  {
    label: "C++",
    file: "service.cpp",
    source: [
      "class Service {",
      "public:",
      "  int run(int value) {",
      "    int local = value;",
      "    return local;",
      "  }",
      "};",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 3, functionScoped: false },
      { name: "local", line: 4, functionScoped: true },
    ],
  },
  {
    label: "Zig",
    file: "service.zig",
    source: [
      "const Service = struct {",
      "  pub fn run(self: Service, value: i32) i32 {",
      "    const local = value;",
      "    return local;",
      "  }",
      "};",
      "",
    ],
    targets: [
      { name: "Service", line: 1, functionScoped: false },
      { name: "run", line: 2, functionScoped: false },
      { name: "local", line: 3, functionScoped: true },
    ],
  },
  {
    label: "PHP",
    file: "service.php",
    source: [
      "<?php",
      "class Service {",
      "  public function run($value) {",
      "    $local = $value;",
      "    return $local;",
      "  }",
      "}",
      "",
    ],
    targets: [
      { name: "Service", line: 2, functionScoped: false },
      { name: "run", line: 3, functionScoped: false },
    ],
  },
];

/** The edit of one source line, as a one-line hunk of the new file. */
function replaceLine(source: readonly string[], line: number) {
  return [{ oldStart: line, newStart: line, lines: ["-replaced", `+${source[line - 1]}`] }];
}

async function withProject(files: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkTmpDir("cg-changed-declarations-");
  try {
    for (const [file, text] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fsp.writeFile(path.join(root, file), text, "utf8");
    }
    await run(root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

describe("changed declarations: functionScoped", () => {
  it.each(languageCases)("$label marks locals and parameters and no other declaration", async (testCase) => {
    await withProject({ [testCase.file]: testCase.source.join("\n") }, async (root) => {
      const file = path.join(root, testCase.file).replace(/\\/g, "/");
      const index = await buildProjectIndex(root, { cache: "off" });

      for (const target of testCase.targets) {
        const changed = await locateChangedSymbols(index, file, replaceLine(testCase.source, target.line));
        const symbol = changed.find((candidate) => candidate.name === target.name);

        expect(symbol, `${target.name} at line ${target.line}`).toBeDefined();
        if (target.functionScoped) {
          expect(symbol?.functionScoped, target.name).toBe(true);
        } else {
          expect(symbol, target.name).not.toHaveProperty("functionScoped");
        }
      }
    });
  });

  it("reaches the full report, the compact report, and the stream", async () => {
    const source = languageCases[0]!.source;
    await withProject({ "lib.ts": source.join("\n") }, async (root) => {
      const index = await buildProjectIndex(root, { cache: "off" });
      const diffText = [
        "diff --git a/lib.ts b/lib.ts",
        "--- a/lib.ts",
        "+++ b/lib.ts",
        "@@ -2 +2 @@",
        "-  const local = 1;",
        `+${source[1]}`,
        "@@ -8 +8 @@",
        "-function privateHelper(arg: string) {",
        `+${source[7]}`,
        "",
      ].join("\n");
      const options = { provider: "raw" as const, diffText };

      const full = await analyzeImpactFromDiff(root, index, options);
      const compact = await analyzeImpactFromDiff(root, index, { ...options, compact: true });
      const streamed: Array<{ name: string; functionScoped?: boolean }> = [];
      for await (const chunk of analyzeImpactStreaming(root, index, { ...options, streamSummary: "light" })) {
        if (chunk.type === "changedSymbol") streamed.push(chunk.symbol);
      }

      const scopedByName = (symbols: Array<{ name: string; functionScoped?: boolean }>) =>
        Object.fromEntries(symbols.map((symbol) => [symbol.name, symbol.functionScoped === true]));
      expect(scopedByName(full.changedSymbols)).toEqual({ local: true, privateHelper: false, topLevel: false });
      expect(scopedByName(compact.changedSymbols)).toEqual({ local: true, privateHelper: false, topLevel: false });
      expect(scopedByName(streamed)).toEqual({ local: true, privateHelper: false, topLevel: false });
    });
  });

  it("reaches the MCP impact tool", async () => {
    const source = languageCases[0]!.source.join("\n");
    const root = await mkTmpDir("cg-changed-declarations-mcp-");
    try {
      runGit(root, ["init"]);
      runGit(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
      await fsp.writeFile(
        path.join(root, "lib.ts"),
        source.replace("const local = first + 1;", "const local = first;"),
      );
      runGit(root, ["add", "."]);
      runGit(root, ["commit", "-m", "base"]);
      const base = runGit(root, ["rev-parse", "HEAD"]);
      await fsp.writeFile(path.join(root, "lib.ts"), source);
      runGit(root, ["add", "."]);
      runGit(root, ["commit", "-m", "change"]);
      const handlers = createCodegraphMcpHandlers({ root });
      try {
        const impact = await handlers.impact({ base, head: "HEAD" });

        expect(impact.format).toBe("compact");
        expect(impact.changedSymbols.filter((symbol) => symbol.functionScoped).map((symbol) => symbol.name)).toEqual([
          "local",
        ]);
        expect(impact.changedSymbols.map((symbol) => symbol.name)).toContain("topLevel");
      } finally {
        handlers.dispose();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
