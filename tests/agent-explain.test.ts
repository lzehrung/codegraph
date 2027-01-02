import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  explainCodegraphTarget,
  explainCodegraphTargetWithSession,
  explainTargetReferencesWithSession,
} from "../src/agent/explain.js";
import { createAgentSession, type AgentSession } from "../src/agent/session.js";
import * as navigationModule from "../src/indexer/navigation.js";
import { SymbolKind, type SymbolDef } from "../src/indexer/types.js";
import { formatAgentFollowUpAsCli } from "../src/agent/follow-ups.js";
import { searchCodegraph } from "../src/agent/search.js";
import { runGit } from "./helpers/git.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  SWIFT_EXTENSION_OWNER_FILES,
  SWIFT_EXTENSION_OWNER_HANDLE,
  SWIFT_NOMINAL_HANDLE,
} from "./helpers/swift-extension-owner-fixture.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";

const tempRoots = createTempRootRegistry();
async function mkTmpDir(prefix: string): Promise<string> {
  return await tempRoots.create(prefix);
}
async function mkRepo(): Promise<string> {
  const root = await mkTmpDir("cg-agent-explain-");
  await fs.writeFile(
    path.join(root, "users.sql"),
    "CREATE TABLE public.users (id int primary key);\nCREATE VIEW active_users AS SELECT id FROM public.users;\n",
  );
  await fs.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id > 0; }\n");
  await fs.writeFile(
    path.join(root, "api.ts"),
    "import { validateUser } from './auth';\nexport function handler(id: number) { return validateUser(id); }\n",
  );
  return root;
}

const duplicateSource = `
export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {
  const totals: number[] = [];
  const labels: string[] = [];
  for (const row of rows) {
    const subtotal = row.amount + row.tax;
    const rounded = Math.round(subtotal * 100) / 100;
    const label = rounded > 100 ? "large" : "small";
    labels.push(label);
    totals.push(rounded);
  }
  const encoded = totals.map((value, index) => labels[index] + ":" + value.toFixed(2));
  return encoded.filter((value) => value.includes(":")).join(",");
}
`;

async function mkDuplicateRepo(): Promise<string> {
  const root = await mkTmpDir("cg-agent-explain-dups-");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src/a.ts"), duplicateSource);
  await fs.writeFile(path.join(root, "src/b.ts"), duplicateSource);
  return root;
}

async function mkManyReferenceRepo(): Promise<string> {
  const root = await mkTmpDir("cg-agent-explain-refs-");
  await fs.writeFile(path.join(root, "target.ts"), "export function sharedTarget() { return 1; }\n");
  for (let index = 0; index < 8; index += 1) {
    const name = `ref-${String(index).padStart(2, "0")}.ts`;
    await fs.writeFile(
      path.join(root, name),
      `import { sharedTarget } from './target';\nexport const value${index} = sharedTarget();\n`,
    );
  }
  return root;
}

async function mkManyDuplicateRepo(): Promise<string> {
  const root = await mkTmpDir("cg-agent-explain-many-dups-");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
    await fs.writeFile(path.join(root, "src", `${name}.ts`), duplicateSource);
  }
  return root;
}

