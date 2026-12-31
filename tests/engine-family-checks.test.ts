import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/engine-family-checks.mjs");
const LANGUAGES = `
pub(crate) enum Language { Go, Tsx, Elm }
pub(crate) enum Family { Go, Ecma, Elm }
fn from_id(id: &str) { match id { "go" => Some(Self::Go), "tsx" => Some(Self::Tsx), "elm" => Some(Self::Elm) } }
`;

/** Runs the script on an engine that has these files besides the list of its languages. */
function withEngine(
  files: Record<string, string>,
  test: (run: (...args: string[]) => ReturnType<typeof spawnSync>, write: (file: string, text: string) => void) => void,
): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-engine-families-"));
  const write = (file: string, text: string): void => {
    const target = path.join(root, "packages/codegraph-native/src/engine", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8", windowsHide: true });
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    const all = { "facts/language.rs": LANGUAGES, "rules/mod.rs": "struct Rules {\n}\n", ...files };
    for (const [file, text] of Object.entries(all)) write(file, text);
    test(run, write);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("family checks in the shared code of the Rust engine", () => {
  it("holds for this repository", () => {
    const result = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8", windowsHide: true });
    expect(result.status, result.stderr).toBe(0);
  });

  it("keeps a question only while two families answer it, or one that is still to come", () => {
    const questions = ["lower: fn(),", "quoted: fn(&str) -> bool,", "names: &'static [&'static str],"];
    const table = (quoted: string, names: string): string =>
      `static RULES: Rules = Rules {\n    lower: own::lower,\n    quoted: ${quoted},\n    names: ${names},\n};\n`;
    const files = {
      "rules/mod.rs": `struct Rules {\n    /// What?\n${questions.map((each) => `    pub ${each}\n`).join("")}}\n`,
      "rules/go.rs": table("|_| false", "&[]"),
      "rules/ecma.rs": table("|text| text.is_empty()", '&[\n        "one",\n    ]'),
    };
    withEngine(files, (run, write) => {
      const wait = (waiting: Record<string, Record<string, string>>): void =>
        write(
          "../../../../scripts/engine-family-baseline.json",
          JSON.stringify({ schemaVersion: 1, waiting, sites: [] }),
        );
      const problems = (): string[] => String(run("--check").stderr).match(/^\w+: .*$/gm) ?? [];
      expect(problems()).toEqual(["quoted: answered by 1 of 2 families", "names: answered by 1 of 2 families"]);
      wait({ elm: { quoted: "Texts.", names: "Names." } });
      expect(problems()).toEqual([]);
      // The family is there, and answers one of the two.
      write("rules/elm.rs", table("|_| false", '&["two"]'));
      expect(problems()).toEqual([
        "quoted: answered by 1 of 3 families",
        "names: waits for elm, but two families answer it",
      ]);
      wait({ elm: { lower: "Trees.", other: "Gone." } });
      expect(problems()).toEqual([
        "lower: waits for elm, but two families answer it",
        "quoted: answered by 1 of 3 families",
        "other: nobody asks it",
      ]);
    });
  });

  it("finds every way to ask for the language, and nothing else", () => {
    const checks = [
      "let is_same = family == Family::Go;",
      "match family { Family :: Ecma => 1, _ => 2 };",
      "let is_text = language == Language::Tsx;",
      "let is_new = language == Language::Elm;",
      "if is_go(facts) { return; }",
      "self.ecma_member(receiver);",
      "let module: GoModule = read();",
      "let found = python_names(facts);",
      'let is_test = path.ends_with("_test.go");',
      'let is_source = path.ends_with(".kt");',
      'if language.id() == "elm" { return; }',
      "elm::lower(root);",
    ];
    const others = [
      "mod go;",
      "// Family::Go decides",
      '/* is_go "go" */',
      "let goes_on = family == other.family();",
      "let language = Language::from_id(id);",
      "let family = facts.language.family();",
      'let text = "The Rust engine reads Go";',
      "let life: &'g str = name;",
      "let mark = '\"'; let quote = 'g';",
      "#[cfg(test)]\nmod tests {\n    fn f() { if true { let x = Family::Go; } }\n}",
      "#[cfg(test)]\nlet run = go_worker();",
    ];
    const text = [...checks, ...others].join("\n");
    withEngine({ "resolve/mod.rs": text }, (run) => {
      const found = String(run().stdout).trimEnd().split("\n");
      expect(found.map((line) => line.replace(/^resolve\/mod\.rs:\d+: /, ""))).toEqual(checks);
    });
  });

  it("finds the node kinds of a grammar where shared code builds facts", () => {
    const check = 'let is_name = node.kind() == "type_identifier";\n';
    const other = 'let path = hash_of((container, "unnamed"));\n';
    withEngine({ "facts/tokens.rs": check + other, "facts/go/types.rs": check, "binding/columns.rs": check }, (run) => {
      expect(String(run().stdout)).toBe(`facts/tokens.rs:1: ${check}`);
    });
  });

  it("leaves the files of a family, the lists and the tests alone", () => {
    const check = "let is_same = family == Family::Go;\n";
    const owned = ["facts/go/types.rs", "resolve/ecma_modules.rs", "rules/elm.rs", "rules/mod.rs", "tests/go.rs"];
    withEngine(Object.fromEntries([...owned, "resolve/goal.rs"].map((file) => [file, check])), (run) => {
      expect(String(run().stdout)).toBe(`resolve/goal.rs:1: ${check}`);
    });
  });

  it("keeps declaration marks inside their owning family, even through aliases", () => {
    const own = [
      "use crate::engine::facts::flags::{jvm as marks};",
      "fn f(p: Properties) { marks::generated(p); }",
      "// flags::csharp is not a dependency",
    ].join("\n");
    withEngine({ "resolve/jvm_kotlin.rs": own }, (run, write) => {
      expect(run("--check").status).toBe(0);
      const denied = [
        ["answers/csharp.rs", "fn f(p: Properties) { crate::engine::facts::flags::jvm::generated(p); }"],
        ["rules/mod.rs", "use crate::engine::facts::flags::rust as marks;"],
        ["answers/csharp.rs", "use crate::engine::facts::flags::{jvm as my_marks};"],
        ["answers/csharp.rs", "use crate::engine::facts::flags::r#jvm as my_marks;"],
        ["resolve/jvm_kotlin.rs", "use crate::engine::facts::{flags as renamed};"],
        ["rules/mod.rs", "fn f(p: Properties) { marks::generated(p); }"],
      ];
      for (const [file, source] of denied) {
        write(file, source);
        const result = run("--check");
        expect(result.status, source).toBe(1);
        expect(result.stderr).toContain(`${file}:1: ${source}`);
        if (file === "rules/mod.rs") write(file, "struct Rules {\n}\n");
        else write(file, file === "resolve/jvm_kotlin.rs" ? own : "");
      }
    });
  });

  it("fails on a new check and on an entry that is gone, and only shrinks its baseline", () => {
    const check = "let is_same = family == Family::Go;";
    withEngine({ "answers/graph.rs": `${check}\n` }, (run, write) => {
      expect(run("--check").status).toBe(1);
      expect(run("--write-baseline").status).toBe(0);
      expect(run("--check").status).toBe(0);
      // Moved code is no new check, a second one is.
      write("answers/graph.rs", `\n\n    ${check}\n`);
      expect(run("--check").status).toBe(0);
      write("answers/graph.rs", `${check}\n${check}\n`);
      const refused = run("--write-baseline");
      expect(refused.status).toBe(1);
      expect(String(refused.stderr)).toContain("answers/graph.rs:1,2");
      write("answers/graph.rs", "");
      expect(run("--check").status).toBe(1);
      expect(run("--write-baseline").status).toBe(0);
      expect(run("--check").status).toBe(0);
      write("answers/graph.rs", check);
      expect(run("--check").status).toBe(1);
    });
  });
});
