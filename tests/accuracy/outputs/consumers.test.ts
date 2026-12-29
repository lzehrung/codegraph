import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  createAgentSession,
  findCalleesWithSession,
  explainCodegraphTargetWithSession,
  findCallersWithSession,
  findImplementationsWithSession,
  findSubtypesWithSession,
  getCodegraphFileViewWithSession,
  getCodegraphPacketWithSession,
  previewRenameWithSession,
  searchCodegraphWithSession,
  workspaceSymbolsWithSession,
  tool_findSymbol,
  type AgentSession,
} from "../../../src/agent.js";
import {
  defFromSymbolId,
  findReferences,
  findReferencesById,
  goToDefinition,
  goToDefinitionById,
  listSymbols,
  resolveSymbolId,
  resolveSymbolTarget,
  symbolId,
} from "../../../src/index.js";
import { closeDiskCacheDatabase } from "../../../src/indexer/build-cache.js";
import { createTempRootRegistry } from "../../helpers/filesystem.js";
import { requestAt } from "../../helpers/warm-builds.js";

const roots = createTempRootRegistry();
const projects = fileURLToPath(new URL("./cases/", import.meta.url));
const disk: string[] = [];
const build = (root: string, cache: "disk" | "memory" | "off" = "off") =>
  createAgentSession({
    root,
    buildOptions: { cache, threads: 1, logLevel: "silent" },
    freshness: { policy: "manual" },
  });

async function project(name: string): Promise<string> {
  const root = await roots.create("codegraph-output-cases-");
  await fs.cp(path.join(projects, name), root, { recursive: true });
  return root;
}

async function exercise(
  root: string,
  check: (session: AgentSession, edited: boolean) => Promise<void>,
  edit: () => Promise<void>,
) {
  disk.push(root);
  const memory = build(root, "memory");
  const warm = build(root, "disk");
  for (const session of [build(root), memory, warm]) await check(session, false);
  await edit();
  memory.invalidate();
  warm.invalidate();
  for (const session of [build(root), memory, warm]) await check(session, true);
  closeDiskCacheDatabase(root);
  await check(build(root, "disk"), true);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of disk.splice(0)) closeDiskCacheDatabase(root);
  await roots.cleanup();
});

it.each(["rust", "typescript"])("separates Go method calls from module uses (%s)", async (engine) => {
  vi.stubEnv("CODEGRAPH_ENGINE", engine);
  const root = await project("go");
  const main = path.join(root, "main.go");
  await exercise(
    root,
    async (session, edited) => {
      const { symbolGraph: graph } = await session.loadProject();
      const edges = graph.edges.map((edge) => [
        graph.nodes.get(edge.from)?.name,
        edge.label,
        graph.nodes.get(edge.to)?.name,
      ]);
      expect(edges).toContainEqual(["Execute", "calls", "Run"]);
      expect(edges).not.toContainEqual(["Execute", "uses", "Run"]);
      expect(edges).toContainEqual(["CallPackage", "calls", "Free"]);
      expect(edges).toContainEqual(["CallPackage", "uses", "Free"]);
      const callers = await findCallersWithSession(session, { root, handle: "service/task.go::Run" });
      expect(callers.entries.map((entry) => [entry.symbol.name, entry.callsites[0]?.range.start.line])).toEqual([
        ["Execute", edited ? 6 : 5],
      ]);
    },
    async () => {
      const source = await fs.readFile(main, "utf8");
      await fs.writeFile(main, source.replace("func Execute", "// Execute runs a task.\nfunc Execute"));
    },
  );
});

