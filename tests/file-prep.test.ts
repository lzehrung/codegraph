import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { prepareSourceInput, UnsupportedParserInputError } from "../src/languages/file-prep.js";

describe("prepareSourceInput", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unsupported files before attempting file IO", async () => {
    const unsupportedFile = path.join(process.cwd(), "tests", "samples", "missing.project.json");

    await expect(prepareSourceInput(unsupportedFile)).rejects.toBeInstanceOf(UnsupportedParserInputError);
  });
});
