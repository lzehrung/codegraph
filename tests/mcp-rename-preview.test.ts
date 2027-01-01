import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import { createCodegraphMcpHandlers, listCodegraphMcpTools } from "../src/mcp/server.js";
import { isPlainRecord } from "../src/util/guards.js";
import { countingSession } from "./helpers/agent.js";
import { mkTmpDir } from "./helpers/filesystem.js";

let root = "";
let handle = "";
let sourceFile = "";
let consumerFile = "";

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-mcp-rename-"));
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
  if (!handle) throw new Error("Rename MCP fixture handle was not indexed");
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("rename preview MCP tool", () => {
  it("registers an exact read-only bounded schema with no apply tool", () => {
    const tools = listCodegraphMcpTools();
    const tool = tools.find((entry) => entry.name === "rename_preview");
    if (!tool) throw new Error("rename_preview was not registered");

    expect(tool.description).toContain("without changing files");
    expect(tool.description).toContain("no apply tool exists");
    const schema: unknown = tool.inputSchema;
    if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) {
      throw new Error("rename_preview schema was invalid");
    }
    expect(schema.required).toEqual(["handle", "newName"]);
    expect(Object.keys(schema.properties).sort()).toEqual([
      "handle",
      "includeComments",
      "includeFilenames",
      "includeStrings",
      "maxEdits",
      "newName",
    ]);
    expect(schema.properties.includeComments).toEqual({ type: "boolean" });
    expect(schema.properties.includeStrings).toEqual({ type: "boolean" });
    expect(schema.properties.includeFilenames).toEqual({ type: "boolean" });
    expect(schema.properties.maxEdits).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 10_000,
      default: 5_000,
    });
    expect(tools.filter((entry) => entry.name.includes("rename")).map((entry) => entry.name)).toEqual([
      "rename_preview",
    ]);
  });

  it("stays available in read-only mode, reuses one session, preserves booleans, and never writes", async () => {
    const beforeSource = await fs.readFile(sourceFile, "utf8");
    const beforeConsumer = await fs.readFile(consumerFile, "utf8");
    // G6: "safe: true" requires provable freshness, so this session uses "check" (a real,
    // honest check with nothing changed) rather than "manual" (which cannot prove freshness
    // and therefore can no longer be reported "safe" after the fix).
    const session = createAgentSession({ root, buildOptions: { cache: "off" }, freshness: { policy: "check" } });
    const counted = countingSession(session);
    const handlers = createCodegraphMcpHandlers({ root, session: counted.session, readOnly: true });

    const response = await handlers.rename_preview({
      handle,
      newName: "RenamedService",
      includeComments: false,
      includeStrings: true,
      includeFilenames: true,
      maxEdits: 10,
    });
    const invalid = await handlers.rename_preview({ handle, newName: "not/a/name" });

    expect(counted.loads()).toBe(1);
    expect(response).toMatchObject({
      safe: true,
      target: { location: { file: "Service.ts" } },
      filenameSuggestions: [{ from: "Service.ts", to: "RenamedService.ts" }],
    });
    expect(response.edits.some((edit) => edit.kind === "comment")).toBe(false);
    expect(response.edits.filter((edit) => edit.kind === "string")).toHaveLength(1);
    expect(response.edits.every((edit) => !path.isAbsolute(edit.file))).toBe(true);
    expect(invalid).toMatchObject({
      safe: false,
      conflicts: [expect.objectContaining({ reason: "invalid_identifier" })],
    });
    expect(await fs.readFile(sourceFile, "utf8")).toBe(beforeSource);
    expect(await fs.readFile(consumerFile, "utf8")).toBe(beforeConsumer);
  });

  it("reports partial references and unsafe SCSS selector renames", async () => {
    const project = await mkTmpDir("cg-mcp-scss-selector-");
    await fs.writeFile(path.join(project, "view.scss"), ".card { color: red }\n$color: red;\n");
    await fs.writeFile(path.join(project, "view.html"), '<div class="card"></div>\n');
    const session = createAgentSession({ root: project, buildOptions: { cache: "off" } });
    try {
      const handlers = createCodegraphMcpHandlers({ root: project, session, readOnly: true });
      const { symbols } = await workspaceSymbolsWithSession(session, { root: project, query: "card" });
      const selector = symbols.find(({ name }) => name === "card");
      if (!selector) throw new Error("SCSS class was not indexed");
      expect(await handlers.refs({ handle: selector.handle })).toMatchObject({
        referenceCoverage: { state: "partial", reasons: ["untracked_selector_uses"] },
      });
      expect(await handlers.rename_preview({ handle: selector.handle, newName: "tile" })).toMatchObject({
        safe: false,
        edits: [{ file: "view.scss", oldText: "card", newText: "tile" }],
        unsafeSites: [{ provenance: { reason: expect.stringContaining("HTML, templates, and scripts") } }],
      });
    } finally {
      session.invalidate();
    }
  });

  it("refuses a new name that hides a test from its runner", async () => {
    const project = await mkTmpDir("cg-mcp-rename-test-name-");
    await fs.writeFile(path.join(project, "val_test.go"), "package a\n\nfunc TestVal() {}\n");
    const session = createAgentSession({
      root: project,
      buildOptions: { cache: "off" },
      freshness: { policy: "check" },
    });
    const handlers = createCodegraphMcpHandlers({ root: project, session, readOnly: true });
    const { symbols } = await workspaceSymbolsWithSession(session, { root: project, query: "TestVal" });
    const found = symbols.find(({ name }) => name === "TestVal");
    if (!found) throw new Error("TestVal was not indexed");
    const target = { handle: found.handle };
    expect(await handlers.rename_preview({ ...target, newName: "CheckVal" })).toMatchObject({
      safe: false,
      conflicts: [{ reason: "invalid_identifier", file: "val_test.go" }],
    });
    expect(await handlers.rename_preview({ ...target, newName: "TestValue" })).toMatchObject({
      safe: true,
      conflicts: [],
    });
  });
});