it("preserves Go method values and CommonJS module uses across an edit", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const root = await project("go");
  const file = path.join(root, "main.go");
  await fs.writeFile(
    file,
    `${await fs.readFile(file, "utf8")}
func Values(task *service.Task) { take(task.Run); take((*service.Task).Run) }
func Mixed(task *service.Task) { take(task.Run); task.Run(1) }
func take[T any](value T) {}
`,
  );
  await fs.writeFile(path.join(root, "dep.js"), "exports.run = () => 1;\nexports.limit = 3;\n");
  await fs.writeFile(path.join(root, "decoy.js"), "exports.run = () => 2;\nexports.limit = 4;\n");
  await fs.writeFile(
    path.join(root, "use.js"),
    `
exports.lazy = async function lazy() { return (await import("./dep.js")).run; }
exports.inline = function inline() { return require("./dep").limit; }
`,
  );
  await exercise(
    root,
    async (session, edited) => {
      const { symbolGraph: graph } = await session.loadProject();
      const sources = ["Values", "Mixed", "Execute", "CallPackage", "lazy", "inline"];
      const edges = graph.edges.flatMap(({ from, label, to }) => {
        if (label !== "uses" && label !== "calls") return [];
        const source = graph.nodes.get(from)?.name;
        if (!source || !sources.includes(source)) return [];
        const target = graph.nodes.get(to)!;
        return [`${source} ${label} ${path.basename(target.file)}::${target.name}`];
      });
      expect(edges).toEqual(
        expect.arrayContaining([
          "Values uses task.go::Run",
          "Mixed uses task.go::Run",
          "Mixed calls task.go::Run",
          "CallPackage uses task.go::Free",
          `lazy uses ${edited ? "decoy.js" : "dep.js"}::run`,
          "inline uses dep.js::limit",
        ]),
      );
      expect(edges).not.toContain("Execute uses task.go::Run");
      expect(edges).not.toContain(`lazy uses ${edited ? "dep.js" : "decoy.js"}::run`);
      expect(edges).not.toContain("inline uses decoy.js::limit");
    },
    async () => {
      const use = path.join(root, "use.js");
      await fs.writeFile(use, (await fs.readFile(use, "utf8")).replace('import("./dep.js")', 'import("./decoy.js")'));
    },
  );
});

