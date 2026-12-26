/**
 * The Rust engine answers for Go, JavaScript and TypeScript where `CODEGRAPH_ENGINE=rust` selects it. The same tests run with the switch on
 * and off (`npm run test:engine`), and here stands everything that keeps a test from asking both engines for the same.
 */
import { onTestFinished } from "vitest";
import type { EngineDifference } from "./engine-differences.js";

/** Whether the Rust engine reads the languages that it owns in this run. */
export const RUST_ENGINE = process.env.CODEGRAPH_ENGINE === "rust";

/** The parts of the TypeScript engine that the Rust engine has nothing like. */
type TypeScriptEnginePart =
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
  /** Keys, counters and fault injection for TypeScript's detailed graph units. */
  | "detailed graph units"
  /** Retained syntax trees, spelling tables and handoff between TypeScript index generations. */
  | "query syntax cache";

/**
 * Lets the TypeScript engine index in the current test. The test looks into a part that only that engine has, or it states answers of
 * that engine step by step where the table of differences says what the Rust engine answers.
 */
export function useTypeScriptEngine(_why: TypeScriptEnginePart | EngineDifference): void {
  const selected = process.env.CODEGRAPH_ENGINE;
  if (selected === undefined) return;
  delete process.env.CODEGRAPH_ENGINE;
  onTestFinished(() => {
    process.env.CODEGRAPH_ENGINE = selected;
  });
}

/** Lets the TypeScript engine index for a part of a test, such as the state that all tests of a suite compare with. */
export async function withTypeScriptEngine<T>(
  _why: TypeScriptEnginePart | EngineDifference,
  run: () => Promise<T>,
): Promise<T> {
  const selected = process.env.CODEGRAPH_ENGINE;
  delete process.env.CODEGRAPH_ENGINE;
  try {
    return await run();
  } finally {
    if (selected !== undefined) process.env.CODEGRAPH_ENGINE = selected;
  }
}

/** Differences that need an edit between two builds, so the test around them is their program. */
type DifferenceAfterEdit =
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
  | "a proven member without a confidence discount";

/** What a test expects of the engine that answers in this run. */
export function byEngine<T>(_difference: EngineDifference | DifferenceAfterEdit, typescript: T, rust: T): T {
  return RUST_ENGINE ? rust : typescript;
}

/** The name of a whole module or package is not yet answered by Rust; see ENGINE_CONTRACT.md. */
export function moduleNameIsOpen<T>(typescript: T): T | "not_found" {
  return RUST_ENGINE ? "not_found" : typescript;
}
