import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parsePhpImportStatement, parseRustImportStatements } from "../src/languages/import-statement-parsers.js";
import { collectModuleSpecifiersFromSource } from "../src/graphs.js";
import { supportById } from "../src/languages.js";
import {
  CSHARP_IDENTIFIER_FORMAT_SOURCE,
  hasNonAsciiCodePoint,
  JAVA_IDENTIFIER_IGNORABLE_SOURCE,
} from "../src/util/identifiers.js";
import { buildProjectIndex, collectImportsForFile, goToDefinition } from "../src/index.js";
import { collectNativeCaptureImportBindings } from "../src/indexer/imports/native-captures.js";
import { finalizeLanguageSpecificImports } from "../src/indexer/imports/language-specific.js";
import type { ImportBinding } from "../src/indexer/types.js";
import type { NativeMatch } from "../src/native/tree-sitter-native.js";

type TokenRange = {
  start: { line: number; column: number; index: number };
  end: { line: number; column: number; index: number };
};

function positionForIndex(source: string, index: number): TokenRange["start"] {
  const prefix = source.slice(0, index);
  const lineStart = prefix.lastIndexOf("\n") + 1;
  return { line: prefix.split("\n").length, column: index - lineStart + 1, index };
}

/** Exact UTF-16 range of the first occurrence of `token` in `source` at or after `fromIndex`. */
function rangeForToken(source: string, token: string, fromIndex = 0): TokenRange {
  const index = source.indexOf(token, fromIndex);
  if (index < 0) throw new Error(`token not found: ${token}`);
  return { start: positionForIndex(source, index), end: positionForIndex(source, index + token.length) };
}

/** The bindings the real import pipeline produces for one Java or Kotlin source; nothing it names exists on disk. */
async function jvmImports(fileName: string, source: string): Promise<ImportBinding[]> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-unicode-imports-"));
  try {
    return await collectImportsForFile(path.join(root, fileName), root, { source });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/** The code-point scan the code-unit loop of `hasNonAsciiCodePoint` must answer exactly like. */
function codePointScanNeedsUnicode(value: string, includeC0Controls = false): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint > 0x7f || (includeC0Controls && codePoint <= 0x1f)) return true;
  }
  return false;
}

const JAVA_IGNORABLE = new RegExp(`[${JAVA_IDENTIFIER_IGNORABLE_SOURCE}]`, "gu");
const CSHARP_FORMAT = new RegExp(`[${CSHARP_IDENTIFIER_FORMAT_SOURCE}]`, "gu");

/** Each language's normalizer as written on the code-point scan, with the code points its identifiers accept. */
const REFERENCE_NORMALIZERS: ReadonlyArray<{
  languageId: string;
  accepts: RegExp;
  normalize: (name: string) => string;
}> = [
  {
    languageId: "python",
    accepts: /\p{XID_Continue}/u,
    normalize: (name) => (codePointScanNeedsUnicode(name) ? name.normalize("NFKC") : name),
  },
  {
    languageId: "rust",
    accepts: /\p{XID_Continue}/u,
    normalize: (name) => (codePointScanNeedsUnicode(name) ? name.normalize("NFC") : name),
  },
  {
    languageId: "java",
    accepts: new RegExp(
      String.raw`[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Sc}${JAVA_IDENTIFIER_IGNORABLE_SOURCE}]`,
      "u",
    ),
    normalize: (name) => (codePointScanNeedsUnicode(name, true) ? name.replace(JAVA_IGNORABLE, "") : name),
  },
  {
    languageId: "csharp",
    accepts: /[\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}\p{Cf}]/u,
    normalize: (name) => {
      const unprefixed = name.startsWith("@") ? name.slice(1) : name;
      return codePointScanNeedsUnicode(unprefixed) ? unprefixed.replace(CSHARP_FORMAT, "") : unprefixed;
    },
  },
];