describe("agent explain", () => {
  afterEach(async () => {
    await tempRoots.cleanup();
  });
  it("explains a file with symbols, dependencies, reverse dependencies, and follow-ups", async () => {
    const root = await mkRepo();
    const explanation = await explainCodegraphTarget({ root, target: "auth.ts" });

    expect(explanation.schemaVersion).toBe(1);
    expect(explanation.target.file).toBe("auth.ts");
    expect(explanation.symbols.some((symbol) => symbol.name === "validateUser")).toBeTruthy();
    expect(explanation.reverseDependencies.some((entry) => entry.file === "api.ts")).toBeTruthy();
    expect(explanation.followUps.some((followUp) => followUp.tool === "refs")).toBeTruthy();
  });

  it("explains a symbol with references and stable follow-ups", async () => {
    const root = await mkRepo();
    const explanation = await explainCodegraphTarget({ root, target: "validateUser", maxSnippets: 5 });

    expect(explanation.target.kind).toBe("symbol");
    expect(explanation.references.some((reference) => reference.file === "api.ts")).toBeTruthy();
    // The import declaration's source token is now a proper, role-tagged reference.
    expect(explanation.references.some((reference) => reference.importBinding === "imported")).toBe(true);
    expect(explanation.referenceCoverage).toMatchObject({ scope: "indexed_candidates", state: "complete" });
    expect(
      explanation.snippets.some((snippet) => snippet.file === "api.ts" && snippet.text.includes("validateUser")),
    ).toBeTruthy();
    expect(explanation.followUps.some((followUp) => followUp.tool === "goto")).toBeTruthy();
  });

  it("surfaces partial reference coverage instead of implying a complete result", async () => {
    const root = await mkRepo();
    const backing = createAgentSession({ root, freshness: { policy: "check" } });
    const definition: SymbolDef = {
      file: path.join(root, "auth.ts"),
      localName: "validateUser",
      kind: SymbolKind.Function,
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
    };
    const findReferencesSpy = vi.spyOn(navigationModule, "findReferences").mockResolvedValue({
      status: "ok",
      definition,
      references: [],
      referenceCoverage: { scope: "indexed_candidates", state: "partial", reasons: ["unresolved_import"] },
    });
    const session: AgentSession = {
      root,
      loadProject: async (options) => await backing.loadProject(options),
      checkFreshness: async () => ({ state: "fresh" }),
      invalidate: () => backing.invalidate(),
    };
    try {
      const explanation = await explainCodegraphTargetWithSession(session, { root, target: "validateUser" });
      expect(explanation.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["unresolved_import"],
      });
    } finally {
      findReferencesSpy.mockRestore();
    }
  });

  it("shell-quotes generated follow-up commands for path metacharacters", async () => {
    const root = await mkRepo();
    await fs.writeFile(path.join(root, "cost$center.ts"), "export const costCenter = 1;\n");

    const explanation = await explainCodegraphTarget({ root, target: "cost$center.ts" });

    const renderedFollowUps = explanation.followUps.map(formatAgentFollowUpAsCli);
    expect(renderedFollowUps).toContain("codegraph chunk 'cost$center.ts'");
    expect(renderedFollowUps).not.toContain('codegraph chunk "cost$center.ts"');
  });

  it("resolves portable symbol handles returned by search", async () => {
    const root = await mkRepo();
    const search = await searchCodegraph({ root, query: "validate user", mode: "symbol", limit: 5 });
    const handle = search.results.find((result) => result.label === "validateUser")?.handle;

    expect(handle).toBeDefined();
    expect(handle).not.toContain(root.replace(/\\/g, "/"));

    const explanation = await explainCodegraphTarget({ root, target: handle ?? "" });

    expect(explanation.target.kind).toBe("symbol");
    expect(explanation.target.label).toBe("validateUser");
    expect(explanation.target.handle).toBe(handle);
  });

  it("resolves chunk and graph handles returned by search to file explanations", async () => {
    const root = await mkRepo();
    const textSearch = await searchCodegraph({ root, query: "return id", mode: "text", limit: 5 });
    const chunkResult = textSearch.results.find((result) => result.kind === "chunk");
    expect(chunkResult?.handle).toBeDefined();

    const chunkExplanation = await explainCodegraphTarget({ root, target: chunkResult?.handle ?? "" });
    expect(chunkExplanation.target.kind).toBe("file");
    expect(chunkExplanation.target.file).toBe(chunkResult?.file);

    const graphSearch = await searchCodegraph({
      root,
      query: "api",
      mode: "graph",
      from: "auth.ts",
      depth: 1,
      limit: 5,
    });
    const graphHandle = graphSearch.results.find((result) => result.kind === "graph_node")?.handle;
    expect(graphHandle).toBeDefined();

    const graphExplanation = await explainCodegraphTarget({ root, target: graphHandle ?? "" });
    expect(graphExplanation.target.kind).toBe("file");
    expect(graphExplanation.target.file).toBe("api.ts");
  });

  it("explains SQL objects without claiming current-schema reconstruction", async () => {
    const root = await mkRepo();
    const explanation = await explainCodegraphTarget({ root, target: "public.users" });

    expect(explanation.target.kind).toBe("sql_object");
    expect(explanation.relatedSqlObjects).toContainEqual(
      expect.objectContaining({
        name: "active_users",
        relation: "incoming:reads_from",
      }),
    );
    expect(explanation.summary.join(" ")).not.toContain("current schema");
  });

  it("explains the SQL table of a name that a column has as well", async () => {
    const root = await mkTmpDir("cg-agent-explain-sql-column-");
    const schema = "CREATE TABLE currency (code text);\nCREATE TABLE product (currency text);\n";
    await fs.writeFile(path.join(root, "schema.sql"), schema);
    await fs.writeFile(path.join(root, "view.sql"), "CREATE VIEW currencies AS SELECT code FROM currency;\n");

    const explanation = await explainCodegraphTarget({ root, target: "currency" });

    expect(explanation.target).toMatchObject({ kind: "sql_object", file: "schema.sql" });
    expect(explanation.relatedSqlObjects).toContainEqual(
      expect.objectContaining({ name: "currencies", relation: "incoming:reads_from" }),
    );
  });

  it("does not infer SQL relations from ambiguous unqualified object names", async () => {
    const root = await mkTmpDir("cg-agent-explain-sql-ambiguous-");
    await fs.writeFile(path.join(root, "public.sql"), "CREATE TABLE public.users (id int primary key);\n");
    await fs.writeFile(path.join(root, "private.sql"), "CREATE TABLE private.users (id int primary key);\n");
    await fs.writeFile(path.join(root, "view.sql"), "CREATE VIEW active_users AS SELECT id FROM users;\n");

    const explanation = await explainCodegraphTarget({ root, target: "public.users" });

    expect(explanation.relatedSqlObjects).not.toContainEqual(
      expect.objectContaining({
        name: "active_users",
        relation: "incoming:reads_from",
      }),
    );
  });

  it("does not resolve ambiguous unqualified SQL object targets by basename", async () => {
    const root = await mkTmpDir("cg-agent-explain-sql-target-ambiguous-");
    await fs.writeFile(path.join(root, "public.sql"), "CREATE TABLE public.users (id int primary key);\n");
    await fs.writeFile(path.join(root, "private.sql"), "CREATE TABLE private.users (id int primary key);\n");

    const explanation = await explainCodegraphTarget({ root, target: "users" });

    expect(explanation.target.kind).toBe("not_found");
  });
  it("does not attribute unrelated same-file SQL outgoing relations to a target object", async () => {
    const root = await mkTmpDir("cg-agent-explain-sql-target-");
    await fs.writeFile(
      path.join(root, "schema.sql"),
      [
        "CREATE TABLE public.users (id int primary key);",
        "CREATE TABLE public.audit_log (user_id int);",
        "CREATE VIEW audit_users AS SELECT user_id FROM public.audit_log;",
        "",
      ].join("\n"),
      "utf8",
    );

    const explanation = await explainCodegraphTarget({ root, target: "public.users", maxRelatedSqlObjects: 20 });

    expect(explanation.relatedSqlObjects).not.toContainEqual(
      expect.objectContaining({
        name: "public.audit_log",
        relation: "outgoing:reads_from",
      }),
    );
    expect(explanation.relatedSqlObjects).toContainEqual(
      expect.objectContaining({
        name: "public.audit_log",
        relation: "same_file",
      }),
    );
  });

  it("does not attribute unrelated same-file SQL incoming relations to a target object", async () => {
    const root = await mkTmpDir("cg-agent-explain-sql-incoming-");
    await fs.writeFile(path.join(root, "schema.sql"), "CREATE TABLE public.users (id int primary key);\n", "utf8");
    await fs.writeFile(path.join(root, "audit.sql"), "CREATE TABLE public.audit_log (user_id int);\n", "utf8");
    await fs.writeFile(
      path.join(root, "views.sql"),
      [
        "CREATE VIEW active_users AS SELECT id FROM public.users;",
        "CREATE VIEW audit_users AS SELECT user_id FROM public.audit_log;",
        "",
      ].join("\n"),
      "utf8",
    );

    const explanation = await explainCodegraphTarget({ root, target: "public.users", maxRelatedSqlObjects: 20 });

    expect(explanation.relatedSqlObjects).toContainEqual(
      expect.objectContaining({
        name: "active_users",
        relation: "incoming:reads_from",
      }),
    );
    expect(explanation.relatedSqlObjects).not.toContainEqual(
      expect.objectContaining({
        name: "audit_users",
        relation: "incoming:reads_from",
      }),
    );
  });

  // `.ddl`, `.pgsql`, and `.mysql` are built-in SQL extensions and `.psql` is a `languages.extensions` mapping.
  // `.sql` is the control.
  describe.each([
    { ext: ".sql" },
    { ext: ".ddl" },
    { ext: ".pgsql" },
    { ext: ".mysql" },
    { ext: ".psql", languageExtensions: { ".psql": "sql" } },
  ])("SQL objects in $ext files", ({ ext, languageExtensions }) => {
    async function mkSqlExtensionRepo(): Promise<string> {
      const root = await mkTmpDir("cg-agent-explain-sql-ext-");
      await fs.writeFile(
        path.join(root, `users${ext}`),
        "CREATE TABLE public.users (id int primary key);\nCREATE VIEW active_users AS SELECT id FROM public.users;\n",
      );
      if (languageExtensions) {
        await fs.writeFile(
          path.join(root, "codegraph.config.json"),
          JSON.stringify({ languages: { extensions: languageExtensions } }),
        );
      }
      return root;
    }

    it("explains an object by name as a SQL object with its related objects", async () => {
      const root = await mkSqlExtensionRepo();
      const explanation = await explainCodegraphTarget({ root, target: "public.users" });

      expect(explanation.target.kind).toBe("sql_object");
      expect(explanation.relatedSqlObjects).toContainEqual(
        expect.objectContaining({ name: "active_users", relation: "incoming:reads_from" }),
      );
    });

    it("explains the file with the objects it defines and a SQL search follow-up", async () => {
      const root = await mkSqlExtensionRepo();
      const explanation = await explainCodegraphTarget({ root, target: `users${ext}` });

      expect(explanation.target.kind).toBe("file");
      expect(explanation.relatedSqlObjects.map((object) => `${object.relation}:${object.name}`).sort()).toEqual([
        "same_file:active_users",
        "same_file:public.users",
      ]);
      expect(explanation.followUps).toContainEqual({
        tool: "search",
        arguments: { query: `users${ext}`, mode: "sql" },
      });
    });
  });

  it("bounds dependency and snippet output", async () => {
    const root = await mkRepo();
    await fs.writeFile(
      path.join(root, "other.ts"),
      "import { validateUser } from './auth';\nexport const ok = validateUser(2);\n",
    );

    const explanation = await explainCodegraphTarget({
      root,
      target: "validateUser",
      maxDependencies: 1,
      maxSnippets: 1,
    });

    expect(explanation.reverseDependencies.length).toBeLessThanOrEqual(1);
    expect(explanation.references.length).toBeLessThanOrEqual(1);
    expect(explanation.snippets.length).toBeLessThanOrEqual(1);
    expect(explanation.limits.references).toBe(1);
    expect(explanation.limits.relatedSqlObjects).toBe(1);
    expect(explanation.omittedCounts.reverseDependencies).toBe(1);
    expect(explanation.omittedCounts.references).toBeGreaterThan(0);
    expect(explanation.omittedCounts.snippets).toBeGreaterThan(0);
  });

  it("returns references sorted by file before truncation", async () => {
    const root = await mkManyReferenceRepo();
    const explanation = await explainCodegraphTarget({ root, target: "sharedTarget", maxReferences: 2 });

    expect(explanation.references).toHaveLength(2);
    expect(explanation.omittedCounts.references).toBeGreaterThan(0);
    expect(explanation.references.map((reference) => [reference.file, reference.range.start.line])).toEqual([
      ["ref-00.ts", 1],
      ["ref-00.ts", 2],
    ]);
  });

  it("marks reference omissions as a lower bound when collection truncates before display", async () => {
    const root = await mkRepo();
    for (let index = 0; index < 25; index += 1) {
      await fs.writeFile(
        path.join(root, `reference-${index.toString().padStart(2, "0")}.ts`),
        `import { validateUser } from "./auth";\nvalidateUser(${index});\n`,
      );
    }

    const explanation = await explainCodegraphTarget({
      root,
      target: "validateUser",
      maxReferences: 2,
      maxSnippets: 2,
    });

    expect(explanation.references).toHaveLength(2);
    expect(explanation.omittedCounts.references).toBe(18);
    expect(explanation.omittedCountsLowerBounds.references).toBe(true);
  });

  it("does not mark an exact, untruncated reference count at the collection boundary as a lower bound", async () => {
    const root = await mkTmpDir("cg-agent-explain-exact-boundary-");
    const calls = Array.from({ length: 19 }, () => "sharedTarget();").join("\n");
    await fs.writeFile(path.join(root, "target.ts"), `export function sharedTarget() { return 1; }\n${calls}\n`);

    const explanation = await explainCodegraphTarget({
      root,
      target: "sharedTarget",
      maxReferences: 2,
      maxSnippets: 2,
    });

    // displayLimit (2) * the internal collection multiplier (10) == 20, matching the
    // definition plus 19 call-site references exactly. Core found every reference,
    // so the omitted count (18) is exact, not a lower bound.
    expect(explanation.references).toHaveLength(2);
    expect(explanation.omittedCounts.references).toBe(18);
    expect(explanation.referenceCoverage?.state).toBe("complete");
    expect(explanation.omittedCountsLowerBounds.references).toBe(false);
  });

  it("skips reference collection when reference and snippet limits are zero", async () => {
    const root = await mkRepo();
    const explanation = await explainCodegraphTarget({
      root,
      target: "validateUser",
      maxReferences: 0,
      maxSnippets: 0,
    });

    expect(explanation.references).toEqual([]);
    expect(explanation.snippets).toEqual([]);
    expect(explanation.limits.references).toBe(0);
    expect(explanation.limits.snippets).toBe(0);
  });

  it("bounds file symbols and reports omitted counts", async () => {
    const root = await mkRepo();
    await fs.writeFile(
      path.join(root, "many.ts"),
      Array.from({ length: 80 }, (_, index) => `export const symbol${index} = ${index};`).join("\n"),
    );

    const explanation = await explainCodegraphTarget({ root, target: "many.ts", maxSymbols: 12 });

    expect(explanation.symbols).toHaveLength(12);
    expect(explanation.limits.symbols).toBe(12);
    expect(explanation.omittedCounts.symbols).toBeGreaterThan(0);
  });

  it("includes compact review tasks and candidate tests in changed context", async () => {
    const root = await mkRepo();
    await fs.writeFile(path.join(root, "auth.test.ts"), "import { validateUser } from './auth';\nvalidateUser(1);\n");
    runGit(root, ["init"]);
    runGit(root, ["config", "user.email", "test@example.com"]);
    runGit(root, ["config", "user.name", "Test User"]);
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-m", "initial"]);
    await fs.writeFile(path.join(root, "auth.ts"), "export function validateUser(id: number) { return id >= 0; }\n");

    const explanation = await explainCodegraphTarget({
      root,
      target: "validateUser",
      includeChangedContext: true,
      base: "HEAD",
      head: "WORKTREE",
    });

    const reviewTask = explanation.changedContext?.reviewTasks[0];
    expect(typeof reviewTask?.id).toBe("string");
    expect(typeof reviewTask?.reason).toBe("string");
    expect(typeof reviewTask?.summary).toBe("string");
    expect(explanation.changedContext?.candidateTests).toContainEqual(
      expect.objectContaining({
        file: "auth.test.ts",
      }),
    );
    const candidate = explanation.changedContext?.candidateTests.find((entry) => entry.file === "auth.test.ts");
    expect(typeof candidate?.confidence).toBe("string");
  });

  it("includes bounded duplicate context for file explanations", async () => {
    const root = await mkDuplicateRepo();

    const explanation = await explainCodegraphTarget({ root, target: "src/a.ts", maxDuplicates: 1 });

    expect(explanation.duplicates).toHaveLength(1);
    expect(explanation.limits.duplicates).toBe(1);
    expect(explanation.duplicates[0]?.left.file).toBe("src/a.ts");
    expect(explanation.duplicates[0]?.right.file).toBe("src/b.ts");
    expect(explanation.duplicates[0]?.left.handle).toContain("src%2Fa.ts");
    expect(explanation.duplicates[0]?.hint).toContain("Possible extraction candidate");
    const duplicateFollowUp = explanation.followUps.find((followUp) => followUp.tool === "duplicates");
    expect(duplicateFollowUp).toMatchObject({
      tool: "duplicates",
      arguments: { json: true, files: ["src/a.ts", "src/b.ts"] },
    });
  });

  it("includes only duplicate groups overlapping symbol explanations", async () => {
    const root = await mkDuplicateRepo();

    const explanation = await explainCodegraphTarget({
      root,
      target: "normalizeInvoiceRows",
      maxDuplicates: 1,
    });

    expect(explanation.target.kind).toBe("symbol");
    expect(explanation.duplicates).toHaveLength(1);
    expect(explanation.duplicates[0]?.left.name).toBe("normalizeInvoiceRows");
    expect(explanation.omittedCounts.duplicates).toBe(0);
  });

  it("summarizes duplicate variants that touch the explained file", async () => {
    const root = await mkManyDuplicateRepo();

    const explanation = await explainCodegraphTarget({ root, target: "src/g.ts", maxDuplicates: 5 });

    expect(explanation.duplicates.length).toBeGreaterThan(0);
    for (const duplicate of explanation.duplicates) {
      expect(duplicate.left.file === "src/g.ts" || duplicate.right.file === "src/g.ts").toBeTruthy();
    }
    const duplicateFollowUp = explanation.followUps.find((followUp) => followUp.tool === "duplicates");
    expect(duplicateFollowUp).toMatchObject({
      tool: "duplicates",
      arguments: { json: true, files: expect.arrayContaining(["src/g.ts"]) },
    });
  });

  it("explains the Swift type an extension header extends, never the header itself", async () => {
    const root = await mkTmpDir("cg-agent-explain-swift-extension-");
    await writeFixtureFiles(root, SWIFT_EXTENSION_OWNER_FILES);
    const buildOptions = { cache: "off" } as const;

    // `Extensions.swift` sorts first, so only the declared-symbol rule keeps the header from winning the name.
    const byName = await explainCodegraphTarget({ root, target: "Widget", buildOptions, maxDuplicates: 0 });
    expect(byName.target).toMatchObject({
      kind: "symbol",
      label: "Widget",
      file: "Models.swift",
      handle: SWIFT_NOMINAL_HANDLE,
    });
    expect(byName.symbols.map((symbol) => symbol.name)).toEqual(["Widget"]);
    expect(byName.references.map((reference) => reference.file).sort()).toEqual(["Extensions.swift", "Models.swift"]);
    expect(byName.referenceCoverage).toMatchObject({ scope: "indexed_candidates", state: "complete" });
    const byHandle = await explainCodegraphTarget({ root, target: SWIFT_NOMINAL_HANDLE, buildOptions });
    expect(byHandle.target).toMatchObject({ kind: "symbol", file: "Models.swift", handle: SWIFT_NOMINAL_HANDLE });
    expect(byHandle.references).toEqual(byName.references);

    // The header is no symbol of its file; the member the extension adds is.
    const extensionFile = await explainCodegraphTarget({ root, target: "Extensions.swift", buildOptions });
    expect(extensionFile.target.kind).toBe("file");
    expect(extensionFile.symbols.map((symbol) => symbol.name)).toEqual(["added"]);

    // A handle to the header names no symbol, whether the whole explanation or only its references are asked for.
    const stale = await explainCodegraphTarget({ root, target: SWIFT_EXTENSION_OWNER_HANDLE, buildOptions });
    expect(stale.target).toEqual({ kind: "not_found", label: SWIFT_EXTENSION_OWNER_HANDLE });
    expect(stale.references).toEqual([]);
    const session = createAgentSession({ root, buildOptions });
    const staleReferences = await explainTargetReferencesWithSession(session, {
      root,
      target: SWIFT_EXTENSION_OWNER_HANDLE,
    });
    expect(staleReferences.references).toEqual([]);
    const nominalReferences = await explainTargetReferencesWithSession(session, { root, target: SWIFT_NOMINAL_HANDLE });
    expect(nominalReferences.references.map((reference) => reference.file).sort()).toEqual([
      "Extensions.swift",
      "Models.swift",
    ]);
  });
});
