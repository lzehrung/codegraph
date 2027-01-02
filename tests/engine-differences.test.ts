import { afterEach, describe, expect, it, vi } from "vitest";
import { getAllLanguages } from "../src/languages/registry.js";
import { RUST_LANGUAGES } from "./helpers/engine.js";
import { answersOf } from "./helpers/engine-answers.js";
import { ENGINE_DIFFERENCES } from "./helpers/engine-differences.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { NATIVE_ONLY_ENGINE_ANSWERS } from "./helpers/native-only-engine-answers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("tests know which languages the Rust engine reads, and which of them the TypeScript engine reads as well", () => {
  const owned = getAllLanguages().filter((language) => language.rustEngineManifests);
  const read = owned.map(({ id, hasOlderRules }) => [id, { hasOlderRules: !!hasOlderRules }]);
  expect(Object.fromEntries(read)).toEqual(RUST_LANGUAGES);
});

describe("native-only language answers", () => {
  it.each(Object.entries(NATIVE_ONLY_ENGINE_ANSWERS))("in %s", async (_name, program) => {
    const root = await createTempProjectRoot("cg-native-only-answer-");
    expect(await answersOf(root, program)).toEqual(program.rust);
  });
});

describe("the engines differ on purpose", () => {
  it.each(Object.entries(ENGINE_DIFFERENCES))("in %s", async (_difference, program) => {
    for (const engine of ["typescript", "rust"] as const) {
      if (!program[engine]) continue;
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      if (program.trial) vi.stubEnv(program.trial, "1");
      if (Object.keys(program.files).some((file) => file.endsWith(".swift"))) vi.stubEnv("CODEGRAPH_RUST_SWIFT", "1");
      const root = await createTempProjectRoot("cg-engine-difference-");
      expect(await answersOf(root, program), engine).toEqual(program[engine]);
    }
  });
});
