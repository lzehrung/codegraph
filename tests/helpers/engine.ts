/**
 * The Rust engine answers for its languages. For those that the TypeScript engine reads as well,
 * `CODEGRAPH_ENGINE=typescript` asks for that one. The same tests run with both (`npm test` and `npm run test:engine:off`),
 * and here stands everything that keeps a test from asking both for the same.
 */
import path from "node:path";
import { expect, onTestFinished } from "vitest";

import { engineChoice } from "../../src/engine/choice.js";
import { __setNativeTreeSitterBindingForTests, loadBinding } from "../../src/native/runtime.js";
import type { EngineDifference } from "./engine-differences.js";

/** Whether this run takes the Rust engine for the languages that both engines read. */
export const PREFERS_RUST = process.env.CODEGRAPH_ENGINE !== "typescript";

/** By language id: whether the TypeScript engine has rules as well. It reads every language that is not listed alone. */
export const RUST_LANGUAGES: Readonly<Record<string, { hasOlderRules: boolean }>> = {
  c: { hasOlderRules: true },
  cpp: { hasOlderRules: true },
  csharp: { hasOlderRules: true },
  go: { hasOlderRules: false },
  java: { hasOlderRules: true },
  js: { hasOlderRules: false },
  kotlin: { hasOlderRules: true },
  php: { hasOlderRules: true },
  python: { hasOlderRules: false },
  ruby: { hasOlderRules: true },
  rust: { hasOlderRules: true },
  svelte: { hasOlderRules: false },
  sql: { hasOlderRules: true },
  terraform: { hasOlderRules: true },
  "terraform-values": { hasOlderRules: true },
  ts: { hasOlderRules: false },
  tsx: { hasOlderRules: false },
  vue: { hasOlderRules: false },
  zig: { hasOlderRules: true },
};

/** Whether the Rust engine reads a language in this run. */
export function isInRust(language: string): boolean {
  if (language === "swift") return SWIFT_TRIAL;
  const known = RUST_LANGUAGES[language];
  return !!known && (PREFERS_RUST || !known.hasOlderRules);
}

/** Where the engine of this run, or of the current test, keeps an index. The TypeScript engine has a folder inside. */
export function cacheFolder(root: string, ...namespace: string[]): string {
  const folder = path.join(root, ".codegraph", "cache", "index-v1", ...namespace);
  return process.env.CODEGRAPH_ENGINE === "typescript" ? path.join(folder, "typescript") : folder;
}

/** The folder around it, whichever engine answers. A cache of an older version is moved there. */
export function sharedCacheFolder(folder: string): string {
  return path.basename(folder) === "typescript" ? path.dirname(folder) : folder;
}

/** Loads the addon as one with another layout, or from before there was an engine in it. */
export function loadOtherAddon(layout?: number): void {
  const state = loadBinding();
  if (!state.loaded) throw new Error("The addon is not built");
  const binding = { ...state.binding };
  if (layout === undefined) delete binding.EngineGeneration;
  binding.engineLayout = () => layout ?? 0;
  __setNativeTreeSitterBindingForTests({ ...state, binding });
}

