import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { captureCli, runCliOrThrow, stripCliProgressLines } from "./helpers/cli.js";
import type { Chunk } from "../src/chunking/types.js";
import { runCli } from "../src/cli.js";
import { appendDuplicateLeadSummary, collectDuplicateLeadSummary } from "../src/duplicates-leads.js";
import { buildProjectIndex, findDuplicateContext, findDuplicateContexts, findDuplicates } from "../src/index.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
  getNativeDuplicateTokens,
  isNativeDuplicateTokenizationAvailable,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import { DUPLICATE_IDENTIFIER_KEYWORDS } from "../src/duplicate-keywords.js";
import { normalizeDuplicateSourceTokens } from "../src/duplicate-token-normalization.js";
import {
  DUPLICATE_IDENTIFIER_CONTINUE_RANGES,
  DUPLICATE_IDENTIFIER_START_RANGES,
} from "../src/duplicate-identifier-ranges.js";
import type { DuplicateInternalUnit } from "../src/duplicates/types.js";
import {
  collectDuplicateUnits,
  formatDuplicateSymbolHandle,
  getDuplicateAstContext,
  makeSymbolUnit,
  maskDuplicateImportStatements,
} from "../src/duplicates/units.js";
import {
  DUPLICATE_TOKENIZER_REVISION,
  DUPLICATE_UNIT_CACHE_VERSION,
  closeDuplicateUnitCacheForIndex,
  duplicateUnitCacheSignature,
  duplicateUnitCacheVariant,
  duplicateUnitDiskCache,
  tryLoadDuplicateUnitsFromCache,
  writeDuplicateUnitsToCache,
} from "../src/duplicates/unit-cache.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "../src/indexer/types.js";
import { CORE_ALGORITHM_EPOCH, LANGUAGE_BEHAVIOR_EPOCH } from "../src/indexer/build-cache/options.js";
import type * as BuildCacheOptions from "../src/indexer/build-cache/options.js";
import { cacheRelativePath } from "../src/indexer/build-cache/module-cache.js";
import { brotliCompressSync } from "node:zlib";
import { deriveCacheEpoch } from "../scripts/cache-epochs-lib.mjs";
import {
  fileIdentityKey,
  isFileIdentityCaseInsensitive,
  resetFileIdentityCaseSensitivityForTests,
  setFileIdentityCaseInsensitive,
} from "../src/util/paths.js";

const tempRoots: string[] = [];

const execFileAsync = promisify(execFile);

async function makeTempProject(): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-duplicates-"));
  tempRoots.push(root);
  return root.replace(/\\/g, "/");
}

async function writeProjectFile(root: string, relativePath: string, source: string): Promise<string> {
  const filePath = path.join(root, relativePath).replace(/\\/g, "/");
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, source);
  return filePath;
}
async function runDuplicatesCliForValidation(args: string[], cwd: string): Promise<void> {
  await runCli(args, {
    cwd: () => cwd,
    stdout: () => {},
    stderr: () => {},
    readStdin: async () => "",
    exit: (code) => {
      throw new Error(`unexpected duplicates CLI exit ${code}`);
    },
  });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(async (root) => await fsp.rm(root, { recursive: true, force: true })));
});

const duplicateTokenizerNativeAvailable = isNativeDuplicateTokenizationAvailable();
// Under run-native-required-tests.mjs the native addon is already proven to load, so
// this case must run and fail loudly rather than skip itself into looking like coverage.
const duplicateTokenizerNativeRequired = process.env.CODEGRAPH_NATIVE_REQUIRED === "1";
const duplicateTokenizerParityTest =
  duplicateTokenizerNativeAvailable || duplicateTokenizerNativeRequired ? test : test.skip;
const BMP_SCALAR_CODE_POINT_COUNT = 0x10000 - (0xe000 - 0xd800);
const ASTRAL_IDENTIFIER_PARITY_SAMPLES = [
  0x10000, 0x10400, 0x16f50, 0x1d400, 0x20000, 0x2a6d6, 0x2b740, 0x2b81d, 0x2ceb0, 0x2ebef, 0x30000, 0x3134a, 0xe0100,
  0xf0000, 0x100000, 0x10ffff,
] as const;

function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

function assertDuplicateTokenizerParity(source: string, codePoint: number, position: "standalone" | "continue"): void {
  const native = getNativeDuplicateTokens(source);
  if (!native) {
    throw new Error("Native duplicate tokenizer became unavailable during parity test.");
  }

  const fallback = normalizeDuplicateSourceTokens(source);
  if (native.normalizedTokens.join("\u0000") !== fallback.join("\u0000")) {
    throw new Error(
      `Duplicate tokenizer disagreement at ${formatCodePoint(codePoint)} (${position}): native ${JSON.stringify(native.normalizedTokens)}, fallback ${JSON.stringify(fallback)}`,
    );
  }
}

function assertDuplicateTokenizerClassificationParity(codePoint: number, position: "start" | "continue"): void {
  const character = String.fromCodePoint(codePoint);
  let source = character;
  if (position === "continue") source = `if${character}else`;

  const native = getNativeDuplicateTokens(source);
  if (!native) {
    throw new Error("Native duplicate tokenizer became unavailable during parity test.");
  }

  const fallback = normalizeDuplicateSourceTokens(source);
  let nativeClassifiesIdentifier: boolean;
  let fallbackClassifiesIdentifier: boolean;
  if (position === "start") {
    nativeClassifiesIdentifier = native.normalizedTokens.length === 1 && native.normalizedTokens[0] === "<identifier>";
    fallbackClassifiesIdentifier = fallback.length === 1 && fallback[0] === "<identifier>";
  } else {
    nativeClassifiesIdentifier = native.normalizedTokens[0] !== "if";
    fallbackClassifiesIdentifier = fallback[0] !== "if";
  }
  if (nativeClassifiesIdentifier !== fallbackClassifiesIdentifier) {
    throw new Error(
      `Duplicate tokenizer classification disagreement at ${formatCodePoint(codePoint)} (${position}): native ${JSON.stringify(native.normalizedTokens)}, fallback ${JSON.stringify(fallback)}`,
    );
  }
}

const importStatementMaskCases: Array<{ file: string; language: string; source: string }> = [
  {
    file: "sample.astro",
    language: "astro",
    source: '---\nimport marker from "duplicateImportMarker";\nconst keepAstro = marker;\n---\n',
  },
  { file: "sample.c", language: "c", source: '#include "duplicateImportMarker.h"\nint keepC = 1;\n' },
  { file: "sample.cpp", language: "cpp", source: '#include "duplicateImportMarker.hpp"\nint keepCpp = 1;\n' },
  { file: "sample.cs", language: "csharp", source: "using DuplicateImportMarker;\nclass KeepCsharp {}\n" },
  { file: "sample.css", language: "css", source: '@import "duplicateImportMarker.css";\n.keep-css {}\n' },
  {
    file: "sample.html",
    language: "html",
    source:
      '<script>\nimport marker from "duplicateImportMarker";\nconst keepHtml = marker;\n</script>\n<style>\n@import "duplicateImportMarker.css";\n.keep-html {}\n</style>\n',
  },
  {
    file: "sample.go",
    language: "go",
    source: 'package sample\nimport (\n  "duplicateImportMarker/a"\n  "duplicateImportMarker/b"\n)\nfunc keepGo() {}\n',
  },
  {
    file: "Sample.java",
    language: "java",
    source: "import duplicateImportMarker.Service;\nclass KeepJava {}\n",
  },
  { file: "sample.js", language: "js", source: 'import marker from "duplicateImportMarker";\nconst keepJs = 1;\n' },
  {
    file: "sample.kt",
    language: "kotlin",
    source: "import duplicateImportMarker.Service\nfun keepKotlin() = 1\n",
  },
  { file: "sample.less", language: "less", source: '@import "duplicateImportMarker.less";\n.keep-less {}\n' },
  {
    file: "sample.mdx",
    language: "mdx",
    source: 'import marker from "duplicateImportMarker";\n\nexport const keepMdx = marker;\n',
  },
  {
    file: "sample.php",
    language: "php",
    source:
      "<?php\nrequire 'duplicateImportMarker.php';\ninclude 'duplicateImportMarker.inc';\nrequire_once 'duplicateImportMarker.once';\ninclude_once 'duplicateImportMarker.again';\nuse DuplicateImportMarker\\Service;\nfunction keepPhp() {}\n",
  },
  {
    file: "sample.py",
    language: "python",
    source:
      "from __future__ import annotations\nimport duplicateImportMarker\nfrom duplicateImportMarker import Service\ndef keep_python():\n    return 1\n",
  },
  {
    file: "sample.rb",
    language: "ruby",
    source:
      'require "duplicateImportMarker"\nrequire_relative "duplicateImportMarker"\nload "duplicateImportMarker" # dependency\nautoload :Lazy, "duplicateImportMarker"\ndef keep_ruby\nend\n',
  },
  {
    file: "sample.rs",
    language: "rust",
    source:
      "mod duplicateImportMarker;\nextern crate duplicateImportMarker;\nuse duplicateImportMarker::Service;\nfn keep_rust() {}\n",
  },
  {
    file: "sample.scss",
    language: "scss",
    source:
      '@import "duplicateImportMarker";\n@use "duplicateImportMarker";\n@forward "duplicateImportMarker";\n.keep-scss {}\n',
  },
  {
    file: "sample.swift",
    language: "swift",
    source: "import DuplicateImportMarker\nfunc keepSwift() {}\n",
  },
  {
    file: "sample.ts",
    language: "ts",
    source:
      '// café\nimport marker from "duplicateImportMarker";\nimport markerAlias = require("duplicateImportMarker");\nconst keepTs = 1;\n',
  },
  {
    file: "sample.tsx",
    language: "tsx",
    source: 'import marker from "duplicateImportMarker";\nconst keepTsx = <div />;\n',
  },
  {
    file: "sample.zig",
    language: "zig",
    source:
      'const marker = @import("duplicateImportMarker");\nconst c = @cImport({ @cInclude("duplicateImportMarker.h"); });\npub fn keepZig() void {}\n',
  },
  {
    file: "Component.vue",
    language: "vue",
    source:
      '<script lang="ts">\nimport marker from "duplicateImportMarker";\nconst keepVue = marker;\n</script>\n<style>\n@import "duplicateImportMarker.css";\n.keep-vue {}\n</style>\n',
  },
  {
    file: "Component.svelte",
    language: "svelte",
    source:
      '<script>\nimport marker from "duplicateImportMarker";\nconst keepSvelte = marker;\n</script>\n<style>\n@import "duplicateImportMarker.css";\n.keep-svelte {}\n</style>\n',
  },
];