it("keeps TypeScript outlines, implementations, callers and merged types correct after an edit", async () => {
  vi.stubEnv("CODEGRAPH_ENGINE", "rust");
  const root = await project("typescript");
  const file = "types.ts";
  const target = path.join(root, file);
  await fs.writeFile(path.join(root, "decoy.ts"), "export function success() { return true }\n");
  await fs.writeFile(
    path.join(root, "operation.ts"),
    'import { execute } from "./types"; export type Operation = typeof execute;\n',
  );
  await fs.writeFile(
    path.join(root, "callbacks.ts"),
    [
      'import type { Operation } from "./operation";',
      "export interface Callbacks { onRun: Operation; onIdle: Operation }",
      "export function useCallback(callbacks: Callbacks) { return callbacks.onRun(1); }",
      "declare const outer: Callbacks;",
      "outer.onRun(2);",
    ].join("\n"),
  );
  await exercise(
    root,
    async (session, edited) => {
      const { index, symbolGraph: graph } = await session.loadProject();
      const edges = graph.edges.map((edge) => [
        graph.nodes.get(edge.from)?.name,
        edge.label,
        graph.nodes.get(edge.to)?.name,
      ]);
      expect(edges).toContainEqual(["[KEY]", "uses", "KEY"]);
      expect(edges).not.toContainEqual(["KEY", "uses", "KEY"]);
      expect(edges).toContainEqual(["[makeKey()]", "uses", "makeKey"]);
      expect(edges).not.toContainEqual(["[makeKey()]", "calls", "makeKey"]);
      expect(edges).not.toContainEqual(["Context", "extends", "Context"]);
      expect(edges).toContainEqual(["Derived", "extends", "Context"]);
      const subtypes = await findSubtypesWithSession(session, { root, handle: "types.ts::Context" });
      expect(subtypes.relations.map(({ type }) => type.name)).toEqual(["Derived"]);

      const implementations = await findImplementationsWithSession(session, { root, handle: "types.ts::run" });
      expect(
        implementations.implementations.map((entry) => entry.symbol.location.range.start.line).sort((a, b) => a - b),
      ).toEqual([4, 7, 10]);
      expect(edges.filter((edge) => edge[1] === "implements_member")).toHaveLength(3);
      for (const name of ["arrow", "expression"]) {
        expect([...graph.nodes.values()].find((node) => node.name === name)).toMatchObject({
          callable: true,
          memberArity: 1,
        });
      }
      const inline = await findCalleesWithSession(session, { root, handle: "types.ts::closeStore" });
      expect(inline.entries.map((entry) => entry.symbol.name)).toEqual(["close"]);

      for (const handle of ["run", "alias", "typed"]) {
        const call = findCallersWithSession(session, { root, handle: `field.ts::${handle}` });
        if (edited && handle !== "typed") {
          await expect(call).rejects.toThrow(/callable|function/i);
          expect(edges).not.toContainEqual(["caller", "calls", handle]);
        } else {
          const answer = await call;
          expect(answer.entries.map((entry) => entry.symbol.name)).toEqual(["caller"]);
          expect(answer.callerContexts?.map(({ kind }) => kind)).toEqual(handle === "run" ? ["module"] : []);
          expect(edges).toContainEqual(["caller", "calls", handle]);
        }
      }
      for (const handle of ["flag", "build"]) {
        await expect(findCallersWithSession(session, { root, handle: `field.ts::${handle}` })).rejects.toThrow(
          /callable|function/i,
        );
      }

      const interfaceCall = findCallersWithSession(session, { root, handle: "callbacks.ts::onRun" });
      if (edited) {
        await expect(interfaceCall).rejects.toThrow(/callable|function/i);
      } else {
        const { entries, callerContexts } = await interfaceCall;
        expect(entries.map((entry) => entry.symbol.name)).toEqual(["useCallback"]);
        expect(callerContexts?.map(({ kind, callsites }) => [kind, callsites[0]?.range.start.line])).toEqual([
          ["module", 5],
        ]);
      }
      await expect(findCallersWithSession(session, { root, handle: "callbacks.ts::onIdle" })).rejects.toThrow(
        /callable|function/i,
      );

      const view = await getCodegraphFileViewWithSession(session, { root, file, includeGraphContext: true });
      const names = view.graphContext?.symbols.map(({ name }) => name);
      expect(names).toEqual(expect.arrayContaining(["Handler", "Named", "listed", "plain", "result"]));
      for (const name of ["input", "next", "valid", "code", "success"]) expect(names).not.toContain(name);
      const symbols = await workspaceSymbolsWithSession(session, { root, fileGlob: file, query: "" });
      expect(symbols.symbols.map(({ name }) => name)).not.toContain("success");
      const listed = listSymbols(index, { file: target });
      expect(listed.map(({ name }) => name)).toContain("Handler");
      expect(listed.map(({ name }) => name)).not.toContain("success");
      for (const context of [
        await explainCodegraphTargetWithSession(session, { root, target: file }),
        await getCodegraphPacketWithSession(session, { root, target: file }),
      ]) {
        expect(JSON.stringify(context)).not.toMatch(/"name":"(input|next|valid|code|success)"/);
        expect(JSON.stringify(context)).toContain('"name":"Handler"');
      }
      const use = await requestAt(root, { file, line: 10, token: "success", occurrence: 2 });
      const definition = await goToDefinition(index, use);
      expect(definition).toMatchObject({ status: "ok", definition: { localName: "success" } });
      if (definition.status !== "ok") return;
      const def = definition.definition;
      const portable = "symbol:types.ts:success:10:32";
      const id = symbolId(def);
      const decoy = "symbol:decoy.ts:success:1:17";
      const exact = { file: def.file, localName: "success", range: def.range };
      expect(defFromSymbolId(index, id)).toMatchObject(exact);
      expect(resolveSymbolId(index, id)).toMatchObject(exact);
      expect(goToDefinitionById(index, id)).toMatchObject({ status: "ok", definition: exact });
      expect(resolveSymbolTarget(index, id)).toMatchObject({ status: "exact", target: { definition: exact } });
      expect(resolveSymbolTarget(index, "types.ts:10:32")).toMatchObject({
        status: "exact",
        target: { definition: exact },
      });
      const bare = resolveSymbolTarget(index, "success");
      expect(bare).toMatchObject({
        status: "ambiguous",
        candidates: [{ definition: { file: expect.stringContaining("decoy.ts") } }, { definition: exact }],
      });
      const queried = await workspaceSymbolsWithSession(session, { root, query: "success" });
      expect(queried.symbols.map(({ handle }) => handle).sort()).toEqual([decoy, portable]);
      const named = await tool_findSymbol(root, "success", { index });
      expect(named.matches?.map(({ file }) => file)).toEqual(["decoy.ts", "types.ts"]);
      const searched = await searchCodegraphWithSession(session, { root, query: "success", mode: "symbol" });
      expect(searched.results.map(({ handle }) => handle).sort()).toEqual([decoy, portable]);
      const explain = await explainCodegraphTargetWithSession(session, { root, target: portable });
      const packet = await getCodegraphPacketWithSession(session, { root, target: portable });
      for (const response of [explain, packet.packet]) {
        expect(response).toMatchObject({ target: { kind: "symbol", handle: portable, range: def.range } });
      }
      const references = await findReferences(index, { def: definition.definition });
      expect(
        references.status === "ok" && references.references.some(({ range }) => range.start.column === use.column),
      ).toBe(true);
      expect(await findReferencesById(index, id)).toEqual(references);
      const rename = await previewRenameWithSession(session, {
        root,
        handle: "types.ts::success",
        newName: "accepted",
      });
      expect(rename.edits.some(({ range }) => range.start.column === use.column)).toBe(true);
    },
    async () => {
      const source = await fs.readFile(target, "utf8");
      await fs.writeFile(
        target,
        source.replace("function execute(value: number) { return String(value) }", "const execute = 1"),
      );
    },
  );
});