/** The parts of the TypeScript engine that the Rust engine has nothing like. */
type TypeScriptEnginePart =
  /** The collector of verified references, which a test watches or lets forget one, and what it keeps for an index. */
  | "reference collector"
  /** How many files a build parses or takes from a cache. `rust-engine-updates.test.ts` counts the work of the Rust engine. */
  | "parsed files"
  /** The rows of the module cache, in memory and on disk. `rust-engine-reopen.test.ts` covers what the Rust engine keeps. */
  | "module rows"
  /** The project snapshot and the Bloom filters beside the rows. */
  | "snapshot files"
  /** The pool of native workers, and what it reports. */
  | "native workers"
  /** Which importers of an edited file are read again. The Rust engine compares what each file asked for. */
  | "importers of an edit"
  /** How the resolver reads configs, manifests and candidates. */
  | "resolver reads"
  /** The JavaScript file-edge collector, which the Rust engine bypasses. */
  | "file edge collector"
  /** Simulated failures in the JavaScript pipeline for parsing a file and reading its captures. */
  | "parser fault injection"
  /** What becomes of a file whose syntax tree is too large to keep. `engine/tests/limits.rs` covers such files. */
  | "syntax tree limits"
  /** Keys, counters and fault injection for TypeScript's detailed graph units. */
  | "detailed graph units"
  /**
   * How the scanner of SQL tells names apart in every dialect. Next to the Rust engine it only reads what the grammar of
   * PostgreSQL cannot, and `sql-engine.test.ts` covers that.
   */
  | "SQL scanner"
  /** How `resolveExport` joins the declarations of a C function, and tells a tag from a type name. */
  | "C export lookup"
  /** The key by which the older rules of C and C++ tell functions of one name apart. */
  | "callable keys of C and C++"
  /** Retained syntax trees, spelling tables and handoff between TypeScript index generations. */
  | "query syntax cache";

/** Asks for the TypeScript engine, and returns what takes that back. */
export function askTypeScriptEngine(): () => void {
  const selected = process.env.CODEGRAPH_ENGINE;
  process.env.CODEGRAPH_ENGINE = "typescript";
  return () => {
    if (selected === undefined) delete process.env.CODEGRAPH_ENGINE;
    else process.env.CODEGRAPH_ENGINE = selected;
  };
}

/**
 * Lets the TypeScript engine index in the current test. The test looks into a part that only that engine has, or it states answers of
 * that engine step by step where the table of differences says what the Rust engine answers.
 * With `rows`, only the tests of a table whose title matches do so.
 */
export function useTypeScriptEngine(
  _why: TypeScriptEnginePart | EngineDifference | DifferenceAfterEdit,
  rows?: RegExp,
): void {
  if (rows && !rows.test(expect.getState().currentTestName ?? "")) return;
  onTestFinished(askTypeScriptEngine());
}

/** Lets the TypeScript engine index for a part of a test, such as the state that all tests of a suite compare with. */
export async function withTypeScriptEngine<T>(
  _why: TypeScriptEnginePart | EngineDifference,
  run: () => Promise<T>,
): Promise<T> {
  const restore = askTypeScriptEngine();
  try {
    return await run();
  } finally {
    restore();
  }
}

