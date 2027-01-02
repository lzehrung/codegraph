/**
 * Lets the TypeScript engine index the tests listed in `typescript-engine.json`.
 *
 * - `answers`: pins the TypeScript answer while both readers exist.
 * - `parts`: exercises a TypeScript-only mechanism such as module rows, workers or retained syntax trees.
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
