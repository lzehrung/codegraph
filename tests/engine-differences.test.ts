import { afterEach, describe, expect, it, vi } from "vitest";
import { answersOf } from "./helpers/engine-answers.js";
import { ENGINE_DIFFERENCES } from "./helpers/engine-differences.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the engines differ on purpose", () => {
  it.each(Object.entries(ENGINE_DIFFERENCES))("in %s", async (_difference, program) => {
    for (const engine of ["typescript", "rust"] as const) {
      if (!program[engine]) continue;
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      const root = await createTempProjectRoot("cg-engine-difference-");
      expect(await answersOf(root, program), engine).toEqual(program[engine]);
    }
  });
});
