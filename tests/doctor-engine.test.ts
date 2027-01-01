/** What `codegraph doctor` says about the engine of each language family. */
import os from "node:os";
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
  "notes.rb": "one = 1\n",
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
  vi.restoreAllMocks();
  __resetNativeTreeSitterBindingForTests();
});

describe("the engine in codegraph doctor", () => {
  it.each<[string, string, Record<string, string>, string[]]>([
    ["by default", "", {}, ["Rust: go, js", "TypeScript (not in the Rust engine): ruby"]],
    [
      "beside a component",
      "",
      { "App.vue": "<script>\nconst three = 3;\n</script>\n" },
      ["Rust: go, js", "TypeScript (not in the Rust engine): ruby"],
    ],
    [
      "with options that lead imports elsewhere",
      "",
      { "codegraph.config.json": '{ "graph": { "resolutionHints": ["src"] } }' },
      ["Rust: go, js", "TypeScript (not in the Rust engine): ruby"],
    ],
    ["on the way back", "typescript", {}, ["Rust: go, js", "TypeScript (CODEGRAPH_ENGINE asks for it): ruby"]],
  ])("is named with a reason %s", async (_, engine, files, expected) => {
    const root = await project({ ...FILES, ...files });
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    expect((await section(root)).sort()).toEqual(expected.sort());
  });

  it("is an error beside an older addon, except for a language with older rules", async () => {
    const [mixed, ruby] = [await project(FILES), await project({ "notes.rb": FILES["notes.rb"] })];
    vi.stubEnv("CODEGRAPH_RUST_RUBY", "1");
    loadOtherAddon();
    for (const engine of ["", "rust", "typescript"]) {
      vi.stubEnv("CODEGRAPH_ENGINE", engine);
      expect(await section(mixed), engine).toEqual([expect.stringMatching(/^Error: .* does not match this version/)]);
    }
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    expect(await section(ruby)).toEqual(["TypeScript (the native addon has no matching Rust engine): ruby"]);
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    expect(await section(ruby)).toEqual([expect.stringMatching(/^Error: .* does not match this version/)]);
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
        ruby: { engine: "typescript", files: 1, reason: "unported-family" },
      },
    });
  });

  it("needs no Git in a folder with a manifest, and leaves other folders alone", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "");
    const folder = async (files: Readonly<Record<string, string>>): Promise<string> =>
      await createTempProjectRoot(
        "cg-doctor-folder-",
        Object.entries(files).map(([file, contents]) => ({ path: file, contents })),
      );
    const { "go.mod": manifest, ...sources } = FILES;
    for (const name of ["go.mod", "package.json", "App.csproj"]) {
      expect(await section(await folder({ ...sources, [name]: name === "go.mod" ? manifest : "{}" })), name).toEqual(
        expect.arrayContaining([expect.stringMatching(/^Rust: /)]),
      );
    }
    // Whatever lies in a folder like these, a health check does not walk through it.
    expect(await section(await folder(sources))).toEqual([]);
    const home = await folder(FILES);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    expect(await section(home)).toEqual([]);
  });
});
