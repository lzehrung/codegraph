import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProjectIndex } from "../src/indexer/build-index.js";
import * as filePrep from "../src/languages/file-prep.js";
import { RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";

describe("default build file failures", () => {
  let root: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) await fs.rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("returns a failed-file report without caller-supplied reporting or logging", async () => {
    useTypeScriptEngine("parser fault injection");
    root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-build-file-failure-"));
    const file = path.join(root, "broken.ts");
    await fs.writeFile(file, "export const broken = true;\n", "utf8");
    vi.spyOn(filePrep, "prepareSourceInput").mockRejectedValueOnce(new Error("injected extraction failure"));

    const index = await buildProjectIndex(root);

    expect(index.buildReport?.files?.failed).toBe(1);
    expect(index.buildReport?.files?.errors).toEqual([
      {
        file: file.replace(/\\/g, "/"),
        message: "injected extraction failure",
      },
    ]);
    expect(
      [...index.byFile.values()].find((module) => module.file === file.replace(/\\/g, "/"))?.parseErrorRanges,
    ).toBeUndefined();
  });

  it.runIf(RUST_ENGINE)("reports a Rust parse limit without caller-supplied reporting", async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "cg-rust-build-file-failure-"));
    const deep = path.join(root, "deep.ts");
    await fs.writeFile(deep, `export const missed = ${"[".repeat(540)}0${"]".repeat(540)};\n`);
    await fs.writeFile(path.join(root, "readable.ts"), "export const found = 1;\n");

    const index = await buildProjectIndex(root);
    expect(index.buildReport?.files?.failed).toBe(1);
    expect(index.buildReport?.files?.errors).toEqual([
      { file: deep.replace(/\\/g, "/"), message: "The source nests too deeply to be read" },
    ]);
    expect([...index.byFile.values()].flatMap((module) => module.locals.map((local) => local.localName))).toEqual([
      "found",
    ]);
  });
});
