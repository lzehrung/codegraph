/**
 * Lets the TypeScript engine index in the tests of `typescript-engine.json`, by file and reason. They state step by step what
 * that engine answers about C#, or look into a part that only that engine has. They go when it no longer reads C#.
 *
 * - `answers`: the compiler agrees with the Rust engine. The programs of these tests are among those of
 *   `tests/accuracy/csharp/programs.test.ts`, which holds the Rust engine to the compiler.
 * - `parts`: import bindings, module rows, native workers, kept syntax trees, and what an edit makes that engine read again.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, onTestFinished } from "vitest";
import { askTypeScriptEngine } from "../helpers/engine.js";

type Listed = Readonly<Record<string, Readonly<Record<"answers" | "parts", readonly string[]>>>>;

const SETUP = path.dirname(fileURLToPath(import.meta.url));
const TESTS = path.dirname(SETUP);
const LISTED: Listed = JSON.parse(readFileSync(path.join(SETUP, "typescript-engine.json"), "utf8"));

beforeEach(() => {
  const { testPath, currentTestName } = expect.getState();
  const own = LISTED[path.relative(TESTS, testPath!).replaceAll("\\", "/")];
  const isListed = own && [...own.answers, ...own.parts].includes(currentTestName!);
  if (isListed) onTestFinished(askTypeScriptEngine());
});