/** Differences that the answers in the table do not show, or that need an edit between two builds. */
type DifferenceAfterEdit =
  /** A PHP name that stays open is a doubt at its own place. The TypeScript engine names the file or the kind of the doubt. */
  | "the reason of an open PHP list"
  /** A clause depends on the file that declares the class, and not on one that has the right name and declares something else. */
  | "the file where a PHP class should be"
  /** The TypeScript engine marks such an edge, which nobody shows. */
  | "a PHP edge that only a name makes"
  /** `use`, `use function` and `use const` can give one name to three things, which then share a number in an outline. */
  | "the kind of thing that a PHP clause takes"
  /** A file that another one includes is a part of it, with its `static` functions. */
  | "a static C function in an included file"
  /** A comment before a declaration documents it. */
  | "the documentation of a C or C++ name"
  /** What a name most likely means is opened with low confidence, although nobody can prove it. */
  | "a likely definition"

  /** What the source proves has high confidence, also a member or a star import. */
  | "the confidence of a proof"
  /** The JavaScript grammar hides the last word of `export { name as default }`. */
  | "a default alias in JavaScript"
  /** A list that is not complete names the place of the doubt. */
  | "the place of a doubt"
  /** Declarations stand in the order of the text. */
  | "the order of declarations"
  /** Kotlin outlines list enums as types and leave type parameters in the declaration that introduces them. */
  | "a Kotlin outline"
  /** The list for a rename holds every edit, also the one in the export clause of another file. */
  | "the list of a rename"
  /** The scripts of a project share their names, also those of the other language. */
  | "a script beside a script"
  /** A question on one of several declarations of a variable answers with that one. */
  | "a variable with two declarations"
  /** An answer belongs to the text that the build read. No question reads a file. */
  | "the text of the build"
  /** The Rust engine compares contents, so it sees an edit that Git was told to ignore. */
  | "a hidden edit"
  /** The Rust engine looks for the files behind missing imports in every build. */
  | "a new ignored file"
  /** Go can reach a field through a typed receiver or a typed result from another package. */
  | "a field reached through another package"
  /** A Go type parameter can name a method declared by its constraint, but not one on the concrete namesake. */
  | "a Go constraint method"
  | "a Go method or field reached through a known value"
  | "a Go name selected under different build conditions"
  | "a Go selector through an external package"
  | "a Go package file known only by its words"
  | "Go interface satisfaction without a textual reference"
  | "a TypeScript member reached through a known value"
  | "an instance super field call"
  | "a proven member without a confidence discount"
  /** No build follows an import into a module that Git ignores, so a warm and a cold build agree. */
  | "a Python module that Git ignores"
  /** The place of a call through `a.b.name` starts at the module that has the name. */
  | "a chain of Python modules"
  /** Nobody knows what a function without written types gives back, also if it is a class to extend. */
  | "a base that a Python function returns"
  /** The graph has an edge for a name that a function takes from another module, and none for the attribute of a value. */
  | "a Python attribute that a function reads"
  /** The grammar reads a file with only carriage returns in another way. */
  | "a Python file with old line ends"
  /** A SQL definition is the name in its statement, and not the whole statement. */
  | "the range of a SQL definition"
  /** An edge between two SQL files has the name of an object, without what the statement does to it: `sql:reads_from:`. */
  | "the text of a SQL dependency"
  /** The engine keeps the documentation of a Python name, so a name without one can be reported. */
  | "the documentation of a Python name"
  /** The same for Ruby. A comment for the interpreter, such as `# frozen_string_literal: true`, documents nothing. */
  | "the documentation of a Ruby name"
  /** The imports of a Ruby file are the files that it requires, and not the classes that come with them. */
  | "what a Ruby file requires"
  /** `Point = Struct.new(:x)` makes a method `x`, which an outline lists. */
  | "the members of a Ruby struct"
  /** A listing names a declaration with what is around it, whatever a `using` makes of the name elsewhere. */
  | "the name of a C or C++ declaration"
  /** An include does not introduce a named alias for every declaration in a C or C++ header. */
  | "a synthetic C-family import symbol"
  /** The C parser does not mistake a parenthesized local pointer or field for an imported function. */
  | "a C declarator wrapped in a macro"
  | "a C++ namespace from a block using directive"
  /** A named module may not import itself in its own interface. */
  | "a C++ module that imports itself"
  | "a C++ nested type named as a qualifier"
  | "a C++ class declaration with an empty macro"
  /** A call is one relation, and no use besides. What has a name itself, as a local or a parameter of a macro, uses none of it. */
  | "what a C or C++ function uses";

/** What a test expects of the engine that answers in this run, for a language that both engines read. */
export function byEngine<T, R = T>(_difference: EngineDifference | DifferenceAfterEdit, typescript: T, rust: R): T | R {
  return PREFERS_RUST ? rust : typescript;
}

/** Public stylesheet decisions not represented by the definition/list/rename-safety table. */
type StylesheetDecision =
  | "the spelling of an explicit Sass extension"
  | "an isolated Sass load cannot contribute references"
  | "a forwarding prefix included in the rename span"
  | "the diagnostic file for a Sass defaulted variable"
  | "recovery of a Sass function named url"
  | "a private Sass configuration key"
  | "a Sass block variable rename blocked by a same-scope binding"
  | "a Sass callable rename blocked by a nearer binding";

/** The stylesheet tests use Rust only while its trial switch is enabled. */
export function byStylesheetEngine<T, R = T>(
  _difference: EngineDifference | StylesheetDecision,
  typescript: T,
  rust: R,
): T | R {
  return engineChoice().trials.has("scss") ? rust : typescript;
}

export const SWIFT_TRIAL = PREFERS_RUST && engineChoice().trials.has("swift");