/** Combining marks, compatibility and composition-sensitive characters, surrogate pairs, lone surrogates, controls. */
const UNICODE_IDENTIFIER_SAMPLES = [
  "cafe\u0301",
  "caf\u00e9",
  "e\u0301\u0323x",
  "\ufb01nd",
  "\uff21pi",
  "\u00aalias",
  "\u00b5s",
  "x\u2160",
  "\u{1d41f}etch",
  "\u{1d400}",
  "\u{20000}x",
  "\u{10400}Widget",
  "x\ud83d",
  "\udc00x",
  "\udc00\ud800",
  "Foo\u200c",
  "Foo\u202e",
  "@Wid\u200cget",
  "@\u{1d41f}",
  "Foo\u0000",
  "Foo\u001b",
  "Foo\u007f",
  "Foo\u0085",
  "Foo\t",
];

// C11-adjacent finding: several import/alias extractors used an ASCII-only [A-Za-z_][\w]*
// character class, which silently drops the binding (or the whole statement) for any
// non-ASCII identifier even though the source language's real grammar permits Unicode
// identifiers (Rust XID_Start/XID_Continue, PHP high-byte identifiers, JVM/C# Unicode
// letters, Go's Unicode "letter" production, JS/TS ID_Start/ID_Continue, PEP 3131 Python).
describe("Import/alias extraction accepts Unicode identifiers", () => {
  it("Rust: extern crate alias, use alias, and module name", () => {
    expect(parseRustImportStatements("mod \u2118\u0301;")).toEqual([
      {
        kind: "module",
        from: "\u2118\u0301",
        local: "\u2118\u0301",
        isExternCrate: false,
      },
    ]);
    expect(parseRustImportStatements("extern crate \u2118 as alias\u0301;")).toEqual([
      {
        kind: "module",
        from: "\u2118",
        local: "alias\u0301",
        isExternCrate: true,
      },
    ]);
    expect(parseRustImportStatements("use std::foo as alias\u0301;")).toEqual([
      {
        kind: "member",
        from: "std",
        imported: "foo",
        local: "alias\u0301",
        explicitAlias: true,
      },
    ]);
  });

  it("PHP: use-clause alias", () => {
    expect(parsePhpImportStatement("use App\\Foo as créer;")).toEqual([
      {
        kind: "named",
        from: "App\\Foo",
        imported: "Foo",
        local: "créer",
        explicitAlias: true,
        importType: "class",
      },
    ]);
    // PHP permits any byte >= 0x80 in an identifier, not just Unicode letters/digits
    // (\p{L}/\p{N}); an emoji alias is valid PHP even though it is outside \p{L}.
    expect(parsePhpImportStatement("use App\\Foo as \u{1f600};")).toEqual([
      expect.objectContaining({ local: "\u{1f600}" }),
    ]);
    expect(parsePhpImportStatement("use App\\{Foo as \u{1f600}, Bar};")).toEqual([
      expect.objectContaining({ imported: "Foo", local: "\u{1f600}" }),
      expect.objectContaining({ imported: "Bar", local: "Bar" }),
    ]);
  });

  it("Kotlin: import alias", async () => {
    expect(await jvmImports("Consumer.kt", "import com.example.Foo as créer\n")).toEqual([
      expect.objectContaining({
        kind: "named",
        from: "com.example.Foo",
        imported: "Foo",
        local: "créer",
        explicitAlias: true,
      }),
    ]);
  });

  it("Java: import of a Unicode-named class", async () => {
    // JLS JavaLetter includes `$` and connecting-punctuation characters at every position, not just Unicode
    // letters/digits, and isJavaIdentifierPart accepts combining marks (Mn/Mc): a decomposed "café" written as
    // "cafe" + combining acute accent (U+0301) is a single valid import.
    const names = ["Créer", "$Widget", "cafe\u0301", "\u2160Widget\u200c"];
    const source = names.map((name) => `import com.example.${name};`).join("\n") + "\n";
    expect(await jvmImports("Consumer.java", source)).toEqual(
      names.map((name) =>
        expect.objectContaining({ kind: "named", from: `com.example.${name}`, imported: name, local: name }),
      ),
    );
  });

  it("C#: binds a Unicode namespace alias from its using directive", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-unicode-alias-"));
    const namespaceFile = path.join(root, "namespace.cs");
    const mainFile = path.join(root, "main.cs");
    try {
      await fsp.writeFile(namespaceFile, "namespace Some.Namespace;\npublic class Widget {}\n", "utf8");
      await fsp.writeFile(
        mainFile,
        "using créer = Some.Namespace;\npublic class Main { public créer.Widget? Value { get; set; } }\n",
        "utf8",
      );

      const index = await buildProjectIndex(root, { cache: "off" });
      const mainKey = [...index.byFile.keys()].find((file) => file.endsWith("/main.cs"));
      expect(mainKey).toBeDefined();
      const mainModule = mainKey ? index.byFile.get(mainKey) : undefined;
      const alias = mainModule?.imports.find((binding) => binding.kind === "namespace" && binding.localNS === "créer");
      expect(alias).toMatchObject({ kind: "namespace", localNS: "créer", from: "Some.Namespace" });
      expect(alias?.resolved).toBe(namespaceFile.replace(/\\/g, "/"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("JS CommonJS destructuring require(): Unicode property name binding", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cjs-unicode-destructure-"));
    try {
      await fsp.writeFile(path.join(root, "dep.js"), "module.exports = { créer() { return 1; } };\n", "utf8");
      const source = "const { créer } = require('./dep');\ncréer();\n";
      await fsp.writeFile(path.join(root, "main.js"), source, "utf8");

      const index = await buildProjectIndex(root, { cache: "off" });
      const mainFile = [...index.byFile.keys()].find((file) => file.endsWith("/main.js"))!;
      const mainModule = index.byFile.get(mainFile)!;
      const créerRange = rangeForToken(source, "créer");
      // `const { créer } = require('./dep')` is parsed via an object-pattern text regex
      // (native captures only expose the whole pattern's text, not per-property names).
      // Before the fix the ASCII-only character class matched nothing in "créer" and the
      // whole binding was silently dropped -- imports was empty even though the require()
      // call and file-level graph edge were both still detected by a separate mechanism.
      expect(mainModule.imports).toEqual([
        expect.objectContaining({
          kind: "named",
          local: "créer",
          imported: "créer",
          from: "./dep",
          importedRange: créerRange,
          localRange: créerRange,
        }),
      ]);
      expect(source.slice(créerRange.start.index, créerRange.end.index)).toBe("créer");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Identifier equality rules", () => {
  it("normalizes only languages whose specifications define equivalent spellings", () => {
    const python = supportById("python")!.normalizeIdentifier;
    const rust = supportById("rust")!.normalizeIdentifier;
    const java = supportById("java")!.normalizeIdentifier;
    const csharp = supportById("csharp")!.normalizeIdentifier;

    expect(python("cafe\u0301")).toBe(python("caf\u00e9"));
    expect(rust("cafe\u0301")).toBe(rust("caf\u00e9"));
    expect(java("Foo\u200c")).toBe(java("Foo"));
    expect(java("Foo\u0000")).toBe(java("Foo"));
    expect(csharp("@Widget")).toBe(csharp("Widget"));
    expect(csharp("Wid\u200cget")).toBe(csharp("Widget"));
  });

  it("uses Python NFKC rather than Rust NFC for compatibility characters", () => {
    const python = supportById("python")!.normalizeIdentifier;
    const rust = supportById("rust")!.normalizeIdentifier;

    expect(python("\uff21")).toBe(python("A"));
    expect(python("\ufb01")).toBe(python("fi"));
    expect(python("\u2160")).toBe(python("I"));
    expect(rust("\uff21")).not.toBe(rust("A"));
    expect(rust("\ufb01")).not.toBe(rust("fi"));
    expect(rust("\u2160")).not.toBe(rust("I"));
  });

  it("removes Java and C# bidi and formatting controls deliberately", () => {
    const java = supportById("java")!.normalizeIdentifier;
    const csharp = supportById("csharp")!.normalizeIdentifier;
    const rust = supportById("rust")!.normalizeIdentifier;

    // Bidi and formatting controls are the Trojan Source character class; pin their
    // spec-defined treatment deliberately rather than allowing it to be incidental.
    expect(java("Foo\u202e")).toBe(java("Foo"));
    expect(java("Foo\u200f")).toBe(java("Foo"));
    expect(csharp("Foo\u200e")).toBe(csharp("Foo"));
    expect(csharp("Foo\u202a")).toBe(csharp("Foo"));
    expect(rust("Foo\u202e")).not.toBe(rust("Foo"));
    expect(rust("Foo\u200f")).not.toBe(rust("Foo"));
    expect(rust("Foo\u200e")).not.toBe(rust("Foo"));
    expect(rust("Foo\u202a")).not.toBe(rust("Foo"));
  });

  it("normalizes astral Python identifiers without losing surrogate pairs", () => {
    const python = supportById("python")!.normalizeIdentifier;
    const astralPythonIdentifier = "\u{1d400}";

    expect(python(`${astralPythonIdentifier}cafe\u0301`)).toBe(python(`${astralPythonIdentifier}caf\u00e9`));
    const astralIdentifierThatSurvivesNfkc = "\u{10400}Widget";
    expect(python(astralIdentifierThatSurvivesNfkc)).toBe(astralIdentifierThatSurvivesNfkc);
  });

  it("combines C# verbatim and formatting identifier normalization", () => {
    const csharp = supportById("csharp")!.normalizeIdentifier;

    expect(csharp("@Wid\u200cget")).toBe(csharp("Widget"));
    expect(csharp("@Widget\u200e")).toBe(csharp("Widget"));
  });

  it("preserves Java currency and letter-number identifier characters", () => {
    const java = supportById("java")!.normalizeIdentifier;
    const javaCurrencyIdentifier = "Fo\u00a5o";
    const javaLetterNumberIdentifier = "Fo\u2160o";

    expect(java(javaCurrencyIdentifier)).toBe(javaCurrencyIdentifier);
    expect(java(javaLetterNumberIdentifier)).toBe(javaLetterNumberIdentifier);
  });

  it("keeps code-point-distinct spellings separate for languages without an equality rule", () => {
    const decomposed = "cafe\u0301";
    const composed = "caf\u00e9";
    for (const languageId of ["kotlin", "go", "php", "js", "ts"]) {
      const normalizeIdentifier = supportById(languageId)!.normalizeIdentifier;
      expect(normalizeIdentifier(decomposed)).not.toBe(normalizeIdentifier(composed));
    }
  });

  it("finds Unicode work exactly where a code-point scan does, for every code point", () => {
    const mismatches: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      const character = String.fromCodePoint(codePoint);
      for (const value of [character, `a${character}`, `${character}_`]) {
        for (const includeC0Controls of [false, true]) {
          if (hasNonAsciiCodePoint(value, includeC0Controls) !== codePointScanNeedsUnicode(value, includeC0Controls)) {
            mismatches.push(`U+${codePoint.toString(16)} ${includeC0Controls ? "with" : "without"} C0 controls`);
          }
        }
      }
    }
    for (const value of UNICODE_IDENTIFIER_SAMPLES) {
      for (const includeC0Controls of [false, true]) {
        if (hasNonAsciiCodePoint(value, includeC0Controls) !== codePointScanNeedsUnicode(value, includeC0Controls)) {
          mismatches.push(JSON.stringify(value));
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(hasNonAsciiCodePoint("plain_name1")).toBe(false);
    expect(hasNonAsciiCodePoint("\u00aa")).toBe(true);
    expect(hasNonAsciiCodePoint("x\u{1d41f}")).toBe(true);
    expect(hasNonAsciiCodePoint("\u0008")).toBe(false);
    expect(hasNonAsciiCodePoint("\u0008", true)).toBe(true);
  });

  it("normalizes every identifier code point of each language like its code-point-scan normalizer", () => {
    const mismatches: string[] = [];
    const languages = REFERENCE_NORMALIZERS.map((reference) => ({
      ...reference,
      actual: supportById(reference.languageId)!.normalizeIdentifier,
    }));
    const check = (language: (typeof languages)[number], name: string): void => {
      if (language.actual(name) !== language.normalize(name)) {
        mismatches.push(`${language.languageId} ${JSON.stringify(name)}`);
      }
    };
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      const character = String.fromCodePoint(codePoint);
      const changedByNormalization = character.normalize("NFKC") !== character;
      for (const language of languages) {
        if (!changedByNormalization && !language.accepts.test(character)) continue;
        check(language, `x${character}`);
        check(language, `${character}_1`);
      }
    }
    for (const language of languages) for (const name of UNICODE_IDENTIFIER_SAMPLES) check(language, name);
    expect(mismatches).toEqual([]);
    const python = supportById("python")!.normalizeIdentifier;
    expect(python("\u00aalias")).toBe("alias");
    expect(python("\u{1d41f}etch")).toBe("fetch");
    expect(python("plain_name")).toBe("plain_name");
  });

  it("binds Python names spelled with Latin-1 and astral compatibility characters to their NFKC equivalents", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-nfkc-names-"));
    try {
      // U+00AA and U+1D41F fold to ASCII under NFKC; U+10400 survives it, so its spelling stays a distinct name.
      await fsp.writeFile(
        path.join(root, "lib.py"),
        "def \u00aalias():\n    return 1\n\n\ndef \u{1d41f}etch():\n    return 2\n\n\ndef \u{10400}Widget():\n    return 3\n\n\ndef Widget():\n    return 4\n",
      );
      await fsp.writeFile(
        path.join(root, "user.py"),
        "from lib import alias, fetch, Widget\n\nalias()\nfetch()\nWidget()\n",
      );
      await fsp.writeFile(
        path.join(root, "same.py"),
        "def \u00aalias():\n    return 1\n\n\ndef run():\n    return alias() + \u{1d41f}etch()\n\n\ndef fetch():\n    return 2\n",
      );
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
      const definitionAt = async (file: string, line: number, column: number): Promise<string | undefined> => {
        const answer = await goToDefinition(index, { file: path.join(root, file), line, column });
        if (answer.status !== "ok") return undefined;
        return `${path.basename(answer.definition.file)}:${answer.definition.range.start.line}`;
      };

      expect(await definitionAt("user.py", 3, 1)).toBe("lib.py:1");
      expect(await definitionAt("user.py", 4, 1)).toBe("lib.py:5");
      expect(await definitionAt("user.py", 5, 1)).toBe("lib.py:13");
      expect(await definitionAt("same.py", 6, 12)).toBe("same.py:1");
      expect(await definitionAt("same.py", 6, 22)).toBe("same.py:9");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Unicode import parser seams", () => {
  it("keeps native object-pattern bindings after nested defaults and regex literals", async () => {
    const bindings: ImportBinding[] = [];
    const source =
      "const { \u2118: localAlias\u200d, x = fallback(a, b, c), pattern = /[},(]/, y } = require('properties');";
    const patternText = "{ \u2118: localAlias\u200d, x = fallback(a, b, c), pattern = /[},(]/, y }";
    const patternStartIndex = source.indexOf(patternText);
    const utf8Length = (value: string): number => new TextEncoder().encode(value).length;
    const patternStartByte = utf8Length(source.slice(0, patternStartIndex));
    const patternEndByte = patternStartByte + utf8Length(patternText);
    const patternStart = { row: 0, column: patternStartIndex, index: patternStartByte };
    const patternEnd = { row: 0, column: patternStartIndex + patternText.length, index: patternEndByte };
    const point = { row: 0, column: 0, index: 0 };
    const match: NativeMatch = {
      patternIndex: 0,
      captures: [
        { name: "from", text: "'properties'", nodeType: "string", start: point, end: point },
        {
          name: "pattern",
          text: patternText,
          nodeType: "object_pattern",
          start: patternStart,
          end: patternEnd,
        },
      ],
    };
    const resolveFrom = async (from: string) => ({ external: from });
    const pushBinding = (binding: ImportBinding) => bindings.push(binding);
    const getBindings = () => bindings;
    const replaceBindings = (next: ImportBinding[]) => bindings.splice(0, bindings.length, ...next);

    await collectNativeCaptureImportBindings(
      {
        source,
        languageId: "ts",
        isTypeOnly: () => false,
        resolveFrom,
        pushBinding,
        languageContext: {
          file: "consumer.ts",
          projectRoot: process.cwd(),
          source,
          languageId: "ts",
          resolveFrom,
          pushBinding,
          getBindings,
          replaceBindings,
        },
        applyStatementOverride: async () => false,
      },
      [match],
    );

    const importedRange = rangeForToken(source, "\u2118");
    const localRange = rangeForToken(source, "localAlias\u200d");
    expect(bindings).toEqual([
      {
        kind: "named",
        local: "localAlias\u200d",
        imported: "\u2118",
        explicitAlias: true,
        from: "properties",
        importedRange,
        localRange,
        resolved: { external: "properties" },
        typeOnly: false,
      },
      expect.objectContaining({ kind: "named", imported: "x", local: "x" }),
      expect.objectContaining({ kind: "named", imported: "pattern", local: "pattern" }),
      expect.objectContaining({ kind: "named", imported: "y", local: "y" }),
    ]);
    expect(source.slice(importedRange.start.index, importedRange.end.index)).toBe("\u2118");
    expect(source.slice(localRange.start.index, localRange.end.index)).toBe("localAlias\u200d");
  });

  it("normalizes a Unicode Go import alias from text", async () => {
    const bindings: ImportBinding[] = [
      { kind: "namespace", localNS: "fallback", from: "example.test/dep", resolved: { external: "example.test/dep" } },
    ];
    const resolveFrom = async (from: string) => ({ external: from });
    const pushBinding = (binding: ImportBinding) => bindings.push(binding);
    const getBindings = () => bindings;
    const replaceBindings = (next: ImportBinding[]) => bindings.splice(0, bindings.length, ...next);

    await finalizeLanguageSpecificImports({
      file: "consumer.go",
      projectRoot: process.cwd(),
      source: 'import \u4e2d "example.test/dep"',
      languageId: "go",
      resolveFrom,
      pushBinding,
      getBindings,
      replaceBindings,
    });

    expect(bindings).toEqual([
      { kind: "namespace", localNS: "\u4e2d", from: "example.test/dep", resolved: { external: "example.test/dep" } },
    ]);
  });

  it("parses Unicode Python module names from native-query path captures", () => {
    const support = supportById("python")!;
    // Native Python specifiers come from @from on the path-bearing node.
    const specs = collectModuleSpecifiersFromSource(support, "import café\u0301\nfrom pkg import x\n", {
      compactNativeImports: {
        imports: [
          {
            patternIndex: 0,
            captures: [
              { name: "stmt", text: "import café\u0301", startIndex: 0 },
              { name: "from", text: "café\u0301", startIndex: 7 },
            ],
          },
          {
            patternIndex: 0,
            captures: [
              { name: "stmt", text: "from pkg import x", startIndex: Buffer.byteLength("import café\u0301\n") },
              { name: "from", text: "pkg", startIndex: Buffer.byteLength("import café\u0301\nfrom ") },
            ],
          },
        ],
      },
    });

    expect(specs).toEqual([{ spec: "café\u0301" }, { spec: "pkg" }]);
  });
});