describe("duplicate detection", () => {
  test("duplicate lead summaries retain omitted counts when no lead survives filters", () => {
    const lines: string[] = [];

    appendDuplicateLeadSummary(lines, {
      scope: "changed",
      leads: [],
      omittedCounts: {
        byBudget: 0,
        byConfidenceOrType: 2,
        byBoilerplate: 1,
        byScope: 3,
        hiddenEvidence: 0,
      },
    });

    expect(lines).toContain("Duplicate leads:");
    expect(lines).toContain("- none after confidence/type/boilerplate filters");
    expect(lines).toContain("- omitted: 2 by confidence/type, 1 boilerplate, 3 outside changed scope");
  });

  test("masks import declarations and directives across supported source grammars", () => {
    for (const scenario of importStatementMaskCases) {
      const masked = maskDuplicateImportStatements(scenario.source, scenario.file, scenario.language);

      expect(masked, scenario.file).not.toContain("duplicateImportMarker");
      expect(masked, scenario.file).toMatch(/keep/iu);
      expect(masked, scenario.file).toHaveLength(scenario.source.length);
    }
  });

  test("does not mask Ruby dynamic loads or Zig non-import builtins", () => {
    const ruby = 'load path_var\nautoload :Lazy, path_var\nputs "hello"\nlog.info "x"\ndef keep_ruby\nend\n';
    const zig = 'const value = @intFromFloat(1.5);\nconst kind = @TypeOf("x");\npub fn keepZig() void {}\n';

    expect(maskDuplicateImportStatements(ruby, "sample.rb", "ruby")).toBe(ruby);
    expect(maskDuplicateImportStatements(zig, "sample.zig", "zig")).toBe(zig);
  });

  test("does not mask Ruby load concatenations as import statements", () => {
    const cases = [
      'load "file" + suffix\nputs "hello"\n',
      'load("file" + suffix)\nputs "hello"\n',
      'autoload :Lazy, "file" + suffix\nputs "hello"\n',
      'autoload(:Lazy, "file" + suffix)\nputs "hello"\n',
    ];
    for (const source of cases) {
      expect(maskDuplicateImportStatements(source, "sample.rb", "ruby")).toBe(source);
    }
  });

  test("masks a commented Zig import declaration but keeps the same import in a write", () => {
    const declaration =
      'const // before the name\n a // before equals\n = // before the value\n @import("decl.zig");\n';
    const writes = 'a = @import("write.zig").value;\n_ = @import("discard.zig");\n';
    const masked = maskDuplicateImportStatements(declaration + writes, "sample.zig", "zig");
    expect(masked).not.toContain("decl.zig");
    expect(masked.slice(declaration.length)).toBe(writes);
  });

  test("masks multiline Zig @cImport without swallowing following code", () => {
    const source = [
      "const c = @cImport( {",
      '    if (true) { @cInclude("duplicateImportMarker.h"); }',
      "} );",
      "pub fn keepZig() void {}",
      "",
    ].join("\n");
    const masked = maskDuplicateImportStatements(source, "sample.zig", "zig");

    expect(masked).not.toContain("duplicateImportMarker");
    expect(masked).toContain("keepZig");
    expect(masked).toHaveLength(source.length);
  });

  test("masks static Ruby load calls without hiding the next statement", () => {
    const source = 'load(\n"one.rb"\n); keep()\nload "two.rb", true\nautoload(:Lazy, "three.rb"); keep_again()\n';
    const result = maskDuplicateImportStatements(source, "sample.rb", "ruby");
    expect(result).not.toMatch(/one\.rb|two\.rb|three\.rb/);
    expect(result).toContain("; keep()");
    expect(result).toContain("; keep_again()");
    expect(result.length).toBe(source.length);
  });

  test("duplicate units scan executable Ruby load concatenations and skip static loads", async () => {
    const root = await makeTempProject();
    const staticFile = await writeProjectFile(
      root,
      "src/static.rb",
      'require "duplicateImportMarker"\nrequire_relative "duplicateImportMarker"\nload "duplicateImportMarker"\nautoload :Lazy, "duplicateImportMarker"\n',
    );
    const dynamicFile = await writeProjectFile(
      root,
      "src/dynamic.rb",
      'load "file" + suffix\nautoload :Lazy, "file" + suffix\ndef keep_ruby\nend\n',
    );

    const index = await buildProjectIndex(root);
    const staticCollection = await collectDuplicateUnits(index, {
      projectRoot: root,
      files: [staticFile],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    });
    const dynamicCollection = await collectDuplicateUnits(index, {
      projectRoot: root,
      files: [dynamicFile],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    });

    expect(staticCollection.units).toEqual([]);
    expect(dynamicCollection.units.some((unit) => unit.tokenSet.has("+"))).toBe(true);
  });

  test("gives Zig units the same shape whatever the number of lines in a multiline string", async () => {
    const root = await makeTempProject();
    const block = (name: string, lines: string[]) =>
      `test "${name}" {\n    const source =\n${lines.map((line) => `        \\\\${line}\n`).join("")}    ;\n    _ = source;\n}\n`;
    const file = await writeProjectFile(
      root,
      "main.zig",
      `${block("one line", ["a"])}\n${block("three lines", ["a", "b", "c"])}\nfn other() void {}\n`,
    );

    const index = await buildProjectIndex(root);
    const { units } = await collectDuplicateUnits(index, {
      projectRoot: root,
      files: [file],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    });
    const shapeAt = (line: number) => units.find((unit) => unit.startLine === line)?.astShapeHash;

    expect(shapeAt(1)).toBeDefined();
    expect(shapeAt(9)).toBe(shapeAt(1));
  });

  test("keeps non-import words during import masking", () => {
    const cases = [
      { file: "sample.cs", language: "csharp", source: "usingSomething();\nclass KeepCsharp {}\n" },
      { file: "sample.go", language: "go", source: "important := 1\nfunc keepGo() {}\n" },
    ];

    for (const scenario of cases) {
      expect(maskDuplicateImportStatements(scenario.source, scenario.file, scenario.language)).toBe(scenario.source);
    }
  });

  test("does not mask inline Rust modules as import statements", () => {
    const source = [
      "mod inner {",
      "    pub fn keep_wrapped() {",
      "        let value = 1;",
      "    }",
      "}",
      "mod duplicateImportMarker;",
      "fn keep_rust() {}",
      "",
    ].join("\n");
    const masked = maskDuplicateImportStatements(source, "sample.rs", "rust");
    expect(masked).toContain("keep_wrapped");
    expect(masked).toContain("mod inner");
    expect(masked).not.toContain("duplicateImportMarker");
    expect(masked).toMatch(/keep_rust/i);
    expect(masked).toHaveLength(source.length);
  });

  test("detects duplicates inside inline Rust modules", async () => {
    const root = await makeTempProject();
    const duplicateSource = `mod inner {
    pub fn normalize_invoice_rows(rows: &[i32]) -> String {
        let mut totals: Vec<i32> = Vec::new();
        let mut labels: Vec<&str> = Vec::new();
        for row in rows {
            let subtotal = row + 3;
            let rounded = subtotal * 100 / 100;
            let label = if rounded > 100 { "large" } else { "small" };
            labels.push(label);
            totals.push(rounded);
        }
        totals
            .iter()
            .enumerate()
            .map(|(index, value)| format!("{}:{}", labels[index], value))
            .filter(|value| value.contains(':'))
            .collect::<Vec<_>>()
            .join(",")
    }
}
`;
    await writeProjectFile(root, "src/a.rs", duplicateSource);
    await writeProjectFile(root, "src/b.rs", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      projectRoot: root,
      files: ["src/a.rs", "src/b.rs"],
      includeSmall: true,
      minConfidence: "low",
    });

    expect(result.units).toBeGreaterThan(0);
    expect(result.groups.length).toBeGreaterThan(0);
  });

  test("excludes import-list boilerplate before duplicate scoring", async () => {
    const root = await makeTempProject();
    const importList = `${[
      'import { alphaOne } from "./alpha-one";',
      'import { betaTwo } from "./beta-two";',
      'import { gammaThree } from "./gamma-three";',
      'import { deltaFour } from "./delta-four";',
      'import { epsilonFive } from "./epsilon-five";',
      'import { zetaSix } from "./zeta-six";',
      'import { etaSeven } from "./eta-seven";',
      'import { thetaEight } from "./theta-eight";',
      'import { iotaNine } from "./iota-nine";',
      'import { kappaTen } from "./kappa-ten";',
      'import { lambdaEleven } from "./lambda-eleven";',
      'import { muTwelve } from "./mu-twelve";',
    ].join("\n")}\n`;
    await writeProjectFile(root, "src/importListA.ts", importList);
    await writeProjectFile(root, "src/importListB.ts", importList);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      projectRoot: root,
      files: ["src/importListA.ts", "src/importListB.ts"],
      includeSmall: true,
      minConfidence: "low",
    });

    expect(result.units).toBe(0);
    expect(result.groups).toEqual([]);
  });

  test("preserves non-import duplicate detection", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;
    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const summary = await collectDuplicateLeadSummary({ index, projectRoot: root, scope: "all" });

    expect(summary).toBeDefined();
    const leadFiles = new Set(summary?.leads.flatMap((lead) => [lead.file, lead.otherFile]));
    expect(leadFiles.has("src/a.ts") || leadFiles.has("src\\a.ts")).toBe(true);
  });

  test("omits identical barrel boilerplate from core duplicate leads by default", async () => {
    const root = await makeTempProject();
    const barrel = `${[
      'export { alphaOne } from "./alpha-one";',
      'export { betaTwo } from "./beta-two";',
      'export { gammaThree } from "./gamma-three";',
      'export { deltaFour } from "./delta-four";',
      'export { epsilonFive } from "./epsilon-five";',
      'export { zetaSix } from "./zeta-six";',
      'export { etaSeven } from "./eta-seven";',
      'export { thetaEight } from "./theta-eight";',
      'export { iotaNine } from "./iota-nine";',
      'export { kappaTen } from "./kappa-ten";',
      'export { lambdaEleven } from "./lambda-eleven";',
      'export { muTwelve } from "./mu-twelve";',
    ].join("\n")}\n`;
    await writeProjectFile(root, "src/barrelA.ts", barrel);
    await writeProjectFile(root, "src/barrelB.ts", barrel);

    const index = await buildProjectIndex(root);
    const summary = await collectDuplicateLeadSummary({ index, projectRoot: root, scope: "all" });

    expect(summary).toBeDefined();
    const leadFiles = new Set(summary?.leads.flatMap((lead) => [lead.file, lead.otherFile]));
    expect([...leadFiles].some((file) => file.includes("barrel"))).toBe(false);
    expect(summary?.omittedCounts.byBoilerplate).toBeGreaterThan(0);

    const optedIn = await collectDuplicateLeadSummary({
      index,
      projectRoot: root,
      scope: "all",
      includeBoilerplate: true,
    });
    const optedInFiles = new Set(optedIn?.leads.flatMap((lead) => [lead.file, lead.otherFile]));
    expect([...optedInFiles].some((file) => file.includes("barrel"))).toBe(true);
    expect(optedIn?.omittedCounts.byBoilerplate).toBe(0);
  });

  test("duplicates CLI cleanup profile filters barrel boilerplate", async () => {
    const root = await makeTempProject();
    const barrel = `${[
      'export { alphaOne } from "./alpha-one";',
      'export { betaTwo } from "./beta-two";',
      'export { gammaThree } from "./gamma-three";',
      'export { deltaFour } from "./delta-four";',
      'export { epsilonFive } from "./epsilon-five";',
      'export { zetaSix } from "./zeta-six";',
      'export { etaSeven } from "./eta-seven";',
      'export { thetaEight } from "./theta-eight";',
      'export { iotaNine } from "./iota-nine";',
      'export { kappaTen } from "./kappa-ten";',
      'export { lambdaEleven } from "./lambda-eleven";',
      'export { muTwelve } from "./mu-twelve";',
    ].join("\n")}\n`;
    await writeProjectFile(root, "src/barrelA.ts", barrel);
    await writeProjectFile(root, "src/barrelB.ts", barrel);

    const baseArgs = ["duplicates", "--root", ".", "src", "--json", "--include-small", "--min-tokens", "40"];
    const unfiltered = await captureCli(baseArgs, { cwd: root });
    const cleanup = await captureCli([...baseArgs, "--profile", "cleanup"], { cwd: root });
    const parseResult = (result: {
      stdout: string;
    }): {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
      filteredCounts?: { cleanupProfileGroups?: number };
    } =>
      JSON.parse(result.stdout) as {
        groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
        filteredCounts?: { cleanupProfileGroups?: number };
      };
    const unfilteredResult = parseResult(unfiltered);
    const cleanupResult = parseResult(cleanup);
    const groupIncludesBarrel = (group: {
      primaryLeft?: { file?: string };
      primaryRight?: { file?: string };
    }): boolean => Boolean(group.primaryLeft?.file?.includes("barrel") || group.primaryRight?.file?.includes("barrel"));

    expect(unfiltered.exitCode).toBeUndefined();
    expect(cleanup.exitCode).toBeUndefined();
    expect(unfilteredResult.groups?.some(groupIncludesBarrel)).toBe(true);
    expect(cleanupResult.groups?.some(groupIncludesBarrel)).toBe(false);
    expect(cleanupResult.filteredCounts?.cleanupProfileGroups).toBeGreaterThan(0);
  });

  test("reports exact duplicate functions across files", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 5 });

    expect(result.schemaVersion).toBe(3);
    expect(result.groups.length).toBeGreaterThan(0);
    expect(result.groups[0]?.cloneType).toBe("exact");
    expect(result.groups[0]?.confidence).toBe("high");
    expect(result.groups[0]?.primaryLeft.file).toBe("src/a.ts");
    expect(result.groups[0]?.primaryRight.file).toBe("src/b.ts");
  });

  test("reports anonymous default exports cloned across files as whole-statement units", async () => {
    const root = await makeTempProject();
    const body = Array.from({ length: 12 }, (_, index) => `  result += values[${index}] * weights[${index}];`);
    const defaultExport = [
      "export default function (values, weights) {",
      "  let result = 0;",
      ...body,
      "  return result;",
      "}",
      "",
    ];
    // Each file's setup holds more than the 40 tokens of `minTokens`, so it stays out of the export's unit.
    const entries = Array.from({ length: 12 }, (_, index) => `["entry${index}", ${index}]`).join(", ");
    await writeProjectFile(
      root,
      "src/a.js",
      [`configure({ entries: [${entries}] });`, "", ...defaultExport].join("\n"),
    );
    const checks = Array.from({ length: 8 }, (_, index) => `  if (!check(${index})) throw new Error("bad setup");`);
    await writeProjectFile(
      root,
      "src/b.js",
      ["if (globalThis.scheduler) {", ...checks, "}", "", ...defaultExport].join("\n"),
    );
    await writeProjectFile(
      root,
      "src/decoy.js",
      "export default function (values, weights) {\n  return values.map((value, index) => value / (weights[index] || 1)).sort();\n}\n",
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 10 });

    expect(
      result.groups.map((group) => [
        group.cloneType,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
        group.primaryRight.endLine,
      ]),
    ).toEqual([["exact", "src/a.js", 3, 18, "src/b.js", 12, 27]]);
  });

  test("reports a test callback cloned across files and leaves out a same-titled test with another body", async () => {
    const root = await makeTempProject();
    const testCase = [
      '  it("matches a nested wildcard path", () => {',
      "    const router = createRouter();",
      '    router.add("GET", "/static/*", "static");',
      '    router.add("GET", "/static/assets/*", "assets");',
      '    const [matches] = router.match("GET", "/static/assets/logo.png");',
      '    expect(matches.map(([handler]) => handler)).toEqual(["static", "assets"]);',
      "    expect(matches.length).toBe(2);",
      "  });",
    ].join("\n");
    const decoy = [
      '  it("matches a nested wildcard path", () => {',
      '    const parsed = parseRoute("/static/assets/*");',
      '    if (!parsed.segments.length) throw new Error("no segments");',
      "    for (const segment of parsed.segments) console.log(segment.name, segment.optional);",
      "    return parsed.segments.filter((segment) => segment.optional).length;",
      "  });",
    ].join("\n");
    await writeProjectFile(root, "src/linear.test.ts", `describe("linear router", () => {\n${testCase}\n});\n`);
    await writeProjectFile(
      root,
      "src/pattern.test.ts",
      `describe("pattern router", () => {\n  it("starts empty", () => {\n    expect(createRouter().size).toBe(0);\n  });\n\n${testCase}\n});\n`,
    );
    await writeProjectFile(root, "src/decoy.test.ts", `describe("route parser", () => {\n${decoy}\n});\n`);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 10 });
    const files = result.groups.map((group) => group.locations.map((location) => location.file).sort());
    const clone = result.groups.find((group) => group.primaryLeft.file === "src/linear.test.ts");

    expect(clone?.cloneType).toBe("exact");
    expect(clone?.primaryRight.file).toBe("src/pattern.test.ts");
    expect([clone?.primaryLeft.startLine, clone?.primaryLeft.endLine]).toEqual([2, 9]);
    expect([clone?.primaryRight.startLine, clone?.primaryRight.endLine]).toEqual([6, 13]);
    expect(files.flat()).not.toContain("src/decoy.test.ts");
  });

  test("reports clones whose comments differ as exact, and leaves out a same-named decoy", async () => {
    const root = await makeTempProject();
    const rows =
      "export function accountRows(xs) { let t=0; for(let i=0; i < xs.length; i++) { const c = xs[i].cost * xs[i].units; const a = Math.ceil(c * 100) / 100; t += a > 0 ? a : 0; } return Number(t.toFixed(2)); }\n";
    await writeProjectFile(
      root,
      "a.js",
      `/** Business ledger line items for auditable warehouse settlements. */\n${rows}`,
    );
    await writeProjectFile(
      root,
      "b.js",
      `/** Human-readable projections for a bank statement generated monthly. */\n${rows}`,
    );
    await writeProjectFile(
      root,
      "decoy.js",
      '/** Unrelated algorithm. */\nexport function accountRows(xs) { return Date.parse(xs.join("-")) || Math.sqrt(xs.length); }\n',
    );
    const rule = [
      ".card {",
      "  display: grid;",
      "  grid-template-columns: 1fr 2fr;",
      "  border: 1px solid #182030;",
      "  color: #eeeeee;",
      "  background-color: #112233;",
      "  padding: 10px 15px 12px 14px;",
      "  text-decoration: underline;",
      "  user-select: text;",
      "  box-shadow: inset 1px 2px 3px #ccc;",
      "  transform-origin: left center;",
      "}",
      "",
    ].join("\n");
    // Each comment holds more than the 40 tokens of `minTokens`, so it stays out of the rule's unit.
    const cardComment = [
      "/*",
      " * Card layout for the marketing page. The grid keeps the image column narrow and lets the text column grow,",
      " * and the border and padding match the overview tiles so that both pages line up.",
      " */",
    ].join("\n");
    const panelComment = [
      "/*",
      " * Panel for the accessibility preview. It mirrors the production card, so contrast checks run against the",
      " * same geometry, colors and spacing as the page that people will see on a phone or on a desktop screen.",
      " */",
    ].join("\n");
    await writeProjectFile(root, "styles/card.css", `${cardComment}\n${rule}`);
    await writeProjectFile(root, "styles/panel.css", `${panelComment}\n${rule}`);
    await writeProjectFile(
      root,
      "styles/decoy.css",
      ".card {\n  display: flex;\n  gap: 4px;\n  margin: 0 auto;\n  font-weight: 600;\n  line-height: 1.4;\n}\n",
    );
    const index = await buildProjectIndex(root);

    const functions = await findDuplicates(index, {
      minConfidence: "high",
      minTokens: 10,
      maxTokens: 250,
      includeSmall: true,
      files: ["a.js", "b.js", "decoy.js"].map((file) => path.join(root, file)),
    });
    expect(
      functions.groups.map((group) => [
        group.cloneType,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
      ]),
    ).toEqual([["exact", "a.js", 1, "b.js", 1]]);

    const styles = await findDuplicates(index, {
      minConfidence: "high",
      files: ["card.css", "panel.css", "decoy.css"].map((file) => path.join(root, "styles", file)),
    });
    expect(
      styles.groups.map((group) => [
        group.cloneType,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
        group.primaryRight.endLine,
      ]),
    ).toEqual([["exact", "styles/card.css", 5, 16, "styles/panel.css", 5, 16]]);
  });

  test("keeps an exact clone whose short leading comments differ at minTokens 20, and leaves out a same-named decoy", async () => {
    const root = await makeTempProject();
    const declaration = [
      "export const getQueryStrings = (url: string): string => {",
      "  const queryIndex = url.indexOf('?', 8)",
      "  if (queryIndex === -1) {",
      "    return ''",
      "  }",
      "",
      "  const hashIndex = url.indexOf('#', 8)",
      "  return hashIndex === -1",
      "    ? url.slice(queryIndex)",
      "    : queryIndex < hashIndex",
      "      ? url.slice(queryIndex, hashIndex)",
      "      : ''",
      "}",
      "",
    ];
    // Each comment has 15 duplicate tokens, fewer than minTokens.
    await writeProjectFile(
      root,
      "src/decl-0.ts",
      ["/**", " * @deprecated", " * Use the `URL` API instead.", " */", ...declaration].join("\n"),
    );
    await writeProjectFile(
      root,
      "src/decl-1.ts",
      ["/**", " * @deprecated", " * Use a URL object instead.", " */", ...declaration].join("\n"),
    );
    await writeProjectFile(
      root,
      "src/decoy.ts",
      "/** Returns the query. */\nexport const getQueryStrings = (url: string): string => {\n  return new URL(url).search\n}\n",
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minTokens: 20, limit: 10 });

    expect(
      result.groups.map((group) => [
        group.cloneType,
        group.confidence,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
        group.primaryRight.endLine,
      ]),
    ).toEqual([["exact", "high", "src/decl-0.ts", 5, 17, "src/decl-1.ts", 5, 17]]);
  });

  test("reports a function cloned after a deprecation comment at default settings", async () => {
    const root = await makeTempProject();
    const createBody = [
      "export const createBody = (",
      "  method: string,",
      "  requestBody: CloudFrontRequest['body']",
      "): string | Uint8Array<ArrayBuffer> | undefined => {",
      "  if (!requestBody || !requestBody.data) {",
      "    return undefined",
      "  }",
      "  if (method === 'GET' || method === 'HEAD') {",
      "    return undefined",
      "  }",
      "  if (requestBody.encoding === 'base64') {",
      "    return decodeBase64(requestBody.data)",
      "  }",
      "  return requestBody.data",
      "}",
    ];
    const isContentTypeBinary = [
      "export const isContentTypeBinary = (contentType: string): boolean => {",
      "  if (/^application\\/vnd\\.(?:apple\\.installer|mozilla\\.xul)\\+xml\\s*(?:;|$)/i.test(contentType)) {",
      "    return true",
      "  }",
      "",
      "  return !/^text\\/(?:plain|html|css|javascript|csv)|(?:\\/|\\+)(?:json|xml)\\s*(?:;|$)/i.test(",
      "    contentType",
      "  )",
      "}",
    ];
    const deprecation = [
      "/**",
      " * @deprecated `hono/lambda-edge` will be removed in v5. Install `@hono/lambda-edge` and import from there instead.",
      " */",
    ];
    await writeProjectFile(
      root,
      "adapters/lambda-edge/src/handler.ts",
      [...createBody, "", ...isContentTypeBinary, ""].join("\n"),
    );
    await writeProjectFile(
      root,
      "src/adapter/lambda-edge/handler.ts",
      [...deprecation, ...createBody, "", ...deprecation, ...isContentTypeBinary, ""].join("\n"),
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { limit: 10 });

    expect(
      result.groups.map((group) => [
        group.cloneType,
        group.confidence,
        group.primaryLeft.name,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
        group.primaryRight.endLine,
      ]),
    ).toEqual([
      [
        "renamed",
        "high",
        "isContentTypeBinary",
        "adapters/lambda-edge/src/handler.ts",
        15,
        25,
        "src/adapter/lambda-edge/handler.ts",
        20,
        31,
      ],
    ]);
  });

  test("reports JSX cloned in local arrow functions of test callbacks, and leaves out a same-named decoy", async () => {
    const root = await makeTempProject();
    const head = [
      "  const Head = () => (",
      "    <>",
      "      <link rel='canonical' href='https://example.com/en/about' />",
      "      <link rel='alternate' hrefLang='en' href='https://example.com/en/about' />",
      "      <link rel='alternate' hrefLang='ja' href='https://example.com/ja/about' />",
      "    </>",
      "  )",
    ];
    await writeProjectFile(
      root,
      "invoice.tsx",
      [
        'test("invoices", () => {',
        "  const ids = values.map((row) => row.invoice).filter(Boolean);",
        "  expect(ids.length).toBe(2);",
        ...head,
        "  const html = render(<Head />);",
        '  expect(html).toContain("canonical");',
        "});",
        "",
      ].join("\n"),
    );
    await writeProjectFile(
      root,
      "reward.tsx",
      [
        'describe("reward claims", () => {',
        '  if (!Date.now()) throw new Error("time unavailable");',
        '  const values = new Map([["alpha", 1], ["beta", 2]]);',
        ...head,
        "  expect(() => serialize(<Head />, values)).not.toThrow();",
        "});",
        "",
      ].join("\n"),
    );
    await writeProjectFile(
      root,
      "decoy.tsx",
      [
        'it("changes the latest audit timestamp", () => {',
        "  const latest = new Date();",
        "  latest.setUTCFullYear(2025);",
        "  const Head = () => (",
        '    <aside className="updates">',
        '      <p role="note">No alerts</p>',
        "      <button disabled={true}>Close</button>",
        '      <time dateTime="2023-01-11">January</time>',
        "    </aside>",
        "  )",
        "  expect(runAudit(latest, <Head />)).toEqual(0);",
        "});",
        "",
      ].join("\n"),
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { limit: 10 });

    expect(
      result.groups.map((group) => [
        group.cloneType,
        group.confidence,
        group.primaryLeft.file,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
        group.primaryRight.startLine,
        group.primaryRight.endLine,
      ]),
    ).toEqual([["exact", "high", "invoice.tsx", 5, 9, "reward.tsx", 5, 9]]);
  });

  test("keeps a declaration over the character cap whole as one duplicate unit", async () => {
    const root = await makeTempProject();
    const owner = (name: string, doc: string, body: string, result: string) =>
      [
        `export class ${name} {`,
        `  /** ${doc} */`,
        "  compute(",
        "    values: number[],",
        "    weights: number[],",
        "  ): number {",
        // One string literal of 6,100 characters: one duplicate token, but more characters than `chunkFile` allows.
        `    const prefix = "${"x".repeat(6100)}";`,
        "    let total = 0;",
        ...Array.from({ length: 9 }, (_, index) => `    total ${body.replaceAll("#", String(index))};`),
        `    return ${result};`,
        "  }",
        "}",
        "",
      ].join("\n");
    const clone = ["+= values[#] * weights[#] + 1", "total + prefix.length"] as const;
    await writeProjectFile(root, "src/alpha.ts", owner("Alpha", "Ledger source documentation.", ...clone));
    await writeProjectFile(root, "src/beta.ts", owner("Beta", "Alternate language for this clone.", ...clone));
    await writeProjectFile(
      root,
      "src/gamma.ts",
      owner("Gamma", "Same signature, other code.", "%= values[#] ^ weights[#]", "Math.sqrt(total) / prefix.length"),
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", maxTokens: 250, limit: 10 });

    expect(
      result.groups.map((group) => [
        group.cloneType,
        group.primaryLeft.file,
        group.primaryLeft.name,
        group.primaryLeft.startLine,
        group.primaryLeft.endLine,
        group.primaryRight.file,
      ]),
    ).toEqual([["exact", "src/alpha.ts", "Alpha", 1, 20, "src/beta.ts"]]);
  });
  test("enriches duplicate groups with cleanup labels, reduced lines, and cluster summaries", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function formatUsage(value: string) {
  const normalized = value.trim().toUpperCase();
  return normalized.slice(0, 12);
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);
    await writeProjectFile(root, "src/c.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high", limit: 5 });
    const group = result.groups[0];

    expect(group).toBeDefined();
    expect(group?.reducedLines).toBeGreaterThan(0);
    expect(group?.estimatedLinesSaved).toBe(group?.reducedLines);
    expect(group?.cleanupLabels).toContain("production-helper-extraction");
    expect(group?.locations.map((location) => location.file)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(group?.cluster?.locationCount).toBe(3);
    expect(group?.cluster?.estimatedLinesSaved).toBeGreaterThan(group?.estimatedLinesSaved ?? 0);
    expect(group?.cluster?.locations.map((location) => location.file)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });
  test("labels clustered helper duplicates across three test files", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function runFixture(values: number[]) {
  return values.map((value) => value * 3 - 1);
}
`;

    await writeProjectFile(root, "tests/a.test.ts", duplicateSource);
    await writeProjectFile(root, "tests/b.test.ts", duplicateSource);
    await writeProjectFile(root, "tests/c.test.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high", limit: 5 });
    const group = result.groups[0];

    expect(group?.cleanupLabels).toContain("test-helper-extraction");
    expect(group?.cluster?.locationCount).toBe(3);
  });
  test("does not label export constants containing from as barrel noise", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export const pathFragment = "from";
export const suffix = "-value";
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high", limit: 5 });
    const group = result.groups[0];

    expect(group?.cleanupLabels).not.toContain("barrel-export-noise");
  });

  test("does not label test files under src-shaped subpaths as production helpers", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function runFixture(values: number[]) {
  return values.map((value) => value + 1);
}
`;

    await writeProjectFile(root, "tests/src/a.test.ts", duplicateSource);
    await writeProjectFile(root, "tests/src/b.test.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high", limit: 5 });
    const group = result.groups[0];

    expect(group?.cleanupLabels).toContain("test-helper-extraction");
    expect(group?.cleanupLabels).not.toContain("production-helper-extraction");
  });
  test("does not label import.meta expressions as import-list noise", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function loadAssetUrl() {
  return import.meta.url;
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high", limit: 5 });
    const group = result.groups[0];

    expect(group?.cleanupLabels).not.toContain("import-list-noise");
  });

  test("bounds duplicate pair comparisons and reports skipped candidates", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeBudgetedRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  return totals.map((value, index) => labels[index] + ":" + value.toFixed(2)).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);
    await writeProjectFile(root, "src/c.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 5, maxPairs: 1 });

    expect(result.stats.comparedPairs).toBe(1);
    expect(result.stats.candidatePairs).toBeGreaterThan(1);
    expect(result.omittedCounts.candidatePairs).toBeGreaterThan(0);
    expect(result.omittedCounts.candidatePairs).toBeLessThan(result.stats.candidatePairs);
  });

  test("bounds duplicate context pair comparisons and reports skipped candidates", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeTargetRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  return totals.map((value, index) => labels[index] + ":" + value.toFixed(2)).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);
    await writeProjectFile(root, "src/c.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicateContext(
      index,
      { file: "src/a.ts" },
      { minConfidence: "high", limit: 5, maxPairs: 0 },
    );

    expect(result.stats.comparedPairs).toBe(0);
    expect(result.stats.candidatePairs).toBeGreaterThan(0);
    expect(result.omittedCounts.candidatePairs).toBeGreaterThan(0);
    expect(result.omittedCounts.candidatePairs).toBe(result.stats.candidatePairs);
  });

  test("applies duplicate context pair budgets per target", async () => {
    const root = await makeTempProject();
    const firstSource = `
export function normalizeFirstRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    totals.push(rounded);
  }
  return totals.map((value) => value.toFixed(2)).join(",");
}
`;
    const secondSource = `
export function normalizeSecondRows(rows: Array<{ count: number; price: number }>) {
  const totals: number[] = [];
  for (const row of rows) {
    const subtotal = row.count * row.price;
    const rounded = Math.round(subtotal * 100) / 100;
    totals.push(rounded);
  }
  return totals.map((value) => value.toFixed(2)).join(",");
}
`;
    await writeProjectFile(root, "src/a.ts", firstSource);
    await writeProjectFile(root, "src/b.ts", firstSource);
    await writeProjectFile(root, "src/c.ts", secondSource);
    await writeProjectFile(root, "src/d.ts", secondSource);

    const index = await buildProjectIndex(root);
    const contexts = await findDuplicateContexts(index, [{ file: "src/a.ts" }, { file: "src/c.ts" }], {
      minConfidence: "high",
      includeSameFile: true,
      limit: 5,
      maxPairs: 1,
    });

    expect(contexts).toHaveLength(2);
    expect(contexts.every((context) => context.stats.comparedPairs <= 1)).toBe(true);
    expect(contexts.some((context) => context.groups.length > 0)).toBe(true);
  });

  test("generated TypeScript and Rust keyword lists stay in sync with the canonical source", async () => {
    await expect(
      execFileAsync(process.execPath, ["./scripts/generate-duplicate-keywords.mjs", "--check"], {
        windowsHide: true,
        cwd: process.cwd(),
      }),
    ).resolves.toBeDefined();

    const source = await fsp.readFile("packages/codegraph-native/src/duplicate_keywords.txt", "utf8");
    const keywords = source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    expect([...DUPLICATE_IDENTIFIER_KEYWORDS]).toEqual(keywords);
  });

  test("TypeScript duplicate normalization preserves every shared keyword", () => {
    const source = DUPLICATE_IDENTIFIER_KEYWORDS.join(" ");
    expect(normalizeDuplicateSourceTokens(source)).toEqual([...DUPLICATE_IDENTIFIER_KEYWORDS]);
  });

  test("TypeScript duplicate normalization still collapses non-keyword identifiers", () => {
    expect(normalizeDuplicateSourceTokens("userName _private $value Widget42 café cafe\u0301 αβγ")).toEqual([
      "<identifier>",
      "<identifier>",
      "<identifier>",
      "<identifier>",
      "<identifier>",
      "<identifier>",
      "<identifier>",
    ]);
  });

  test("TypeScript duplicate normalization collapses Unicode identifiers without leaking text", () => {
    const ascii = normalizeDuplicateSourceTokens("function foo(x) { return foo; }");
    const unicodeNfc = normalizeDuplicateSourceTokens("function café(x) { return café; }");
    const unicodeGreek = normalizeDuplicateSourceTokens("function αβγ(x) { return αβγ; }");
    const unicodeNfd = normalizeDuplicateSourceTokens("cafe\u0301");
    const otherIdStart = normalizeDuplicateSourceTokens("function \u2118(x) { return \u2118; }");
    const zwnj = normalizeDuplicateSourceTokens("a\u200Cb");

    expect(unicodeNfc).toEqual([
      "function",
      "<identifier>",
      "(",
      "<identifier>",
      ")",
      "{",
      "return",
      "<identifier>",
      ";",
      "}",
    ]);
    expect(unicodeNfd).toEqual(["<identifier>"]);
    expect(otherIdStart).toEqual(ascii);
    expect(zwnj).toEqual(["<identifier>"]);
    expect(ascii).toEqual(unicodeNfc);
    expect(ascii).toEqual(unicodeGreek);
    expect(unicodeNfc.join(" ")).not.toMatch(/café|cafe|αβγ/i);
    expect(otherIdStart.join(" ")).not.toMatch(/\u2118/);
  });

  test("pins the duplicate identifier grammar instead of the host Unicode version", async () => {
    // U+088F is XID_Start from Unicode 17 onward and is not one in the Unicode 16 tables the
    // native tokenizer is pinned to. Reading \p{XID_Start} at runtime would make this answer
    // depend on the host Node build's ICU, so the same file would fingerprint differently on
    // different Node versions. Update this case only alongside a deliberate grammar change.
    expect(normalizeDuplicateSourceTokens("\u088F")).toEqual(["\u088F"]);
    expect(normalizeDuplicateSourceTokens("caf\u00E9")).toEqual(["<identifier>"]);

    const tokenizerSource = await fsp.readFile(
      path.resolve(process.cwd(), "src", "duplicate-token-normalization.ts"),
      "utf8",
    );
    expect(tokenizerSource).not.toContain("p{XID_");
  });

  test("keeps the generated duplicate identifier ranges canonical", () => {
    for (const ranges of [DUPLICATE_IDENTIFIER_START_RANGES, DUPLICATE_IDENTIFIER_CONTINUE_RANGES]) {
      expect(ranges.length).toBeGreaterThan(0);
      let previousEnd = -2;
      for (const [from, to] of ranges) {
        expect(from).toBeLessThanOrEqual(to);
        expect(to).toBeLessThanOrEqual(0x10ffff);
        // Sorted, non-overlapping, and never adjacent: adjacent ranges would mean the generator
        // emitted a split that a regenerated table would merge, so `--check` would flap.
        expect(from).toBeGreaterThan(previousEnd + 1);
        previousEnd = to;
      }
    }

    // Every start character must also be a continuation character; the reverse does not hold.
    // Both lists are sorted and the continuation ranges are canonical, so a fully covered start
    // range must sit inside one continuation range: spanning two would require a gap between
    // them, and every code point in that gap would start an identifier without continuing one.
    // Comparing ranges keeps this proportional to the range count rather than to the ~141k
    // individual start code points.
    let continueIndex = 0;
    for (const [startFrom, startTo] of DUPLICATE_IDENTIFIER_START_RANGES) {
      let covering = DUPLICATE_IDENTIFIER_CONTINUE_RANGES[continueIndex];
      while (covering && covering[1] < startFrom) {
        continueIndex += 1;
        covering = DUPLICATE_IDENTIFIER_CONTINUE_RANGES[continueIndex];
      }
      const label = `U+${startFrom.toString(16)}-U+${startTo.toString(16)}`;
      expect(covering, `${label} starts identifiers but has no continuation range`).toBeDefined();
      expect(covering?.[0], `${label} starts identifiers below its continuation range`).toBeLessThanOrEqual(startFrom);
      expect(covering?.[1], `${label} starts identifiers above its continuation range`).toBeGreaterThanOrEqual(startTo);
    }
  });

  duplicateTokenizerParityTest(
    duplicateTokenizerNativeAvailable
      ? "native and TypeScript duplicate tokenizers agree for reported Unicode regressions"
      : "native and TypeScript duplicate tokenizers agree for reported Unicode regressions (skipped: native addon unavailable)",
    () => {
      const reportedDivergences = [0x037a, 0x0e33, 0x0eb3, 0xfc5e, 0xfe70, 0xff9e];

      for (const codePoint of reportedDivergences) {
        const character = String.fromCodePoint(codePoint);
        assertDuplicateTokenizerParity(character, codePoint, "standalone");
        assertDuplicateTokenizerParity(`a${character}b`, codePoint, "continue");
      }
    },
  );

  duplicateTokenizerParityTest(
    duplicateTokenizerNativeAvailable
      ? "native and TypeScript duplicate tokenizers agree across BMP scalars and sampled astral code points"
      : "native and TypeScript duplicate tokenizers agree across BMP scalars and sampled astral code points (skipped: native addon unavailable)",
    () => {
      let comparedCodePoints = 0;

      for (let codePoint = 0; codePoint <= 0xffff; codePoint++) {
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;

        assertDuplicateTokenizerClassificationParity(codePoint, "start");
        assertDuplicateTokenizerClassificationParity(codePoint, "continue");
        comparedCodePoints += 1;
      }
      for (const codePoint of ASTRAL_IDENTIFIER_PARITY_SAMPLES) {
        assertDuplicateTokenizerClassificationParity(codePoint, "start");
        assertDuplicateTokenizerClassificationParity(codePoint, "continue");
        comparedCodePoints += 1;
      }

      expect(comparedCodePoints).toBe(BMP_SCALAR_CODE_POINT_COUNT + ASTRAL_IDENTIFIER_PARITY_SAMPLES.length);
    },
    120_000,
  );

  test("adds stable handles to duplicate units", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 1 });
    const unit = result.groups[0]?.primaryLeft;

    expect(unit?.fileHandle).toBe("file:src%2Fa.ts");
    expect(unit?.chunkHandle).toBe("chunk:src%2Fa.ts:2");
    expect(unit?.symbolHandle).toBe("symbol:src%2Fa.ts:normalizeInvoiceRows:2:17");
    expect(unit?.handle).toBe(unit?.symbolHandle);
  });

  test("filters duplicate context by target before limiting", async () => {
    const root = await makeTempProject();
    const firstSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;
    const secondSource = `
export function scoreUsers(users: Array<{ active: boolean; points: number }>) {
  const scored: number[] = [];
  const labels: string[] = [];
  for (const user of users) {
    const base = user.active ? user.points : 0;
    const bonus = base > 50 ? 10 : 2;
    const label = bonus > 5 ? "priority" : "standard";
    labels.push(label);
    scored.push(base + bonus);
  }
  const total = scored.reduce((currentTotal, value) => currentTotal + value, 0);
  return total + labels.filter((label) => label.length > 0).length;
}
`;

    await writeProjectFile(root, "src/a.ts", firstSource);
    await writeProjectFile(root, "src/b.ts", firstSource);
    await writeProjectFile(root, "src/c.ts", secondSource);
    await writeProjectFile(root, "src/d.ts", secondSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicateContext(index, { file: "src/c.ts" }, { minConfidence: "high", limit: 1 });

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.primaryLeft.file).toBe("src/c.ts");
    expect(result.groups[0]?.primaryRight.file).toBe("src/d.ts");
  });

  test("normalizes duplicate context target paths before filtering", async () => {
    const root = await makeTempProject();
    const source = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const bare = await findDuplicateContext(index, { file: "src/a.ts" }, { minConfidence: "high", limit: 1 });
    const dotted = await findDuplicateContext(index, { file: "./src/a.ts" }, { minConfidence: "high", limit: 1 });
    const absolute = await findDuplicateContext(
      index,
      { file: path.join(root, "src/a.ts") },
      { minConfidence: "high", limit: 1 },
    );

    expect(dotted.target.file).toBe("src/a.ts");
    expect(absolute.target.file).toBe("src/a.ts");
    expect(dotted.groups.map((group) => group.id)).toEqual(bare.groups.map((group) => group.id));
    expect(absolute.groups.map((group) => group.id)).toEqual(bare.groups.map((group) => group.id));
  });

  test("duplicate context includes target matches from raw variants without exposing raw pairs by default", async () => {
    const root = await makeTempProject();
    const source = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;
    for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
      await writeProjectFile(root, `src/${name}.ts`, source);
    }

    const index = await buildProjectIndex(root);
    const target = { file: "src/g.ts" };
    const result = await findDuplicateContext(index, target, { minConfidence: "high", limit: 5 });
    const rawResult = await findDuplicateContext(index, target, {
      includeRawPairs: true,
      minConfidence: "high",
      limit: 5,
    });
    expect(rawResult.suggestions?.length).toBeGreaterThan(0);
    for (const suggestion of rawResult.suggestions ?? []) {
      expect(suggestion.left.file === "src/g.ts" || suggestion.right.file === "src/g.ts").toBeTruthy();
    }

    expect(result.groups.length).toBeGreaterThan(0);
    expect(
      result.groups.some((group) => group.primaryLeft.file === "src/g.ts" || group.primaryRight.file === "src/g.ts"),
    ).toBeTruthy();
    expect(result.suggestions).toBeUndefined();
    for (const group of result.groups) {
      const rawGroup = rawResult.groups.find((entry) => entry.id === group.id);
      expect(rawGroup).toBeDefined();
      expect(group.variantCount).toBeLessThanOrEqual(5);
      expect(group.omittedVariantCount).toBe(Math.max(0, (rawGroup?.variantCount ?? 0) - group.variantCount));
    }
    for (const group of result.groups) {
      const primaryTouchesTarget = group.primaryLeft.file === "src/g.ts" || group.primaryRight.file === "src/g.ts";
      const variantTouchesTarget = group.variants.some(
        (variant) => variant.left.file === "src/g.ts" || variant.right.file === "src/g.ts",
      );
      expect(primaryTouchesTarget || variantTouchesTarget).toBeTruthy();
    }
  });

  test("uses target pair counts for oversized duplicate context buckets", async () => {
    const root = await makeTempProject();
    const source = [
      "['alpha', 'beta', 'gamma', 'delta']",
      "  .concat(['epsilon', 'zeta', 'eta', 'theta'])",
      "  .map((value) => value.toUpperCase())",
      "  .filter((value) => value.length > 0)",
      "  .join(',');",
      "",
    ].join("\n");
    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    await writeProjectFile(root, "src/c.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicateContext(
      index,
      { file: "src/a.ts" },
      { maxBucketSize: 2, minConfidence: "high", minTokens: 1, limit: 5 },
    );

    expect(result.groups.length).toBeGreaterThan(0);
    expect(result.omittedCounts.oversizedBuckets).toBe(0);
  });

  test("ignores unrelated oversized buckets for target context", async () => {
    const target = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;
    const repeated = JSON.stringify(
      {
        alpha: ["one", "two", "three", "four"],
        beta: { enabled: true, retries: 3, timeout: 50 },
        gamma: ["red", "blue", "green", "yellow"],
      },
      null,
      2,
    );

    const baselineRoot = await makeTempProject();
    await writeProjectFile(baselineRoot, "src/target-a.ts", target);
    await writeProjectFile(baselineRoot, "src/target-b.ts", target);
    const baselineIndex = await buildProjectIndex(baselineRoot);
    const baseline = await findDuplicateContext(
      baselineIndex,
      { file: "src/target-a.ts" },
      { maxBucketSize: 4, minConfidence: "high", minTokens: 1, limit: 5 },
    );

    const noisyRoot = await makeTempProject();
    await writeProjectFile(noisyRoot, "src/noise-a.json", `${repeated}\n`);
    await writeProjectFile(noisyRoot, "src/noise-b.json", `${repeated}\n`);
    await writeProjectFile(noisyRoot, "src/noise-c.json", `${repeated}\n`);
    await writeProjectFile(noisyRoot, "src/noise-d.json", `${repeated}\n`);
    await writeProjectFile(noisyRoot, "src/noise-e.json", `${repeated}\n`);
    await writeProjectFile(noisyRoot, "src/target-a.ts", target);
    await writeProjectFile(noisyRoot, "src/target-b.ts", target);
    const noisyIndex = await buildProjectIndex(noisyRoot);
    const noisy = await findDuplicateContext(
      noisyIndex,
      { file: "src/target-a.ts" },
      { maxBucketSize: 4, minConfidence: "high", minTokens: 1, limit: 5 },
    );

    expect(noisy.groups.length).toBeGreaterThan(0);
    expect(noisy.omittedCounts.oversizedBuckets).toBe(baseline.omittedCounts.oversizedBuckets);
    expect(noisy.groups.map((group) => group.id)).toEqual(baseline.groups.map((group) => group.id));
  });

  test("groups overlapping symbol and chunk variants into one finding", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeRawPairs: true, minConfidence: "high", limit: 5 });

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.variantCount).toBeGreaterThan(1);
    expect(result.groups[0]?.primaryLeft.kind).toBe("symbol");
    expect(result.groups[0]?.primaryRight.kind).toBe("symbol");
    expect(result.suggestions?.length).toBeGreaterThan(result.groups.length);
    // With includeRawPairs the variant list is unbounded, so coalescing must not
    // report omitted variants from deduping merged groups.
    expect(result.groups[0]?.omittedVariantCount).toBe(0);
  });

  test("omits raw unit pairs unless requested", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizePayments(rows: Array<{ amount: number; fee: number }>) {
  const output: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.fee;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const defaultResult = await findDuplicates(index, { minConfidence: "high", limit: 5 });
    const rawResult = await findDuplicates(index, { includeRawPairs: true, minConfidence: "high", limit: 5 });
    const defaultGroup = defaultResult.groups[0];
    const rawGroup = rawResult.groups[0];

    expect(defaultResult.groups.length).toBeGreaterThan(0);
    expect(defaultResult.suggestions).toBeUndefined();
    expect(defaultResult.omittedCounts.rawSuggestions).toBeGreaterThan(0);
    expect(defaultGroup?.rawPairCount).toBeGreaterThanOrEqual(defaultGroup?.variantCount ?? 0);
    expect(defaultGroup?.omittedVariantCount).toBe(
      (defaultGroup?.rawPairCount ?? 0) - (defaultGroup?.variantCount ?? 0),
    );
    expect(rawResult.suggestions?.length).toBeGreaterThan(0);
    expect(rawGroup?.rawPairCount).toBe(rawGroup?.variantCount);
    expect(rawGroup?.omittedVariantCount).toBe(0);
  });

  test("returns bounded groups with omission counts", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizePayments(rows: Array<{ amount: number; fee: number }>) {
  const output: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.fee;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    await writeProjectFile(root, "src/c.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "high", limit: 1 });

    expect(result.groups).toHaveLength(1);
    expect(result.omittedCounts.groups).toBeGreaterThan(0);
    expect(result.stats.candidatePairs).toBeGreaterThan(0);
    expect(result.stats.comparedPairs).toBeGreaterThan(0);
  });

  test("reports renamed near duplicates through normalized tokens", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/users.ts",
      `
export function scoreUsers(users: Array<{ active: boolean; points: number }>) {
  const scored: number[] = [];
  const labels: string[] = [];
  for (const user of users) {
    const base = user.active ? user.points : 0;
    const bonus = base > 50 ? 10 : 2;
    const label = bonus > 5 ? "priority" : "standard";
    labels.push(label);
    scored.push(base + bonus);
  }
  const total = scored.reduce((currentTotal, value) => currentTotal + value, 0);
  return total + labels.filter((label) => label.length > 0).length;
}
`,
    );
    await writeProjectFile(
      root,
      "src/accounts.ts",
      `
export function scoreAccounts(accounts: Array<{ enabled: boolean; credits: number }>) {
  const values: number[] = [];
  const tags: string[] = [];
  for (const account of accounts) {
    const baseValue = account.enabled ? account.credits : 0;
    const extra = baseValue > 50 ? 10 : 2;
    const tag = extra > 5 ? "priority" : "standard";
    tags.push(tag);
    values.push(baseValue + extra);
  }
  const sum = values.reduce((accumulator, current) => accumulator + current, 0);
  return sum + tags.filter((tag) => tag.length > 0).length;
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "medium", limit: 5 });
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/accounts.ts" || group.primaryRight.file === "src/accounts.ts",
    );

    expect(match).toBeDefined();
    expect(match?.cloneType === "renamed" || match?.cloneType === "near").toBeTruthy();
    expect(match?.metrics.tokenJaccard).toBeGreaterThan(0.6);
  });

  test("uses AST shape hashes as renamed-clone evidence", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/invoices.ts",
      `
export function priceInvoices(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  for (const row of rows) {
    if (row.amount > 100) {
      totals.push(row.amount + row.tax);
    } else {
      totals.push(row.amount - row.tax);
    }
  }
  return totals.reduce((sum, value) => sum + value, 0);
}
`,
    );
    await writeProjectFile(
      root,
      "src/packages.ts",
      `
export function pricePackages(packages: Array<{ weight: number; fee: number }>) {
  const values: number[] = [];
  for (const item of packages) {
    if (item.weight < 25) {
      values.push(item.weight - item.fee);
    } else {
      values.push(item.weight + item.fee);
    }
  }
  return values.reduce((total, current) => total - current, 0);
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "medium", limit: 5 });
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/invoices.ts" || group.primaryRight.file === "src/invoices.ts",
    );

    expect(match).toBeDefined();
    expect(match?.metrics.astShapeEqual).toBeTruthy();
    expect(match?.reasons).toContain("matching AST shape");
    expect(match?.cloneType).toBe("renamed");
  });

  test("trims CRLF and indentation when hashing AST shapes", async () => {
    const root = await makeTempProject();
    const invoiceSource = [
      "export class InvoiceShell { value = 1; }",
      "",
      "  export function summarizeInvoices(rows: Array<{ amount: number; tax: number }>) {  ",
      "    const totals: number[] = [];",
      "    for (const row of rows) {",
      "      if (row.amount > 50) {",
      "        totals.push(row.amount + row.tax);",
      "      } else {",
      "        totals.push(row.amount - row.tax);",
      "      }",
      "    }",
      "    return totals.reduce((sum, value) => sum + value, 0);",
      "  }  ",
      "",
    ].join("\r\n");
    const packageSource = [
      "export interface PackageShell { value: number; }",
      "",
      "  export function summarizePackages(packages: Array<{ weight: number; fee: number }>) {  ",
      "    const values: number[] = [];",
      "    for (const item of packages) {",
      "      if (item.weight > 50) {",
      "        values.push(item.weight + item.fee);",
      "      } else {",
      "        values.push(item.weight - item.fee);",
      "      }",
      "    }",
      "    return values.reduce((total, current) => total + current, 0);",
      "  }  ",
      "",
    ].join("\r\n");

    await writeProjectFile(root, "src/invoices.ts", invoiceSource);
    await writeProjectFile(root, "src/packages.ts", packageSource);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "medium", limit: 5 });
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/invoices.ts" || group.primaryRight.file === "src/invoices.ts",
    );

    expect(match).toBeDefined();
    expect(match?.metrics.astShapeEqual).toBeTruthy();
    expect(match?.reasons).toContain("matching AST shape");
  });

  test("uses git similarity hints to boost copied-file duplicate candidates", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/source.ts",
      `
export function collectInvoiceLabels(rows: Array<{ amount: number; tax: number }>) {
  const labels: string[] = [];
  for (const row of rows) {
    const total = row.amount + row.tax;
    const tier = total > 100 ? "large" : "small";
    labels.push(tier + ":" + total.toFixed(2));
  }
  return labels.filter((label) => label.includes(":")).join(",");
}
`,
    );
    await writeProjectFile(
      root,
      "src/copied.ts",
      `
export function collectShipmentLabels(items: Array<{ weight: number; fee: number }>) {
  const labels: string[] = [];
  for (const item of items) {
    const total = item.weight + item.fee;
    const tier = total > 100 ? "heavy" : "light";
    labels.push(tier + ":" + total.toFixed(2));
  }
  return labels.filter((label) => label.includes(":")).join(",");
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      minConfidence: "medium",
      limit: 5,
      similarityHints: [{ leftFile: "src/source.ts", rightFile: "src/copied.ts", similarityIndex: 92 }],
    });
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/copied.ts" || group.primaryRight.file === "src/copied.ts",
    );

    expect(match).toBeDefined();
    expect(match?.metrics.gitSimilarity).toBe(92);
    expect(match?.reasons).toContain("git similarity 92%");
  });

  test("uses git similarity hints for duplicate contexts when only the copied file is targeted", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/source.ts",
      `
export function renderInvoiceSummary(rows: Array<{ id: string; amount: number; paid: boolean }>) {
  const openIds: string[] = [];
  let openTotal = 0;
  for (const row of rows) {
    if (!row.paid) {
      openIds.push(row.id);
      openTotal += row.amount;
    }
  }
  return openIds.join("|") + ":" + openTotal.toFixed(2);
}
`,
    );
    await writeProjectFile(
      root,
      "src/copied.ts",
      `
export function compressSearchTerms(input: string[]) {
  const accepted: string[] = [];
  let acceptedLength = 0;
  for (const value of input) {
    if (value.trim()) {
      accepted.push(value.toLowerCase());
      acceptedLength += value.length;
    }
  }
  return accepted.join("|") + ":" + acceptedLength.toString();
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicateContext(
      index,
      { file: "src/copied.ts" },
      {
        minConfidence: "low",
        limit: 5,
        similarityHints: [{ leftFile: "src/source.ts", rightFile: "src/copied.ts", similarityIndex: 91 }],
      },
    );
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/copied.ts" || group.primaryRight.file === "src/copied.ts",
    );

    expect(match).toBeDefined();
    expect(match?.metrics.gitSimilarity).toBe(91);
    expect(match?.reasons).toContain("git similarity 91%");
  });

  test("ignores invalid and low git similarity hints", async () => {
    const root = await makeTempProject();

    await writeProjectFile(root, "src/a.ts", `export const alphaConfig = ["bravo", "charlie", "delta"];\n`);
    await writeProjectFile(root, "src/b.ts", `export const golfConfig = ["hotel", "india", "juliet"];\n`);

    const index = await buildProjectIndex(root);
    const lowSimilarity = await findDuplicates(index, {
      includeSmall: true,
      includeRawPairs: true,
      minConfidence: "low",
      similarityHints: [{ leftFile: "src/a.ts", rightFile: "src/b.ts", similarityIndex: 79 }],
    });
    const invalidSimilarity = await findDuplicates(index, {
      includeSmall: true,
      includeRawPairs: true,
      minConfidence: "low",
      similarityHints: [{ leftFile: "src/a.ts", rightFile: "src/b.ts", similarityIndex: Number.NaN }],
    });
    const highSimilarity = await findDuplicates(index, {
      includeSmall: true,
      includeRawPairs: true,
      minConfidence: "low",
      similarityHints: [{ leftFile: "src/a.ts", rightFile: "src/b.ts", similarityIndex: 90 }],
    });

    expect(lowSimilarity.suggestions?.some((suggestion) => suggestion.metrics.gitSimilarity !== undefined)).toBe(false);
    expect(invalidSimilarity.suggestions?.some((suggestion) => suggestion.metrics.gitSimilarity !== undefined)).toBe(
      false,
    );
    expect(highSimilarity.suggestions?.some((suggestion) => suggestion.metrics.gitSimilarity === 90)).toBe(true);
  });

  test("bounds high-fanout git similarity hints to aligned units", async () => {
    const root = await makeTempProject();
    const makeFunctions = (prefix: string) =>
      Array.from(
        { length: 16 },
        (_, index) => `
export function ${prefix}Value${index}(rows: Array<{ amount: number; fee: number }>) {
  const labels: string[] = [];
  for (const row of rows) {
    const total = row.amount + row.fee + ${index};
    labels.push(String(total));
  }
  return labels.join(",");
}
`,
      ).join("\n");

    await writeProjectFile(root, "src/source.ts", makeFunctions("source"));
    await writeProjectFile(root, "src/copied.ts", makeFunctions("copied"));

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSmall: true,
      includeRawPairs: true,
      minConfidence: "low",
      maxBucketSize: 8,
      similarityHints: [{ leftFile: "src/source.ts", rightFile: "src/copied.ts", similarityIndex: 92 }],
    });

    const hintSuggestions = result.suggestions?.filter((suggestion) => suggestion.metrics.gitSimilarity === 92) ?? [];
    expect(hintSuggestions.length).toBeLessThanOrEqual(8);
    expect(result.omittedCounts.oversizedBuckets).toBeGreaterThan(0);
    expect(hintSuggestions.length).toBeGreaterThan(0);
  });

  test("does not create git similarity candidates when a rename source is absent", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/new.ts",
      `
export function newValue(rows: number[]) {
  return rows.map((row) => row + 1).join(",");
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSmall: true,
      includeRawPairs: true,
      minConfidence: "low",
      similarityHints: [{ leftFile: "src/old.ts", rightFile: "src/new.ts", similarityIndex: 95 }],
    });

    expect(result.suggestions?.some((suggestion) => suggestion.metrics.gitSimilarity !== undefined)).toBe(false);
    expect(result.groups).toHaveLength(0);
  });

  test("does not promote unrelated matching AST shapes to medium confidence", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/invoices.ts",
      `
export function calculateInvoiceTotals(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  for (const row of rows) {
    if (row.amount > 1000) {
      totals.push(row.amount * row.tax);
    } else {
      totals.push(row.amount + row.tax);
    }
  }
  return totals.reduce((sum, value) => sum + value, 0);
}
`,
    );
    await writeProjectFile(
      root,
      "src/navigation.ts",
      `
export function renderNavigationLinks(nodes: Array<{ href: string; label: string }>) {
  const output: string[] = [];
  for (const node of nodes) {
    if (node.href.startsWith("https")) {
      output.push(node.label.toUpperCase());
    } else {
      output.push(node.href.toLowerCase());
    }
  }
  return output.filter((value) => value.length > 3).join("|");
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { minConfidence: "medium", limit: 5 });
    const match = result.groups.find(
      (group) => group.primaryLeft.file === "src/invoices.ts" || group.primaryRight.file === "src/invoices.ts",
    );

    expect(match).toBeUndefined();
  });

  test("does not report matching signatures as high-confidence symbol clones", async () => {
    const root = await makeTempProject();

    await writeProjectFile(
      root,
      "src/a.ts",
      `
export function sharedName(input: string): string {
  const reversed = input.split("").reverse();
  const upper = reversed.join("").toUpperCase();
  return upper.slice(0, 12);
}
`,
    );
    await writeProjectFile(
      root,
      "src/b.ts",
      `
export function sharedName(input: string): string {
  const parsed = JSON.parse(input) as { name?: string };
  if (typeof parsed.name === "string") {
    return parsed.name.trim().toLowerCase();
  }
  return "missing";
}
`,
    );

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSmall: true,
      minConfidence: "high",
    });

    expect(result.groups).toHaveLength(0);
  });

  test("filters small helpers unless explicitly included", async () => {
    const root = await makeTempProject();
    const source = `export function sameTiny(value: number) { return value + 1; }\n`;

    await writeProjectFile(root, "a.ts", source);
    await writeProjectFile(root, "b.ts", source);

    const index = await buildProjectIndex(root);
    const defaultResult = await findDuplicates(index, { minConfidence: "low" });
    const includedResult = await findDuplicates(index, { includeSmall: true, minConfidence: "high" });

    expect(defaultResult.groups).toHaveLength(0);
    expect(defaultResult.omittedCounts.belowThresholdUnits).toBeGreaterThan(0);
    expect(includedResult.groups.length).toBeGreaterThan(0);
  });

  test("rejects invalid token bounds", async () => {
    const root = await makeTempProject();

    await writeProjectFile(root, "src/a.ts", `export function a() { return 1; }\n`);

    const index = await buildProjectIndex(root);
    await expect(findDuplicates(index, { minTokens: 20, maxTokens: 10 })).rejects.toThrow(
      "Expected a value greater than or equal to minTokens",
    );
  });

  test("rejects invalid numeric options", async () => {
    const root = await makeTempProject();

    await writeProjectFile(root, "src/a.ts", `export function a() { return 1; }\n`);

    const index = await buildProjectIndex(root);
    await expect(findDuplicates(index, { limit: -1 })).rejects.toThrow(
      'Invalid limit value "-1". Expected a non-negative integer.',
    );
    await expect(findDuplicates(index, { minTokens: 0 })).rejects.toThrow(
      'Invalid minTokens value "0". Expected a positive integer.',
    );
    await expect(findDuplicates(index, { shingleSize: Number.NaN })).rejects.toThrow(
      'Invalid shingleSize value "NaN". Expected a positive integer.',
    );
    await expect(findDuplicates(index, { maxPairs: -1 })).rejects.toThrow(
      'Invalid maxPairs value "-1". Expected a non-negative integer.',
    );
  });

  test("keeps cross-language exact text in separate candidate buckets", async () => {
    const root = await makeTempProject();
    const source = `
export function sharedClone(rows) {
  const output = [];
  for (const row of rows) {
    const subtotal = row.amount + row.fee;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.js", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, { includeSmall: true, minConfidence: "high" });

    expect(result.groups).toHaveLength(0);
  });

  test("duplicates CLI detects duplicate JSON text files", async () => {
    const root = await makeTempProject();
    const source = JSON.stringify({
      workflows: [
        { name: "build", command: "npm run build", retries: 2 },
        { name: "test", command: "npm run test:ci", retries: 1 },
        { name: "lint", command: "npm run lint", retries: 1 },
      ],
      env: {
        CI: true,
        NODE_OPTIONS: "--max-old-space-size=4096",
      },
    });

    await writeProjectFile(root, "configs/a.json", source);
    await writeProjectFile(root, "configs/b.json", source);

    const result = await captureCli(
      ["duplicates", "--root", ".", "configs", "--json", "--min-confidence", "high", "--limit", "1"],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string; tokenCount?: number }; primaryRight?: { file?: string } }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.groups?.[0]?.primaryLeft?.file).toBe("configs/a.json");
    expect(parsed.groups?.[0]?.primaryRight?.file).toBe("configs/b.json");
    expect(parsed.groups?.[0]?.primaryLeft?.tokenCount).toBeGreaterThan(40);
  });
  test("duplicates CLI honors repeated ignore-glob filters", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function summarizeOrders(rows: number[]) {
  const output: number[] = [];
  for (const row of rows) output.push(row * 2 + 1);
  return output;
}
`;
    const ignoredSource = `
export function ignoredOrders(rows: number[]) {
  const output: number[] = [];
  for (const row of rows) output.push(row * 2 + 1);
  return output;
}
`;

    await writeProjectFile(root, "src/a.ts", duplicateSource);
    await writeProjectFile(root, "src/b.ts", duplicateSource);
    await writeProjectFile(root, "tests/c.ts", ignoredSource);
    await writeProjectFile(root, "docs/dummy.ts", ignoredSource);

    const result = await captureCli(
      [
        "duplicates",
        "--root",
        ".",
        "--json",
        "--ignore-glob",
        "tests/**",
        "--ignore-glob",
        "docs/**",
        "--include-small",
      ],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(parsed.groups?.length).toBeGreaterThan(0);
    for (const group of parsed.groups ?? []) {
      expect(group.primaryLeft?.file?.startsWith("src/")).toBeTruthy();
      expect(group.primaryRight?.file?.startsWith("src/")).toBeTruthy();
    }
  });

  test("duplicates CLI warns when scan-root-relative ignore-globs miss under include roots", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function summarizeOrders(rows: number[]) {
  return rows.map((row) => row * 2 + 1);
}
`;

    await writeProjectFile(root, "tests/languages/ts/a.ts", duplicateSource);
    await writeProjectFile(root, "tests/languages/ts/b.ts", duplicateSource);

    const result = await captureCli(
      ["duplicates", "--root", ".", "tests", "--pretty", "--include-small", "--ignore-glob", "tests/languages/**"],
      { cwd: root },
    );

    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toContain(
      'Warning: --ignore-glob "tests/languages/**" matched no files under scan root "tests".',
    );
    expect(result.stderr).toContain('Did you mean "languages/**"?');
    expect(result.stdout).toContain("tests/languages/ts/a.ts");
  });

  test("duplicates CLI supports project-root-relative ignore-root-glob filters", async () => {
    const root = await makeTempProject();
    const duplicateSource = `
export function summarizeOrders(rows: number[]) {
  return rows.map((row) => row * 2 + 1);
}
`;

    await writeProjectFile(root, "tests/languages/ts/a.ts", duplicateSource);
    await writeProjectFile(root, "tests/languages/ts/b.ts", duplicateSource);
    await writeProjectFile(root, "tests/unit/a.ts", duplicateSource);
    await writeProjectFile(root, "tests/unit/b.ts", duplicateSource);

    const result = await captureCli(
      ["duplicates", "--root", ".", "tests", "--json", "--include-small", "--ignore-root-glob", "tests/languages/**"],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(parsed.groups?.length).toBeGreaterThan(0);
    for (const group of parsed.groups ?? []) {
      expect(group.primaryLeft?.file?.startsWith("tests/unit/")).toBeTruthy();
      expect(group.primaryRight?.file?.startsWith("tests/unit/")).toBeTruthy();
    }
  });

  test("duplicates CLI rejects glob-like positional scan roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(
      runDuplicatesCliForValidation(["duplicates", "--root", ".", "src", "--ignore-glob", "tests/**", "docs/**"], root),
    ).rejects.toThrow('Invalid duplicates path "docs/**". Positional paths are scan roots, not glob patterns.');
  });
  test("duplicates CLI accepts literal include roots with bracketed directory names", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  return value.toUpperCase();
}
`;

    await writeProjectFile(root, "src/app/[slug]/a.ts", source);
    await writeProjectFile(root, "src/app/[slug]/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src/app/[slug]", "--json", "--include-small"], {
      cwd: root,
    });
    const warmResult = await captureCli(
      ["duplicates", "--root", ".", "src/app/[slug]", "--json", "--include-small", "--progress"],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(parsed.groups?.length).toBeGreaterThan(0);
    expect(parsed.groups?.[0]?.primaryLeft?.file?.startsWith("src/app/[slug]/")).toBeTruthy();
    expect(parsed.groups?.[0]?.primaryRight?.file?.startsWith("src/app/[slug]/")).toBeTruthy();
    expect(warmResult.stderr).toContain("Checked project index");
    expect(warmResult.stderr).not.toContain("Building project index");
  });

  test("duplicates CLI reuses the project cache across varying ignore-glob filters", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/anchor.ts", "export const anchor = 1;\n");
    await writeProjectFile(root, "data/a.json", '{"value":"duplicate text source"}\n');
    await writeProjectFile(root, "data/b.json", '{"value":"duplicate text source"}\n');

    const ignoredBoth = await captureCli(
      [
        "duplicates",
        "--root",
        ".",
        "--json",
        "--include-small",
        "--ignore-glob",
        "data/a.json",
        "--ignore-glob",
        "data/b.json",
        "--progress",
      ],
      { cwd: root },
    );
    const ignoredOne = await captureCli(
      ["duplicates", "--root", ".", "--json", "--include-small", "--ignore-glob", "data/a.json", "--progress"],
      { cwd: root },
    );

    expect(ignoredBoth.exitCode).toBeUndefined();
    expect(ignoredOne.exitCode).toBeUndefined();
    expect(ignoredOne.stderr).toContain("Checking project index");
    expect(ignoredOne.stderr).toContain("Checked project index");
    expect(ignoredOne.stderr).not.toContain("Building project index");
    expect(ignoredOne.stderr).not.toContain("Updating project index");
  });

  test("duplicates CLI cleanup profile defaults to reduced-lines and summary output", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  const normalized = value.trim().toUpperCase();
  return normalized.slice(0, 12);
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    await writeProjectFile(root, "src/c.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--profile", "cleanup", "--include-small"], {
      cwd: root,
    });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("Sorted by: reduced-lines");
    expect(result.stdout).toContain("Summary:");
    expect(result.stdout).toContain("labels=production-helper-extraction");
    expect(result.stdout).toContain("cluster=3loc:formatUsage");
  });

  test("duplicates CLI cleanup profile JSON exposes reduced lines and cluster fields", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  const normalized = value.trim().toUpperCase();
  return normalized.slice(0, 12);
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    await writeProjectFile(root, "src/c.ts", source);

    const result = await captureCli(
      ["duplicates", "--root", ".", "src", "--json", "--profile", "cleanup", "--include-small"],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      schemaVersion: number;
      groups?: Array<{
        reducedLines?: number;
        estimatedLinesSaved?: number;
        cleanupLabels?: string[];
        locations?: Array<{ file?: string }>;
        cluster?: { locationCount?: number; estimatedLinesSaved?: number };
      }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(parsed.schemaVersion).toBe(3);
    expect(parsed.groups?.[0]?.reducedLines).toBeGreaterThan(0);
    expect(parsed.groups?.[0]?.estimatedLinesSaved).toBe(parsed.groups?.[0]?.reducedLines);
    expect(parsed.groups?.[0]?.cleanupLabels).toContain("production-helper-extraction");
    expect(parsed.groups?.[0]?.locations).toHaveLength(2);
    expect(parsed.groups?.[0]?.cluster?.locationCount).toBe(3);
  });
  test("duplicates CLI reduced-lines sort ranks larger duplicate groups first", async () => {
    const root = await makeTempProject();
    const smallSource = `
export function shortFormat(value: string) {
  return value.trim();
}
`;
    const largeSource = `
export function expandBudget(values: number[]) {
  const adjusted = values.map((value) => value * 4 + 3);
  const filtered = adjusted.filter((value) => value > 10);
  const total = filtered.reduce((sum, value) => sum + value, 0);
  return total.toString();
}
`;

    await writeProjectFile(root, "src/small-a.ts", smallSource);
    await writeProjectFile(root, "src/small-b.ts", smallSource);
    await writeProjectFile(root, "src/large-a.ts", largeSource);
    await writeProjectFile(root, "src/large-b.ts", largeSource);

    const result = await captureCli(
      ["duplicates", "--root", ".", "src", "--json", "--sort", "reduced-lines", "--include-small"],
      { cwd: root },
    );
    const parsed = JSON.parse(result.stdout) as {
      groups?: Array<{ reducedLines?: number; primaryLeft?: { file?: string } }>;
    };

    expect(result.exitCode).toBeUndefined();
    expect(parsed.groups?.[0]?.primaryLeft?.file).toBe("src/large-a.ts");
    expect(parsed.groups?.[0]?.reducedLines).toBeGreaterThan(parsed.groups?.[1]?.reducedLines ?? 0);
  });

  test("duplicates CLI supports suppressing the pretty summary footer", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  return value.toUpperCase();
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(
      ["duplicates", "--root", ".", "src", "--profile", "cleanup", "--include-small", "--no-summary"],
      { cwd: root },
    );

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain("Summary:");
  });
  test("duplicates CLI rejects brace glob positional roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(runCliOrThrow(["duplicates", "src/{api,web}"], { cwd: root })).rejects.toThrow(
      'Invalid duplicates path "src/{api,web}". Positional paths are scan roots, not glob patterns.',
    );
  });
  test("duplicates CLI rejects character-class positional roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(runCliOrThrow(["duplicates", "src/[ab]"], { cwd: root })).rejects.toThrow(
      'Invalid duplicates path "src/[ab]". Positional paths are scan roots, not glob patterns.',
    );
  });
  test("duplicates CLI rejects range-style positional roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(runCliOrThrow(["duplicates", "src/[a-z]"], { cwd: root })).rejects.toThrow(
      'Invalid duplicates path "src/[a-z]". Positional paths are scan roots, not glob patterns.',
    );
  });
  test("duplicates CLI rejects longer character-class positional roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(runCliOrThrow(["duplicates", "src/[abc]"], { cwd: root })).rejects.toThrow(
      'Invalid duplicates path "src/[abc]". Positional paths are scan roots, not glob patterns.',
    );
  });

  test("duplicates CLI rejects glob-like single positional roots with guidance", async () => {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/a.ts", "export const a = 1;\n");

    await expect(runCliOrThrow(["duplicates", "docs/**"], { cwd: root })).rejects.toThrow(
      'Invalid duplicates path "docs/**". Positional paths are scan roots, not glob patterns.',
    );
  });
  test("duplicates CLI does not mark help-prefixed helpers as cli boilerplate", async () => {
    const root = await makeTempProject();
    const source = `
export function helpTextForCommand(value: string) {
  return value.toUpperCase();
}
`;

    await writeProjectFile(root, "src/cli/a.ts", source);
    await writeProjectFile(root, "src/cli/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--pretty", "--include-small"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain("family=cli-boilerplate");
  });

  test("duplicates CLI defaults to pretty actionability output", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  return value.toUpperCase();
}
`;

    await writeProjectFile(root, "src/cli/a.ts", source);
    await writeProjectFile(root, "src/cli/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--include-small"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("Duplicate groups shown:");
    expect(result.stdout).toContain("Sorted by: actionability");
    expect(result.stdout).toContain("family=cli-boilerplate");
  });

  test("duplicates CLI pretty output includes heuristic family annotations", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  return value.toUpperCase();
}
`;

    await writeProjectFile(root, "src/cli/a.ts", source);
    await writeProjectFile(root, "src/cli/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--pretty", "--include-small"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("Sorted by: actionability");
    expect(result.stdout).toContain("family=cli-boilerplate");
    expect(result.stdout).toContain("src/cli/a.ts:2-4 formatUsage <-> src/cli/b.ts:2-4 formatUsage");
  });
  test("duplicates CLI rejects --pretty with --raw-pairs", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--pretty", "--raw-pairs"], { cwd: root });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "Invalid flag combination: --raw-pairs is only supported with similarity-ranked JSON output.",
    );
  });
  test("duplicates CLI rejects cleanup profile with raw-pairs", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(
      ["duplicates", "--root", ".", "src", "--json", "--profile", "cleanup", "--raw-pairs"],
      { cwd: root },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Invalid flag combination: --profile cleanup is not supported with --raw-pairs.");
  });

  test("duplicates CLI gives --json precedence over --pretty", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--json", "--pretty"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });
  test("duplicates CLI rejects --sort actionability with --raw-pairs", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "src", "--sort", "actionability", "--raw-pairs"], {
      cwd: root,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "Invalid flag combination: --raw-pairs is only supported with similarity-ranked JSON output.",
    );
  });

  test("duplicates CLI can sort JSON output by actionability", async () => {
    const root = await makeTempProject();
    const sourceDuplicateA = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;
    const sourceDuplicateB = `
export function collectOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;
    const declarationDuplicate = `
export interface NormalizedModeMap {
  on: "enabled";
  off: "disabled";
  standby: "paused";
  maintenance: "offline";
}
`;

    await writeProjectFile(root, "src/a.ts", sourceDuplicateA);
    await writeProjectFile(root, "src/b.ts", sourceDuplicateB);
    await writeProjectFile(root, "types/a.d.ts", declarationDuplicate);
    await writeProjectFile(root, "types/b.d.ts", declarationDuplicate);

    const defaultResult = await captureCli(["duplicates", "--root", ".", "--json", "--include-small", "--limit", "1"], {
      cwd: root,
    });
    const actionabilityResult = await captureCli(
      ["duplicates", "--root", ".", "--json", "--sort", "actionability", "--include-small", "--limit", "1"],
      { cwd: root },
    );
    const defaultParsed = JSON.parse(defaultResult.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
    };
    const actionabilityParsed = JSON.parse(actionabilityResult.stdout) as {
      groups?: Array<{ primaryLeft?: { file?: string }; primaryRight?: { file?: string } }>;
      omittedCounts?: { groups?: number; rawSuggestions?: number };
    };

    expect(defaultResult.exitCode).toBeUndefined();
    expect(actionabilityResult.exitCode).toBeUndefined();
    expect(defaultParsed.groups).toHaveLength(1);
    expect(actionabilityParsed.groups).toHaveLength(1);
    expect(defaultParsed.groups?.[0]?.primaryLeft?.file?.startsWith("types/")).toBeTruthy();
    expect(defaultParsed.groups?.[0]?.primaryRight?.file?.startsWith("types/")).toBeTruthy();
    expect(actionabilityParsed.groups?.[0]?.primaryLeft?.file?.startsWith("src/")).toBeTruthy();
    expect(actionabilityParsed.groups?.[0]?.primaryRight?.file?.startsWith("src/")).toBeTruthy();
  });
  test("duplicates CLI actionability sort keeps omitted group counts aligned", async () => {
    const root = await makeTempProject();
    const sourceDuplicateA = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;
    const sourceDuplicateB = `
export function collectOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;
    const declarationDuplicate = `
export interface NormalizedModeMap {
  on: "enabled";
  off: "disabled";
  standby: "paused";
  maintenance: "offline";
}
`;

    await writeProjectFile(root, "src/a.ts", sourceDuplicateA);

    await writeProjectFile(root, "src/b.ts", sourceDuplicateB);
    await writeProjectFile(root, "types/a.d.ts", declarationDuplicate);
    await writeProjectFile(root, "types/b.d.ts", declarationDuplicate);
    const result = await captureCli(
      ["duplicates", "--root", ".", "--json", "--sort", "actionability", "--include-small", "--limit", "1"],
      { cwd: root },
    );
    const defaultResult = await captureCli(["duplicates", "--root", ".", "--json", "--include-small", "--limit", "1"], {
      cwd: root,
    });
    const defaultParsed = JSON.parse(defaultResult.stdout) as {
      omittedCounts?: { groups?: number; rawSuggestions?: number };
    };
    const parsed = JSON.parse(result.stdout) as {
      omittedCounts?: { groups?: number; rawSuggestions?: number };
    };

    expect(defaultResult.exitCode).toBeUndefined();
    expect(result.exitCode).toBeUndefined();
    expect(parsed.omittedCounts?.groups).toBeGreaterThan(0);
    expect(parsed.omittedCounts?.rawSuggestions).toBe(defaultParsed.omittedCounts?.rawSuggestions);
  });

  test("duplicates CLI pretty output labels declaration-only groups", async () => {
    const root = await makeTempProject();
    const source = `export interface NormalizedModeMap { on: "enabled"; off: "disabled"; }\n`;

    await writeProjectFile(root, "types/a.d.ts", source);
    await writeProjectFile(root, "types/b.d.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "--pretty", "--include-small"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("family=declaration-mirror");
    expect(result.stdout).toContain("types/a.d.ts:1-1");
    expect(result.stdout).toContain("types/b.d.ts:1-1");
  });
  test("duplicates CLI pretty output distinguishes limit zero from no matches", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: number[]) {
  let total = 0;
  for (const row of rows) total += row * 2 + 1;
  return total;
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const result = await captureCli(
      ["duplicates", "--root", ".", "src", "--pretty", "--include-small", "--limit", "0"],
      { cwd: root },
    );

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("All duplicate groups were omitted by the current limit.");
    expect(result.stdout).not.toContain("No duplicate groups matched the current filters.");
  });

  test("duplicates CLI does not label mixed source and declaration groups as declaration mirrors", async () => {
    const root = await makeTempProject();
    const source = `export type Mode = "on" | "off";\n`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "types/a.d.ts", source);

    const result = await captureCli(["duplicates", "--root", ".", "--pretty", "--include-small"], { cwd: root });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain("src/a.ts:1-1");
    expect(result.stdout).toContain("types/a.d.ts:1-1");
    expect(result.stdout).not.toContain("family=declaration-mirror");
  });

  test("accepts project-relative file filters", async () => {
    const root = await makeTempProject();
    const source = `export function sameTiny(value: number) { return value + 1; }\n`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      projectRoot: root,
      files: ["src/a.ts", "src/b.ts"],
      includeSmall: true,
      minConfidence: "high",
    });

    expect(result.groups.length).toBeGreaterThan(0);
    expect(result.groups[0]?.primaryLeft.file).toBe("src/a.ts");
  });

  test("rejects duplicate file filters outside the project root", async () => {
    const root = await makeTempProject();
    const outsideFile = path.join(path.dirname(root), "outside.ts").replace(/\\/g, "/");

    await writeProjectFile(root, "src/a.ts", `export function a() { return 1; }\n`);

    const index = await buildProjectIndex(root);
    await expect(
      findDuplicates(index, {
        projectRoot: root,
        files: [outsideFile],
      }),
    ).rejects.toThrow("Duplicate input file is outside project root");
  });

  test("includes same-file non-overlapping clones only when requested", async () => {
    const root = await makeTempProject();
    const source = `
export function firstClone(rows: number[]) {
  const output: number[] = [];
  for (const row of rows) {
    const doubled = row * 2;
    const adjusted = doubled + 3;
    output.push(adjusted);
  }
  return output.filter((value) => value > 10).join(",");
}

export function secondClone(rows: number[]) {
  const output: number[] = [];
  for (const row of rows) {
    const doubled = row * 2;
    const adjusted = doubled + 3;
    output.push(adjusted);
  }
  return output.filter((value) => value > 10).join(",");
}
`;

    await writeProjectFile(root, "src/local.ts", source);

    const index = await buildProjectIndex(root);
    const defaultResult = await findDuplicates(index, { includeSmall: true, minConfidence: "medium" });
    const sameFileResult = await findDuplicates(index, {
      includeSmall: true,
      includeSameFile: true,
      minConfidence: "medium",
    });

    expect(defaultResult.groups).toHaveLength(0);
    expect(sameFileResult.groups.length).toBeGreaterThan(0);
    expect(sameFileResult.groups[0]?.primaryLeft.file).toBe("src/local.ts");
    expect(sameFileResult.groups[0]?.primaryRight.file).toBe("src/local.ts");
  });

  test("does not collapse same-file inner clones into self-duplicate groups", async () => {
    const root = await makeTempProject();
    const source = `
export class InvoiceNormalizer {
  normalizeDomestic(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }

  normalizeInternational(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }
}
`;

    await writeProjectFile(root, "src/local-class.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSameFile: true,
      minConfidence: "high",
      limit: 10,
    });

    const sameFileGroups = result.groups.filter((group) => group.primaryLeft.file === group.primaryRight.file);
    expect(sameFileGroups.length).toBeGreaterThan(0);
    for (const group of sameFileGroups) {
      expect({ startLine: group.primaryLeft.startLine, endLine: group.primaryLeft.endLine }).not.toEqual({
        startLine: group.primaryRight.startLine,
        endLine: group.primaryRight.endLine,
      });
    }
  });

  test("coalesces repeated groups with the same primary ranges", async () => {
    const root = await makeTempProject();
    const source = `
export class InvoiceNormalizer {
  normalizeDomestic(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }

  normalizeInternational(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSameFile: true,
      minConfidence: "high",
      limit: 20,
    });
    const primaryPairKeys = result.groups.map((group) => {
      const left = `${group.primaryLeft.file}:${group.primaryLeft.startLine}-${group.primaryLeft.endLine}`;
      const right = `${group.primaryRight.file}:${group.primaryRight.startLine}-${group.primaryRight.endLine}`;
      return [left, right].sort().join("=");
    });

    expect(result.groups.length).toBeGreaterThan(0);
    expect(new Set(primaryPairKeys).size).toBe(primaryPairKeys.length);
  });
  test("coalescing repeated groups keeps named symbol locations for identical spans", async () => {
    const root = await makeTempProject();
    const source = `
export function formatUsage(value: string) {
  const normalized = value.trim().toUpperCase();
  return normalized.slice(0, 12);
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSmall: true,
      minConfidence: "high",
      limit: 20,
    });
    const group = result.groups.find((candidate) =>
      candidate.locations.every((location) => location.file.startsWith("src/")),
    );

    expect(group).toBeDefined();
    expect(group?.locations.map((location) => location.name)).toContain("formatUsage");
    expect(group?.cleanupLabels).toContain("production-helper-extraction");
  });

  test("recomputes saved lines after coalescing repeated primary ranges", async () => {
    const root = await makeTempProject();
    const source = `
export class InvoiceNormalizer {
  normalizeDomestic(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }

  normalizeInternational(rows: Array<{ amount: number; tax: number }>) {
    const output: string[] = [];
    for (const row of rows) {
      const subtotal = row.amount + row.tax;
      const rounded = Math.round(subtotal * 100) / 100;
      const label = rounded > 100 ? "large" : "small";
      output.push(label + ":" + rounded.toFixed(2));
    }
    return output.filter((value) => value.includes(":")).join(",");
  }
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSameFile: true,
      minConfidence: "high",
      limit: 20,
    });
    const group = result.groups.find((candidate) => candidate.locations.length > 2);
    expect(group).toBeDefined();
    expect(group?.locations.length).toBeGreaterThan(2);
    const spansByFile = new Map<string, Array<{ startLine: number; endLine: number }>>();
    for (const location of group?.locations ?? []) {
      const spans = spansByFile.get(location.file) ?? [];
      spans.push({ startLine: location.startLine, endLine: location.endLine });
      spansByFile.set(location.file, spans);
    }
    const mergedLengths = Array.from(spansByFile.values()).flatMap((spans) => {
      const sorted = [...spans].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
      const lengths: number[] = [];
      let currentStart = 0;
      let currentEnd = 0;
      let hasCurrent = false;
      for (const span of sorted) {
        if (!hasCurrent) {
          currentStart = span.startLine;
          currentEnd = span.endLine;
          hasCurrent = true;
          continue;
        }
        if (span.startLine <= currentEnd) {
          currentEnd = Math.max(currentEnd, span.endLine);
          continue;
        }
        lengths.push(currentEnd - currentStart + 1);
        currentStart = span.startLine;
        currentEnd = span.endLine;
      }
      if (hasCurrent) lengths.push(currentEnd - currentStart + 1);
      return lengths;
    });
    const total = mergedLengths.reduce((sum, length) => sum + length, 0);
    const expectedSaved = Math.max(0, total - Math.max(...mergedLengths));
    expect(group?.estimatedLinesSaved).toBe(expectedSaved);
  });

  test("duplicates CLI emits bounded JSON groups", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: Array<{ amount: number; tax: number }>) {
  const output: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/orders-a.ts", source);
    await writeProjectFile(root, "src/orders-b.ts", source);

    const result = await captureCli(["duplicates", "src", "--json", "--min-confidence", "high", "--limit", "1"], {
      cwd: root,
    });
    const parsed = JSON.parse(result.stdout) as { groups?: Array<{ score?: number }> };

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.groups?.[0]?.score).toBeGreaterThan(90);
  });

  test("duplicates CLI includes raw suggestions only with --raw-pairs", async () => {
    const root = await makeTempProject();
    const source = `
export function summarizeOrders(rows: Array<{ amount: number; tax: number }>) {
  const output: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/orders-a.ts", source);
    await writeProjectFile(root, "src/orders-b.ts", source);

    const defaultResult = await captureCli(
      ["duplicates", "src", "--json", "--min-confidence", "high", "--limit", "5"],
      { cwd: root },
    );
    const rawResult = await captureCli(
      ["duplicates", "src", "--json", "--min-confidence", "high", "--limit", "5", "--raw-pairs"],
      { cwd: root },
    );
    const defaultParsed = JSON.parse(defaultResult.stdout) as { suggestions?: unknown[] };
    const rawParsed = JSON.parse(rawResult.stdout) as { suggestions?: unknown[] };

    expect(defaultResult.exitCode).toBeUndefined();
    expect(rawResult.exitCode).toBeUndefined();
    expect(defaultParsed.suggestions).toBeUndefined();
    expect(rawParsed.suggestions?.length).toBeGreaterThan(0);
  });

  test("duplicates CLI accepts a zero suggestion limit", async () => {
    const root = await makeTempProject();
    const source = `
export function sameRows(rows: number[]) {
  const output: number[] = [];
  for (const row of rows) {
    output.push(row * 2 + 1);
  }
  return output.join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    const countOnly = await findDuplicates(await buildProjectIndex(root), { countOnly: true, minConfidence: "high" });

    const result = await captureCli(["duplicates", "--root", ".", "src", "--json", "--limit", "0", "--include-small"], {
      cwd: root,
    });
    const parsed = JSON.parse(result.stdout) as {
      groups?: unknown[];
      omittedCounts?: { groups?: number; candidatePairs?: number };
      stats?: { candidatePairs?: number };
    };

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(parsed.groups).toHaveLength(0);
    expect(parsed.omittedCounts?.groups).toBeGreaterThan(0);
    expect(parsed.omittedCounts?.candidatePairs).toBe(0);
    expect(parsed.stats?.candidatePairs).toBeGreaterThan(0);
    expect(countOnly.groups).toHaveLength(0);
    expect(countOnly.omittedCounts.groups).toBeGreaterThan(0);
    expect(countOnly.omittedCounts.candidatePairs).toBeGreaterThan(0);
    expect(countOnly.omittedCounts.candidatePairs).toBeLessThan(countOnly.stats.candidatePairs);
  });

  test("counts only considered fingerprints when oversized buckets are skipped", async () => {
    const root = await makeTempProject();
    const punctuationBlock = (characters: string, lines: number): string =>
      Array.from({ length: lines }, (_, line) => {
        let value = "";
        for (let offset = 0; offset < 5; offset++) {
          value += characters[(line * 7 + offset * 3) % characters.length];
        }
        return value;
      }).join("\n");
    const commonOversizedBlock = punctuationBlock("(){}[]<>+-*/%=!?:;,.|&^~", 40);
    const sharedEligibleBlock = punctuationBlock("@#$\\_", 8);
    const leftUniqueBlock = punctuationBlock("(){}[]<>+-*/%=!?:;,.|&^~", 80);
    const rightUniqueBlock = punctuationBlock("~~~~^^^^||||&&&&!!!!????::::;;;;,,,,....", 80);
    const thirdUniqueBlock = punctuationBlock("<<<<>>>>====++++----****////%%%%", 10);

    await writeProjectFile(root, "src/index.ts", "export const marker = 1;\n");
    await writeProjectFile(root, "src/a.txt", `${commonOversizedBlock}\n${sharedEligibleBlock}\n${leftUniqueBlock}\n+`);
    await writeProjectFile(
      root,
      "src/b.txt",
      `${commonOversizedBlock}\n${sharedEligibleBlock}\n${rightUniqueBlock}\n-`,
    );
    await writeProjectFile(root, "src/c.txt", `${commonOversizedBlock}\n${thirdUniqueBlock}\n#`);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      projectRoot: root,
      files: ["src/a.txt", "src/b.txt", "src/c.txt"],
      includeSmall: true,
      maxBucketSize: 2,
      minConfidence: "low",
    });

    expect(result.omittedCounts.oversizedBuckets).toBeGreaterThan(0);
    expect(
      result.groups.some((group) => group.primaryLeft.file === "src/a.txt" && group.primaryRight.file === "src/b.txt"),
    ).toBeTruthy();
  });

  test("skips oversized candidate buckets", async () => {
    const root = await makeTempProject();
    const source = `
export function sharedOversizedClone(rows) {
  const output = [];
  for (const row of rows) {
    const subtotal = row.amount + row.fee;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    output.push(label + ":" + rounded.toFixed(2));
  }
  return output.filter((value) => value.includes(":")).join(",");
}
`;

    await writeProjectFile(root, "src/a.ts", source);
    await writeProjectFile(root, "src/b.ts", source);
    await writeProjectFile(root, "src/c.ts", source);

    const index = await buildProjectIndex(root);
    const result = await findDuplicates(index, {
      includeSmall: true,
      maxBucketSize: 2,
      minConfidence: "high",
    });

    expect(result.groups).toHaveLength(0);
    expect(result.omittedCounts.oversizedBuckets).toBeGreaterThan(0);
  });

  test("hits identity-keyed parsed cache when duplicate AST path casing differs", async () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    const root = await makeTempProject();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      setFileIdentityCaseInsensitive(true);
      fileIdentityKey("freeze-case-mode");

      const source = "export function helper() {\n  return 1;\n}\n";
      const displayFile = await writeProjectFile(root, "src/Util.ts", source);
      const index = await buildProjectIndex(root, { cache: "off" });
      const { ensureParsedContext } = await import("../src/indexer/parse-context.js");
      const parsed = await ensureParsedContext(displayFile);
      index.parsed = new Map([[fileIdentityKey(displayFile), parsed]]);

      const queryFile = displayFile.replace(/Util\.ts$/i, "UTIL.ts");
      expect(queryFile).not.toBe(displayFile);
      expect(fileIdentityKey(queryFile)).toBe(fileIdentityKey(displayFile));
      expect(index.parsed.has(queryFile)).toBe(false);

      const context = await getDuplicateAstContext(index, queryFile, source, new Map());
      expect(context?.source).toBe(source);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });
});

