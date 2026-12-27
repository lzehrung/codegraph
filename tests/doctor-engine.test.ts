/** What `codegraph doctor` says about the engine of each language family. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDoctorCommandReport, formatDoctorSummary } from "../src/cli/doctor.js";
import { __resetNativeTreeSitterBindingForTests } from "../src/native/runtime.js";
import { isPlainRecord } from "../src/util/guards.js";
import { captureCli } from "./helpers/cli.js";
import { loadOtherAddon } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const FILES = {
  "go.mod": "module example.com/app\n",
  "main.go": "package main\n",
  "api.ts": "export const one = 1;\n",
  "page.js": "const two = 2;\n",
  "notes.py": "one = 1\n",
  "README.md": "# Notes\n",
};

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await createTempProjectRoot(
    "cg-doctor-engine-",
    Object.entries(files).map(([file, contents]) => ({ path: file, contents })),
  );
  runGit(root, ["init"]);
  return root;
}

/** The section of the text output, without its title. */
async function section(root: string): Promise<string[]> {
  const lines = formatDoctorSummary(await buildDoctorCommandReport(root)).split("\n");
  const from = lines.indexOf("Engine:") + 1;
  if (!from) return [];
  return lines.slice(from, lines.indexOf("Native:")).map((line) => line.trim());
}

afterEach(() => {
  vi.unstubAllEnvs();
  __resetNativeTreeSitterBindingForTests();
});

describe("the engine in codegraph doctor", () => {
  it.each<[string, string, Record<string, string>, string[]]>([
    ["by default", "", {}, ["Rust: go, js", "TypeScript (not in the Rust engine): python"]],
    [
      "beside a component",
      "",
      { "App.vue": "<script>\nconst three = 3;\n</script>\n" },
      [
        "TypeScript (the project has Vue, Svelte or Astro files): js",
        "Rust: go",
        "TypeScript (not in the Rust engine): python",
      ],
    ],
    [
      "with options that lead imports elsewhere",
      "",
      { "codegraph.config.json": '{ "graph": { "resolutionHints": ["src"] } }' },
      ["TypeScript (graph.resolutionHints is set): go, js", "TypeScript (not in the Rust engine): python"],
    ],
    ["on the way back", "typescript", {}, ["TypeScript (CODEGRAPH_ENGINE asks for it): go, js, python"]],
  ])("is named with a reason %s", async (_, engine, files, expected) => {
    const root = await project({ ...FILES, ...files });
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    expect((await section(root)).sort()).toEqual(expected.sort());
  });

  it("is the TypeScript one beside an older addon, and an error for whoever asks for the other", async () => {
    const root = await project(FILES);
    loadOtherAddon();
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    expect(await section(root)).toContain("TypeScript (the native addon has no matching Rust engine): go, js");
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    expect(await section(root)).toEqual([expect.stringMatching(/^Error: .* does not contain the Rust engine/)]);
  });

  it("stands in the JSON output, and only for a project", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    const json = async (root: string): Promise<unknown> => {
      const { stdout, exitCode } = await captureCli(["doctor", "--root", root, "--json"]);
      expect(exitCode).toBeUndefined();
      const report: unknown = JSON.parse(stdout);
      if (!isPlainRecord(report)) throw new Error("doctor printed no JSON object");
      return report.engine;
    };
    expect(await json(await project(FILES))).toEqual({
      families: {
        js: { engine: "rust", files: 2 },
        go: { engine: "rust", files: 1 },
        python: { engine: "typescript", files: 1, reason: "unported-family" },
      },
    });
    // Whatever lies in a folder like this one, a health check does not walk through it.
    expect(await json(await createTempProjectRoot("cg-doctor-folder-", []))).toBeUndefined();
  });
});
