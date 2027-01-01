import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { isPlainRecord } from "../src/util/guards.js";
import { captureCli, stripCliProgressLines } from "./helpers/cli.js";
import { mkTmpDir } from "./helpers/filesystem.js";

let root = "";
let handle = "";
let sourceFile = "";
let consumerFile = "";

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-rename-"));
  sourceFile = path.join(root, "Service.ts");
  consumerFile = path.join(root, "consumer.ts");
  await fs.writeFile(sourceFile, "export class Service {}\n");
  await fs.writeFile(
    consumerFile,
    [
      'import { Service } from "./Service.js";',
      "export const value = new Service();",
      "// Service documentation",
      'export const label = "Service";',
    ].join("\n"),
  );
  const session = createAgentSession({ root, buildOptions: { cache: "off" }, freshness: { policy: "manual" } });
  const symbols = await workspaceSymbolsWithSession(session, { root, query: "Service", exportedOnly: true });
  handle = symbols.symbols.find((symbol) => symbol.name === "Service")?.handle ?? "";
  if (!handle) throw new Error("Rename CLI fixture handle was not indexed");
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("rename preview CLI", () => {
  it("emits portable read-only JSON with opt-in boolean candidates and filename suggestions", async () => {
    const beforeSource = await fs.readFile(sourceFile, "utf8");
    const beforeConsumer = await fs.readFile(consumerFile, "utf8");
    const result = await captureCli([
      "rename-preview",
      handle,
      "RenamedService",
      "--root",
      root,
      "--cache",
      "off",
      "--include-comments",
      "--include-strings",
      "--include-filenames",
      "--max-edits",
      "10",
      "--json",
    ]);
    const parsed: unknown = JSON.parse(result.stdout);

    expect(result.exitCode).toBeUndefined();
    expect(stripCliProgressLines(result.stderr)).toBe("");
    expect(parsed).toMatchObject({
      safe: true,
      newName: "RenamedService",
      target: { name: "Service", location: { file: "Service.ts" } },
      filenameSuggestions: [{ from: "Service.ts", to: "RenamedService.ts", caseOnlyRisk: false }],
    });
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.edits)) throw new Error("Rename CLI response was invalid");
    expect(parsed.edits.map((edit) => (isPlainRecord(edit) ? edit.kind : undefined))).toEqual([
      "import",
      "reference",
      "comment",
      "string",
      "definition",
    ]);
    expect(
      parsed.edits.every((edit) => isPlainRecord(edit) && typeof edit.file === "string" && !path.isAbsolute(edit.file)),
    ).toBe(true);
    expect(await fs.readFile(sourceFile, "utf8")).toBe(beforeSource);
    expect(await fs.readFile(consumerFile, "utf8")).toBe(beforeConsumer);
  });

  it("previews every forward-alias site after semicolonless generic signatures", async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-forward-rename-"));
    const fixtureFile = path.join(fixtureRoot, "forward.ts");
    const source = [
      "export interface Handler {",
      "  <T0>(): Forward<T0>",
      "  <T1>(): Forward<T1>",
      "  <T2>(): Forward<T2>",
      "}",
      "type Forward<T> = T",
      "const value: Forward<string> = 'ok'",
      "",
    ].join("\n");
    await fs.writeFile(fixtureFile, source);
    try {
      const result = await captureCli([
        "rename-preview",
        "forward.ts::Forward",
        "Fwd",
        "--root",
        fixtureRoot,
        "--cache",
        "off",
        "--json",
      ]);
      expect(result.exitCode).toBeUndefined();
      expect(stripCliProgressLines(result.stderr)).toBe("");
      const parsed: unknown = JSON.parse(result.stdout);
      expect(parsed).toMatchObject({ safe: true, target: { name: "Forward" }, newName: "Fwd" });
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.edits)) throw new Error("Forward alias edits unavailable");
      const lines = parsed.edits.map((edit) => {
        if (!isPlainRecord(edit) || !isPlainRecord(edit.range) || !isPlainRecord(edit.range.start)) {
          throw new Error("Forward alias edit lacks a source range");
        }
        const line = edit.range.start.line;
        if (typeof line !== "number") throw new Error("Forward alias edit lacks a source line");
        expect(edit.file).toBe("forward.ts");
        expect(edit.oldText).toBe("Forward");
        expect(edit.newText).toBe("Fwd");
        return line;
      });
      expect(lines.sort((left, right) => left - right)).toEqual([2, 3, 4, 6, 7]);
      expect(await fs.readFile(fixtureFile, "utf8")).toBe(source);
    } finally {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("preserves unsafe omission and invalid-identifier responses", async () => {
    const limited = await captureCli([
      "rename-preview",
      handle,
      "RenamedService",
      "--root",
      root,
      "--cache",
      "off",
      "--max-edits",
      "1",
      "--json",
    ]);
    const limitedResponse: unknown = JSON.parse(limited.stdout);
    expect(limited.exitCode).toBeUndefined();
    expect(stripCliProgressLines(limited.stderr)).toBe("");
    expect(limitedResponse).toMatchObject({
      safe: false,
      unsafeSites: [expect.objectContaining({ reason: "limit_exceeded" })],
    });
    expect(isPlainRecord(limitedResponse) && isPlainRecord(limitedResponse.omittedCounts)).toBe(true);
    if (!isPlainRecord(limitedResponse) || !isPlainRecord(limitedResponse.omittedCounts)) {
      throw new Error("Rename CLI omission metadata was invalid");
    }
    expect(limitedResponse.omittedCounts.edits).toBeGreaterThan(0);

    const invalid = await captureCli([
      "rename-preview",
      handle,
      "not/a/name",
      "--root",
      root,
      "--cache",
      "off",
      "--json",
    ]);
    const invalidResponse: unknown = JSON.parse(invalid.stdout);
    expect(invalid.exitCode).toBeUndefined();
    expect(stripCliProgressLines(invalid.stderr)).toBe("");
    expect(invalidResponse).toMatchObject({
      safe: false,
      conflicts: [expect.objectContaining({ reason: "invalid_identifier" })],
    });
  });

  it("says that a new name hides a test from its runner, in JSON and pretty output", async () => {
    const project = await mkTmpDir("cg-cli-rename-test-name-");
    await fs.writeFile(path.join(project, "val_test.go"), "package a\n\nfunc TestVal() {}\n");
    const preview = async (newName: string, format: string): Promise<string> => {
      const { stdout } = await captureCli([
        "rename-preview",
        "val_test.go:3:6",
        newName,
        "--root",
        project,
        "--cache",
        "off",
        format,
      ]);
      return stdout;
    };
    const refused: unknown = JSON.parse(await preview("CheckVal", "--json"));
    expect(refused).toMatchObject({ safe: false, conflicts: [{ reason: "invalid_identifier", file: "val_test.go" }] });
    const pretty = await preview("CheckVal", "--pretty");
    expect(pretty).toContain("Safe: no");
    expect(pretty).toContain('Renaming "TestVal" to "CheckVal" changes test runner discovery.');
    const allowed: unknown = JSON.parse(await preview("TestValue", "--json"));
    expect(allowed).toMatchObject({ safe: true, conflicts: [] });
  });

  it("validates boolean flags, the public max-edits bound, and positional arity before indexing", async () => {
    const valuedBoolean = await captureCli([
      "rename-preview",
      "--json",
      handle,
      "RenamedService",
      "--include-comments=false",
    ]);
    expect(valuedBoolean).toMatchObject({ stdout: "", exitCode: 2 });
    expect(valuedBoolean.stderr).toContain("Unknown option for rename-preview: --include-comments");

    const aboveMaximum = await captureCli([
      "rename-preview",
      "--json",
      handle,
      "RenamedService",
      "--max-edits",
      "10001",
    ]);
    expect(aboveMaximum).toEqual({
      stdout: "",
      stderr: 'Invalid --max-edits value "10001". Expected an integer from 1 to 10000.\n',
      exitCode: 2,
    });

    const extra = await captureCli(["rename-preview", "--json", handle, "RenamedService", "extra"]);
    expect(extra).toMatchObject({ stdout: "", exitCode: 2 });
    expect(extra.stderr).toContain("Usage: codegraph rename-preview <symbol-target> <new-name>");
  });

  it("registers command help and renders explicit read-only pretty output", async () => {
    const help = await captureCli(["rename-preview", "--json", "--help"]);
    expect(help).toMatchObject({ stderr: "", exitCode: undefined });
    expect(help.stdout).toContain("--max-edits N");
    expect(help.stdout).toContain("no apply command exists");

    const pretty = await captureCli([
      "rename-preview",
      handle,
      "RenamedService",
      "--root",
      root,
      "--cache",
      "off",
      "--include-filenames",
    ]);
    expect(pretty.exitCode).toBeUndefined();
    expect(stripCliProgressLines(pretty.stderr)).toBe("");
    expect(pretty.stdout).toContain("Safe: yes");
    expect(pretty.stdout).toContain("Filename suggestions: 1 (suggestions only; no apply command)");
    expect(pretty.stdout).not.toContain('"schemaVersion"');
  });

  it("explains in plain text where to check an SCSS selector rename", async () => {
    const project = await mkTmpDir("cg-cli-scss-selector-");
    await fs.writeFile(path.join(project, "view.scss"), "#panel { color: red }\n");
    const result = await captureCli(["rename-preview", "view.scss:1:2", "banner", "--root", project, "--cache", "off"]);
    expect(result.stdout).toContain("Safe: no");
    expect(result.stdout).toContain("HTML, templates, and scripts can use this class or ID");
    expect(result.stdout).toContain("CSS Modules composition rules by hand");
  });

  it("names the file that reference coverage could not check", async () => {
    const partialRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-cli-rename-partial-"));
    try {
      await fs.writeFile(
        path.join(partialRoot, "service.ts"),
        "export class Service {\n  run(): number {\n    return 1;\n  }\n}\n",
      );
      await fs.writeFile(
        path.join(partialRoot, "job.js"),
        "export function job(service) {\n  return service.run();\n}\n",
      );
      const session = createAgentSession({
        root: partialRoot,
        buildOptions: { cache: "off" },
        freshness: { policy: "manual" },
      });
      const symbols = await workspaceSymbolsWithSession(session, { root: partialRoot, query: "run" });
      const runHandle = symbols.symbols.find((symbol) => symbol.localName === "run")?.handle ?? "";
      expect(runHandle).not.toBe("");

      const json = await captureCli([
        "rename-preview",
        runHandle,
        "execute",
        "--root",
        partialRoot,
        "--cache",
        "off",
        "--json",
      ]);
      const parsed: unknown = JSON.parse(json.stdout);
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.unsafeSites))
        throw new Error("Rename CLI response was invalid");
      expect(parsed.safe).toBe(false);
      const named = {
        reason: "unaccounted_occurrence",
        location: expect.objectContaining({ file: "job.js" }),
        text: "run",
      };
      expect(parsed.unsafeSites).toEqual([expect.objectContaining(named)]);

      const pretty = await captureCli([
        "rename-preview",
        runHandle,
        "execute",
        "--root",
        partialRoot,
        "--cache",
        "off",
      ]);
      expect(pretty.stdout).toMatch(/^ {2}unaccounted_occurrence job\.js:2:18 run$/m);
    } finally {
      await fs.rm(partialRoot, { recursive: true, force: true });
    }
  });
});