test("C5: scopes duplicate-unit cache by project root so relative paths and handles match each root", async () => {
  const root = await makeTempProject();
  const subDir = path.join(root, "packages", "core").replace(/\\/g, "/");
  await fsp.mkdir(subDir, { recursive: true });

  const sourceA = `
export function calculatePaymentTotal(amount: number, taxRate: number): number {
  const baseTax = amount * taxRate;
  const surcharge = baseTax > 100 ? 25 : 10;
  const finalTax = baseTax + surcharge;
  const rounded = Math.round(finalTax * 100) / 100;
  return amount + rounded;
}
`;
  const sourceB = `
export function computeBillingSummary(amount: number, taxRate: number): number {
  const baseTax = amount * taxRate;
  const surcharge = baseTax > 100 ? 25 : 10;
  const finalTax = baseTax + surcharge;
  const rounded = Math.round(finalTax * 100) / 100;
  return amount + rounded;
}
`;
  await writeProjectFile(root, "packages/core/billingA.ts", sourceA);
  await writeProjectFile(root, "packages/core/billingB.ts", sourceB);

  // 1. Run duplicates scoped to subDir (packages/core) with memory cache active
  const indexSub = await buildProjectIndex(subDir, { cache: "memory" });
  const resultSub = await findDuplicates(indexSub, { minTokens: 10, includeSmall: true, minConfidence: "high" });
  expect(resultSub.groups.length).toBeGreaterThan(0);
  const subFiles = resultSub.groups.flatMap((g) => g.locations.map((loc) => loc.file));
  expect(subFiles).toContain("billingA.ts");
  expect(subFiles).toContain("billingB.ts");
  expect(subFiles).not.toContain("packages/core/billingA.ts");
  for (const group of resultSub.groups) {
    for (const loc of group.locations) {
      expect(loc.file).not.toMatch(/^packages\//);
      expect(loc.handle).not.toContain("packages");
    }
  }

  // 2. Run duplicates scoped to root with the same files and memory cache active
  const indexRoot = await buildProjectIndex(root, { cache: "memory" });
  const resultRoot = await findDuplicates(indexRoot, { minTokens: 10, includeSmall: true, minConfidence: "high" });
  expect(resultRoot.groups.length).toBeGreaterThan(0);
  const rootFiles = resultRoot.groups.flatMap((g) => g.locations.map((loc) => loc.file));
  expect(rootFiles).toContain("packages/core/billingA.ts");
  expect(rootFiles).toContain("packages/core/billingB.ts");
  for (const group of resultRoot.groups) {
    for (const loc of group.locations) {
      expect(loc.file).toMatch(/^packages\/core\//);
      expect(loc.handle).toContain("packages%2Fcore%2F");
    }
  }
});

test("C5: cleanly rejects older duplicate unit cache versions on disk", async () => {
  const root = await makeTempProject();
  let index;
  try {
    const source = `
export function processInvoiceItems(items: Array<{ price: number; qty: number }>): number {
  let sum = 0;
  for (const item of items) {
    const lineTotal = item.price * item.qty;
    const discount = lineTotal > 500 ? lineTotal * 0.1 : 0;
    sum += lineTotal - discount;
  }
  return sum;
}
`;
    const file = await writeProjectFile(root, "src/invoice.ts", source);
    index = await buildProjectIndex(root, { cache: "disk" });
    const variant = duplicateUnitCacheVariant(index, 10, 1000, 5, 20);

    // Seed disk cache with old version (DUPLICATE_UNIT_CACHE_VERSION - 1)
    const diskDb = duplicateUnitDiskCache(index);
    expect(diskDb?.statements).toBeDefined();
    const sig = index.manifestEntries?.get(file)?.sig ?? "test-sig";
    const oldVersion = DUPLICATE_UNIT_CACHE_VERSION - 1;
    if (!diskDb) throw new Error("expected an open duplicate-unit cache database");
    diskDb.statements!.write.run(file, variant, sig, oldVersion, Buffer.from("dummy-payload"), Date.now());

    // tryLoadDuplicateUnitsFromCache must return null because version does not match
    const loaded = tryLoadDuplicateUnitsFromCache(index, file, variant);
    expect(loaded).toBeNull();
  } finally {
    if (index) {
      closeDuplicateUnitCacheForIndex(index);
    }
  }
});

test("C5: reopened duplicate unit cache recomputes units stored under a previous construction version", async () => {
  const root = await makeTempProject();
  let index: Awaited<ReturnType<typeof buildProjectIndex>> | undefined;
  try {
    const source = [
      "mod inner {",
      "    pub fn keep_wrapped() {",
      "        let value = 1;",
      "    }",
      "}",
      "mod duplicateImportMarker;",
      "fn keep_rust() {}",
      "",
    ].join("\n");
    const file = await writeProjectFile(root, "src/sample.rs", source);
    index = await buildProjectIndex(root, { cache: "disk" });
    const variant = duplicateUnitCacheVariant(index, 1, 400, 3, 20, root);
    const sig = duplicateUnitCacheSignature(index, file, root);
    if (!sig) throw new Error("expected a duplicate-unit cache signature");

    const diskDb = duplicateUnitDiskCache(index);
    if (!diskDb?.statements) throw new Error("expected an open duplicate-unit cache database");
    diskDb.statements.write.run(
      cacheRelativePath(root, file),
      variant,
      sig,
      DUPLICATE_UNIT_CACHE_VERSION - 1,
      brotliCompressSync(Buffer.from("[]", "utf8")),
      Date.now(),
    );

    expect(tryLoadDuplicateUnitsFromCache(index, file, variant, root)).toBeNull();
    const collection = await collectDuplicateUnits(index, {
      projectRoot: root,
      files: [file],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    });
    expect(collection.units.length).toBeGreaterThan(0);
    expect(collection.units.some((unit) => unit.name === "keep_wrapped")).toBe(true);
  } finally {
    if (index) closeDuplicateUnitCacheForIndex(index);
  }
});

test("C5: duplicate units cached under a previous tokenizer revision are not reused", async () => {
  const root = await makeTempProject();
  let index;
  try {
    const file = await writeProjectFile(root, "src/invoice.ts", "export const total = 1;\n");
    index = await buildProjectIndex(root, { cache: "disk" });

    const variant = duplicateUnitCacheVariant(index, 10, 1000, 5, 20);
    // A cached unit carries the tokens the identifier grammar produced, so the grammar's revision
    // has to key the variant. Without it, DUPLICATE_UNIT_CACHE_MAX_AGE_MS would let units
    // tokenized by a superseded grammar survive an upgrade for thirty days.
    expect(JSON.parse(variant)).toMatchObject({ tokenizerRevision: DUPLICATE_TOKENIZER_REVISION });
    const legacyVariant = JSON.stringify({
      ...(JSON.parse(variant) as Record<string, unknown>),
      tokenizerRevision: DUPLICATE_TOKENIZER_REVISION - 1,
    });

    const diskDb = duplicateUnitDiskCache(index);
    if (!diskDb?.statements) throw new Error("expected an open duplicate-unit cache database");
    const sig = duplicateUnitCacheSignature(index, file);
    if (!sig) throw new Error("expected a duplicate-unit cache signature");
    diskDb.statements.write.run(
      cacheRelativePath(root, file),
      legacyVariant,
      sig,
      DUPLICATE_UNIT_CACHE_VERSION,
      brotliCompressSync(Buffer.from("[]", "utf8")),
      Date.now(),
    );

    // The seeded entry is intact and loadable under the revision that wrote it, so the miss below
    // is the revision keying the variant rather than a malformed row.
    expect(tryLoadDuplicateUnitsFromCache(index, file, legacyVariant)).toEqual([]);
    expect(tryLoadDuplicateUnitsFromCache(index, file, variant)).toBeNull();
  } finally {
    if (index) {
      closeDuplicateUnitCacheForIndex(index);
    }
  }
});

/** An earlier build whose duplicate-unit cache rows a current build must not serve. */
type PreviousDuplicateUnitCacheBuild = {
  name: string;
  coreAlgorithmEpoch?: number;
  languageBehaviorEpoch?: number;
  nativeRuntimePackageVersion?: string;
  omittedVariantKeys?: string[];
};

/**
 * The variant that earlier build keyed its rows with. The production function derives it wherever it can, so the result
 * follows whatever that function really reads.
 */
async function duplicateUnitCacheVariantOfPreviousBuild(
  build: PreviousDuplicateUnitCacheBuild,
  index: ProjectIndex,
  root: string,
  currentVariant: string,
): Promise<string> {
  if (build.omittedVariantKeys) {
    const variant = JSON.parse(currentVariant) as Record<string, unknown>;
    for (const key of build.omittedVariantKeys) Reflect.deleteProperty(variant, key);
    return JSON.stringify(variant);
  }
  if (build.nativeRuntimePackageVersion) {
    const state = loadBinding();
    if (!state.loaded) throw new Error("expected the native addon to load");
    __setNativeTreeSitterBindingForTests({
      ...state,
      origin: { ...state.origin, packageVersion: build.nativeRuntimePackageVersion },
    });
    try {
      return duplicateUnitCacheVariant(index, 1, 400, 3, 20, root);
    } finally {
      __resetNativeTreeSitterBindingForTests();
    }
  }
  // The epochs are constants the production function reads from its own import, so it is loaded again with other values.
  vi.resetModules();
  vi.doMock("../src/indexer/build-cache/options.js", async () => ({
    ...(await vi.importActual<typeof BuildCacheOptions>("../src/indexer/build-cache/options.js")),
    CORE_ALGORITHM_EPOCH: build.coreAlgorithmEpoch ?? CORE_ALGORITHM_EPOCH,
    LANGUAGE_BEHAVIOR_EPOCH: build.languageBehaviorEpoch ?? LANGUAGE_BEHAVIOR_EPOCH,
  }));
  try {
    // A static import cannot work here: the module must evaluate after the mock, in a registry reset for it.
    const unitCache = await import("../src/duplicates/unit-cache.js");
    return unitCache.duplicateUnitCacheVariant(index, 1, 400, 3, 20, root);
  } finally {
    vi.doUnmock("../src/indexer/build-cache/options.js");
    vi.resetModules();
  }
}

/** The core epoch before this release's chunk-output entry: the entries on disk without it. */
const CORE_EPOCH_BEFORE_CHUNK_OUTPUT_PHASE_B = deriveCacheEpoch(
  "core",
  readdirSync(path.join(import.meta.dirname, "../src/indexer/build-cache/epochs/core")).filter(
    (name) => name !== "chunk-binding-statements.txt",
  ),
);

const previousBuildsOfDuplicateUnitCache: PreviousDuplicateUnitCacheBuild[] = [
  { name: "core algorithm epoch", coreAlgorithmEpoch: 175 },
  {
    name: "core algorithm epoch before the chunk binding statements entry",
    coreAlgorithmEpoch: CORE_EPOCH_BEFORE_CHUNK_OUTPUT_PHASE_B,
  },
  { name: "language behavior epoch", languageBehaviorEpoch: 30 },
  { name: "native runtime", nativeRuntimePackageVersion: "0.0.0-previous-runtime" },
  // A release whose variant held neither epoch nor the runtime.
  {
    name: "release without epoch or runtime keys",
    omittedVariantKeys: ["coreAlgorithmEpoch", "languageBehaviorEpoch", "nativeRuntime"],
  },
];

for (const previousBuild of previousBuildsOfDuplicateUnitCache) {
  test(`C5: duplicate units cached by a previous ${previousBuild.name} are recomputed, not reused`, async () => {
    const root = await makeTempProject();
    let index: ProjectIndex | undefined;
    try {
      const file = await writeProjectFile(
        root,
        "src/invoice.ts",
        [
          "export function processInvoiceItems(items: Array<{ price: number; qty: number }>): number {",
          "  let sum = 0;",
          "  for (const item of items) {",
          "    sum += item.price * item.qty;",
          "  }",
          "  return sum;",
          "}",
          "",
        ].join("\n"),
      );
      index = await buildProjectIndex(root, { cache: "disk" });
      const variant = duplicateUnitCacheVariant(index, 1, 400, 3, 20, root);
      const previousVariant = await duplicateUnitCacheVariantOfPreviousBuild(previousBuild, index, root, variant);
      // Equal variants would give both builds one cache row, so a runtime or epoch change could never miss.
      expect(previousVariant).not.toBe(variant);

      const diskDb = duplicateUnitDiskCache(index);
      if (!diskDb?.statements) throw new Error("expected an open duplicate-unit cache database");
      const sig = duplicateUnitCacheSignature(index, file, root);
      if (!sig) throw new Error("expected a duplicate-unit cache signature");
      // An intact row that holds no units: serving it would hide every unit of the file.
      diskDb.statements.write.run(
        cacheRelativePath(root, file),
        previousVariant,
        sig,
        DUPLICATE_UNIT_CACHE_VERSION,
        brotliCompressSync(Buffer.from("[]", "utf8")),
        Date.now(),
      );

      expect(tryLoadDuplicateUnitsFromCache(index, file, previousVariant, root)).toEqual([]);
      expect(tryLoadDuplicateUnitsFromCache(index, file, variant, root)).toBeNull();
      const collection = await collectDuplicateUnits(index, {
        projectRoot: root,
        files: [file],
        includeSmall: true,
        minTokens: 1,
        maxTokens: 400,
        shingleSize: 3,
        windowSize: 20,
      });
      expect(collection.units.some((unit) => unit.name === "processInvoiceItems")).toBe(true);
      // The recomputed units are stored under the current variant, so the next load serves them.
      expect(
        tryLoadDuplicateUnitsFromCache(index, file, variant, root)?.some((unit) => unit.name === "processInvoiceItems"),
      ).toBe(true);
    } finally {
      if (index) closeDuplicateUnitCacheForIndex(index);
    }
  });
}

test("C5: duplicate units cached by cache version 8 are not reused for an unchanged .ddl file", async () => {
  const root = await makeTempProject();
  let index: ProjectIndex | undefined;
  try {
    const file = await writeProjectFile(
      root,
      "db/users.ddl",
      "CREATE TABLE users (\n  id integer primary key,\n  email text not null\n);\n",
    );
    const options = {
      projectRoot: root,
      files: [file],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    };
    const expected = (await collectDuplicateUnits(await buildProjectIndex(root, { cache: "off" }), options)).units;
    expect(expected.map((unit) => unit.handle)).toEqual(["chunk:db%2Fusers.ddl:1"]);

    index = await buildProjectIndex(root, { cache: "disk" });
    // Without a mapping the variant has the shape version 8 wrote, so only its `version` differs.
    const legacyVariant = JSON.stringify({
      ...(JSON.parse(duplicateUnitCacheVariant(index, 1, 400, 3, 20, root)) as Record<string, unknown>),
      version: 8,
    });
    const symbolHandle = formatDuplicateSymbolHandle("db/users.ddl", "users", 1, 14);
    const legacyUnit: DuplicateInternalUnit = {
      ...expected[0]!,
      kind: "symbol",
      name: "users",
      symbolKind: SymbolKind.Table,
      handle: symbolHandle,
      symbolHandle,
    };
    writeDuplicateUnitsToCache(index, file, legacyVariant, [legacyUnit], root);
    // The seeded entry is intact, so the recomputation below is the version rejecting it, not a malformed row.
    expect(tryLoadDuplicateUnitsFromCache(index, file, legacyVariant, root)?.map((unit) => unit.handle)).toEqual([
      symbolHandle,
    ]);
    const diskDb = duplicateUnitDiskCache(index);
    if (!diskDb?.db) throw new Error("expected an open duplicate-unit cache database");
    diskDb.db.prepare("UPDATE duplicate_unit_cache SET version = ? WHERE variant = ?").run(8, legacyVariant);

    const collection = await collectDuplicateUnits(index, options);

    // The stale `symbol:` unit is gone and the file's real units come back.
    expect(collection.units.map((unit) => unit.handle)).toEqual(expected.map((unit) => unit.handle));
  } finally {
    if (index) closeDuplicateUnitCacheForIndex(index);
  }
});

test("C5: cached duplicate units follow the language mapping that classified the file", async () => {
  const root = await makeTempProject();
  const indexes: ProjectIndex[] = [];
  try {
    // `.h` is a built-in suffix, so the file keeps its signature in every run; only the mapping changes.
    const file = await writeProjectFile(
      root,
      "include/twice.h",
      "int twice(int value) {\n  return value + value;\n}\n",
    );
    const options = {
      projectRoot: root,
      files: [file],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    };
    const collect = async (languageExtensions?: Record<string, string>): Promise<DuplicateInternalUnit[]> => {
      const index = await buildProjectIndex(root, {
        cache: "disk",
        ...(languageExtensions ? { languageExtensions } : {}),
      });
      indexes.push(index);
      return (await collectDuplicateUnits(index, options)).units;
    };

    const asCpp = await collect({ ".h": "cpp" });
    expect(new Set(asCpp.map((unit) => unit.languageId))).toEqual(new Set(["cpp"]));

    // The mapping is gone, so the header reads as C again and the cached C++ units must not be served.
    const asC = await collect();
    expect(new Set(asC.map((unit) => unit.languageId))).toEqual(new Set(["c"]));

    // The same mapping spelled differently finds what its first run cached, so the variant is not always a miss.
    const again = await buildProjectIndex(root, { cache: "disk", languageExtensions: { ".H": " CPP " } });
    indexes.push(again);
    const variant = duplicateUnitCacheVariant(again, 1, 400, 3, 20, root);
    expect(tryLoadDuplicateUnitsFromCache(again, file, variant, root)).toEqual(asCpp);
  } finally {
    for (const index of indexes) closeDuplicateUnitCacheForIndex(index);
  }
});

test("C5: duplicate unit cache variant is keyed by the normalized language mapping", async () => {
  const root = await makeTempProject();
  await writeProjectFile(root, "src/anchor.ts", "export const anchor = true;\n");
  const index = await buildProjectIndex(root, { cache: "off" });
  const variantFor = (languageExtensions?: Record<string, string>): string =>
    duplicateUnitCacheVariant({ ...index, ...(languageExtensions ? { languageExtensions } : {}) }, 1, 400, 3, 20, root);

  expect(variantFor({ ".psql": "sql" })).not.toBe(variantFor());
  expect(variantFor({ ".psql": "sql" })).not.toBe(variantFor({ ".psql": "cpp" }));
  // Spellings that normalize to one classification, or to none, share one set of cached units.
  expect(variantFor({ ".PSQL": " SQL " })).toBe(variantFor({ ".psql": "sql" }));
  expect(variantFor({ ".unknown": "no-such-language" })).toBe(variantFor());
  expect(variantFor({})).toBe(variantFor());
});

test("C5: duplicate unit cache signature prefers the content-hash cacheSig over the weak sig", async () => {
  const root = await makeTempProject();
  let index;
  try {
    const source = "export function unitCacheSigProbe(value: number): number {\n  return value + 1;\n}\n";
    const file = await writeProjectFile(root, "src/probe.ts", source);
    index = await buildProjectIndex(root, { cache: "disk" });
    const entry = index.manifestEntries?.get(file);
    if (!entry) throw new Error("expected a manifest entry for probe.ts");

    // Non-Git project: `cacheSig` is content-hash-derived while `sig` is the cheap
    // `mtime:size` form, so they are never equal here. Preferring `cacheSig` is what
    // prevents a same-size edit whose mtime got restored from reusing stale duplicate units.
    expect(entry.cacheSig).toBeDefined();
    expect(entry.cacheSig).not.toBe(entry.sig);
    expect(duplicateUnitCacheSignature(index, file)).toBe(entry.cacheSig);
  } finally {
    if (index) {
      closeDuplicateUnitCacheForIndex(index);
    }
  }
});

test("C5: caches duplicate-only files by content signature", async () => {
  const root = await makeTempProject();
  let index: Awaited<ReturnType<typeof buildProjectIndex>> | undefined;
  try {
    await writeProjectFile(root, "src/anchor.ts", "export const anchor = true;\n");
    const source = `{
  "records": [
    { "id": "one", "title": "duplicate cache content" },
    { "id": "two", "title": "duplicate cache content" }
  ]
}
`;
    const file = await writeProjectFile(root, "data/records.json", source);
    index = await buildProjectIndex(root, { cache: "disk" });

    expect(duplicateUnitCacheSignature(index, file, root)).toBeUndefined();
    const collection = await collectDuplicateUnits(index, {
      projectRoot: root,
      files: [file],
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    });
    expect(collection.units.length).toBeGreaterThan(0);

    closeDuplicateUnitCacheForIndex(index);
    index = await buildProjectIndex(root, { cache: "disk" });
    expect(duplicateUnitCacheSignature(index, file, root)).toBeUndefined();

    const variant = duplicateUnitCacheVariant(index, 1, 400, 3, 20, root);
    const sourceSignature = duplicateUnitCacheSignature(index, file, root, source);
    expect(sourceSignature).toMatch(/^source:/);
    expect(tryLoadDuplicateUnitsFromCache(index, file, variant, root, source)).toEqual(collection.units);

    const changedSource = source.replace("duplicate cache content", "changed cache content");
    expect(tryLoadDuplicateUnitsFromCache(index, file, variant, root, changedSource)).toBeNull();
  } finally {
    if (index) closeDuplicateUnitCacheForIndex(index);
  }
});

describe("duplicate unit SQL handles", () => {
  const usersChunk: Chunk = {
    id: "chunk-users",
    languageId: "sql",
    type: "create",
    name: "users",
    startLine: 1,
    endLine: 3,
    text: "CREATE TABLE users (\n  id integer,\n  email text\n);",
    tokenCount: 12,
  };

  async function symbolIn(root: string, relativeFile: string, kind: SymbolKind, name: string): Promise<SymbolDef> {
    const file = await writeProjectFile(root, relativeFile, "");
    return { file, localName: name, kind, range: { start: { line: 1, column: 14 }, end: { line: 3, column: 2 } } };
  }

  // `.ddl`, `.pgsql`, and `.mysql` are built-in SQL extensions. `.sql` is the control.
  test.each([".sql", ".ddl", ".pgsql", ".mysql"])(
    "gives a table in a %s file the portable sql: handle",
    async (ext) => {
      const root = await makeTempProject();
      const table = await symbolIn(root, `db/users${ext}`, SymbolKind.Table, "users");

      const unit = makeSymbolUnit(table, usersChunk, root, 3, 4, undefined);

      expect(unit?.sqlHandle).toBe(`sql:users:db%2Fusers${ext}:1`);
      expect(unit?.symbolHandle).toBeUndefined();
      expect(unit?.handle).toBe(unit?.sqlHandle);
    },
  );

  test("follows languages.extensions and keeps code symbols on symbol: handles", async () => {
    const root = await makeTempProject();
    const mapped = await symbolIn(root, "db/users.psql", SymbolKind.Table, "users");
    const code = await symbolIn(root, "src/users.ts", SymbolKind.Function, "users");

    expect(makeSymbolUnit(mapped, usersChunk, root, 3, 4, undefined, { ".psql": "sql" })?.sqlHandle).toBe(
      "sql:users:db%2Fusers.psql:1",
    );
    expect(makeSymbolUnit(mapped, usersChunk, root, 3, 4, undefined)?.sqlHandle).toBeUndefined();
    const codeUnit = makeSymbolUnit(code, usersChunk, root, 3, 4, undefined, { ".psql": "sql" });
    expect(codeUnit?.sqlHandle).toBeUndefined();
    expect(codeUnit?.symbolHandle).toBe("symbol:src%2Fusers.ts:users:1:14");
  });
});

describe("duplicate units and languages.extensions", () => {
  const sqlTable = (name: string): string =>
    `CREATE TABLE ${name} (\n  id integer primary key,\n  email text not null,\n  created_at timestamp default now()\n);\n`;

  // `.psql` is a languages.extensions mapping to sql. `.sql` is built in and is the control.
  async function sqlProject(): Promise<{ root: string; files: string[] }> {
    const root = await makeTempProject();
    await writeProjectFile(root, "src/anchor.ts", "export const anchor = true;\n");
    const files = [
      await writeProjectFile(root, "db/accounts.psql", sqlTable("accounts")),
      await writeProjectFile(root, "db/members.sql", sqlTable("members")),
    ];
    return { root, files };
  }

  test("collects units for a suffix that maps to sql and none while the suffix is unmapped", async () => {
    const { root, files } = await sqlProject();
    const options = {
      projectRoot: root,
      files,
      includeSmall: true,
      minTokens: 1,
      maxTokens: 400,
      shingleSize: 3,
      windowSize: 20,
    };

    const mapped = await buildProjectIndex(root, { cache: "off", languageExtensions: { ".psql": "sql" } });
    const mappedUnits = (await collectDuplicateUnits(mapped, options)).units;
    expect([...new Set(mappedUnits.map((unit) => unit.file))]).toEqual(["db/accounts.psql", "db/members.sql"]);
    expect([...new Set(mappedUnits.map((unit) => unit.languageId))]).toEqual(["sql"]);
    // The AST shape comes from the same SQL grammar that parses the built-in suffix.
    expect(mappedUnits.filter((unit) => unit.astShapeHash === undefined).map((unit) => unit.handle)).toEqual([]);

    const unmapped = await buildProjectIndex(root, { cache: "off" });
    const unmappedUnits = (await collectDuplicateUnits(unmapped, options)).units;
    expect([...new Set(unmappedUnits.map((unit) => unit.file))]).toEqual(["db/members.sql"]);
  });

  test("reports a clone between a mapped suffix and a built-in SQL file only while the suffix is mapped", async () => {
    const { root, files } = await sqlProject();
    const detect = async (languageExtensions?: Record<string, string>) => {
      const index = await buildProjectIndex(root, {
        cache: "off",
        ...(languageExtensions ? { languageExtensions } : {}),
      });
      return await findDuplicates(index, {
        projectRoot: root,
        files,
        minTokens: 10,
        includeSmall: true,
        minConfidence: "high",
      });
    };

    const mapped = await detect({ ".psql": "sql" });
    expect(mapped.groups.map((group) => group.locations.map((location) => location.file).sort())).toEqual([
      ["db/accounts.psql", "db/members.sql"],
    ]);
    expect((await detect()).groups).toEqual([]);
  });
});
