import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession, findCallers, findCallersWithSession, type AgentSession } from "../src/agent.js";
import { closeDiskCacheDatabase, writeDetailedSymbolGraphSnapshot } from "../src/indexer/build-cache.js";
import {
  detailedSidecarPath,
  patchDetailedSidecarHeader,
  readDetailedSidecarHeader,
} from "./helpers/detailed-sidecar.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
const diskRoots: string[] = [];
const target = "export function hit(x: number) { return x; }\n";
const caller = [
  'import { hit } from "./target";',
  "hit(1);",
  "[0].map(() => hit(2));",
  "export function named() { return hit(3); }",
  "named();",
  "",
].join("\n");

function projectSession(root: string, cache: "memory" | "disk" | "off"): AgentSession {
  return createAgentSession({ root, buildOptions: { cache, threads: 1 }, freshness: { policy: "manual" } });
}

async function query(session: AgentSession, root: string, handle: string) {
  const { callerContexts, entries, limits, omittedCounts } = await findCallersWithSession(session, {
    root,
    handle,
    depth: 3,
  });
  return { callerContexts, entries, limits, omittedCounts };
}

afterEach(async () => {
  for (const root of diskRoots.splice(0)) closeDiskCacheDatabase(root, { cache: "disk" });
  await roots.cleanup();
});

describe("caller context bounds and detailed graph cache", () => {
  it("keeps independent scope and callsite caps without using the named caller budget", async () => {
    const root = await roots.create("cg-bounded-caller-contexts-");
    await fs.writeFile(
      path.join(root, "calls.ts"),
      [
        "export function hit() {}",
        "export function named() { hit(); }",
        ...Array.from({ length: 52 }, () => "hit();"),
        ...Array.from({ length: 101 }, () => "[0].forEach(() => hit());"),
      ].join("\n"),
    );

    const result = await findCallers({ root, handle: "calls.ts::hit", limit: 0, buildOptions: { cache: "off" } });
    expect(result.entries).toEqual([]);
    expect(result.limits).toEqual({
      symbols: 0,
      callsitesPerSymbol: 50,
      callerContexts: 100,
      callsitesPerCallerContext: 50,
    });
    expect(result.omittedCounts).toEqual({
      symbols: 1,
      callsites: 0,
      unresolvedSites: 0,
      callerContexts: 2,
      callerContextCallsites: 2,
    });
    const contexts = result.callerContexts ?? [];
    expect(contexts[0]?.kind).toBe("module");
    expect(contexts[0]?.callsites.map((site) => site.range.start.line)).toEqual(
      Array.from({ length: 50 }, (_, index) => index + 3),
    );
    expect(
      contexts.slice(1).map((context) => [context.kind, ...context.callsites.map((site) => site.range.start.line)]),
    ).toEqual(Array.from({ length: 99 }, (_, index) => ["anonymous", index + 55]));
  });

  it("keeps memory, disk and reopened callers equal to cold across edits, deletes and rename backs", async () => {
    const root = await roots.create("cg-warm-caller-contexts-");
    diskRoots.push(root);
    const targetPath = path.join(root, "target.ts");
    const movedTarget = path.join(root, "moved-target.ts");
    const callerPath = path.join(root, "calls.ts");
    const movedCaller = path.join(root, "moved-calls.ts");
    await fs.writeFile(targetPath, target);
    await fs.writeFile(callerPath, caller);
    await fs.writeFile(path.join(root, "decoy.ts"), target);
    const memory = projectSession(root, "memory");
    const disk = projectSession(root, "disk");

    const check = async (
      label: string,
      names: string[],
      mode: "primary" | "decoy" | "absent" = "primary",
      file = "calls.ts",
    ) => {
      const primary = "target.ts::hit";
      const decoy = "decoy.ts::hit";
      const cold = projectSession(root, "off");
      memory.invalidate();
      disk.invalidate();
      for (const handle of mode === "primary" ? [primary, decoy] : [decoy]) {
        const expected = await query(cold, root, handle);
        expect(
          expected.callerContexts?.map((context) => `${context.kind}:${context.file}`),
          label,
        ).toEqual(handle === primary || mode === "decoy" ? names.map((kind) => `${kind}:${file}`) : []);
        expect(await query(memory, root, handle), label).toEqual(expected);
        expect(await query(disk, root, handle), label).toEqual(expected);
        expect(await query(projectSession(root, "disk"), root, handle), label).toEqual(expected);
      }
      const header = await readDetailedSidecarHeader(detailedSidecarPath(root));
      // The initial and final module/anonymous sites must actually survive a persisted graph, not just a rebuild.
      if (label === "initial" || label === "target restored") expect(header.counts.callerCalls).toBe(3);
      if (mode !== "primary") {
        for (const session of [memory, disk, projectSession(root, "disk")]) {
          const { symbolGraph } = await session.loadProject();
          expect(
            symbolGraph.callerContextCalls?.some((edge) => edge.to.includes("/target.ts::")),
            label,
          ).not.toBe(true);
        }
      }
    };

    await check("initial", ["module", "anonymous"]);
    await fs.writeFile(callerPath, caller.replace("hit(1);", ""));
    await check("caller edited", ["anonymous"]);
    await fs.rm(callerPath);
    await check("caller deleted", []);
    await fs.writeFile(callerPath, caller);
    await fs.rename(callerPath, movedCaller);
    await check("caller renamed", ["module", "anonymous"], "primary", "moved-calls.ts");
    await fs.rename(movedCaller, callerPath);
    await check("caller renamed back", ["module", "anonymous"]);
    await fs.writeFile(targetPath, `// Shift the indexed declaration.\n${target}`);
    await check("target declaration moved", ["module", "anonymous"]);
    await fs.writeFile(targetPath, 'export { hit } from "./decoy";\n');
    await check("target retargeted to decoy", ["module", "anonymous"], "decoy");
    await fs.rename(targetPath, movedTarget);
    await check("target renamed", [], "absent");
    await fs.rename(movedTarget, targetPath);
    await check("target renamed back", ["module", "anonymous"], "decoy");
    await fs.rm(targetPath);
    await check("target deleted", [], "absent");
    await fs.writeFile(targetPath, target);
    await check("target restored", ["module", "anonymous"]);
  });

  it("shows the same source contexts for both Go build-tag alternatives after reopening", async () => {
    const root = await roots.create("cg-tagged-caller-contexts-");
    diskRoots.push(root);
    const tagged = (tag: string) => `//go:build ${tag}\n\npackage calls\nfunc Hit() int { return 1 }\nvar x = Hit()\n`;
    await fs.writeFile(path.join(root, "go.mod"), "module example.test/calls\n\ngo 1.23\n");
    await fs.writeFile(path.join(root, "target.go"), tagged("!nomsgpack"));
    await fs.writeFile(path.join(root, "target_nomsgpack.go"), tagged("nomsgpack"));
    await fs.writeFile(
      path.join(root, "calls.go"),
      "package calls\nvar value = Hit()\nvar callback = func() int { return Hit() }\nfunc named() int { return Hit() }\n",
    );

    const expected = [
      ["module", "calls.go", [2]],
      ["anonymous", "calls.go", [3]],
      ["module", "target.go", [5]],
      ["module", "target_nomsgpack.go", [5]],
    ];
    for (const cache of ["off", "disk", "disk"] as const) {
      const session = projectSession(root, cache);
      for (const file of ["target.go", "target_nomsgpack.go"]) {
        const result = await query(session, root, `${file}::Hit`);
        expect(
          result.callerContexts?.map((entry) => [
            entry.kind,
            entry.file,
            entry.callsites.map((s) => s.range.start.line),
          ]),
        ).toEqual(expected);
        expect(result.entries.map((entry) => entry.symbol.name)).toEqual(["named"]);
      }
    }
  });

  it("rebuilds the old sidecar without source contexts instead of returning an empty caller list", async () => {
    const root = await roots.create("cg-legacy-caller-contexts-");
    diskRoots.push(root);
    await fs.writeFile(path.join(root, "target.ts"), target);
    await fs.writeFile(path.join(root, "calls.ts"), caller);
    const { index, symbolGraph } = await projectSession(root, "disk").loadProject();
    const options = { cache: "disk" } as const;
    await writeDetailedSymbolGraphSnapshot(root, options, index, {
      nodes: symbolGraph.nodes,
      edges: symbolGraph.edges,
    });
    const sidecar = detailedSidecarPath(root);
    const {
      counts: { files, strings, nodes, edges, sites, aliases },
    } = await readDetailedSidecarHeader(sidecar);
    await patchDetailedSidecarHeader(sidecar, {
      version: 30,
      counts: { files, strings, nodes, edges, sites, aliases },
    });

    const reopened = await query(projectSession(root, "disk"), root, "target.ts::hit");
    expect(reopened.callerContexts?.map((context) => [context.kind, context.callsites[0]?.range.start.line])).toEqual([
      ["module", 2],
      ["anonymous", 3],
    ]);
    const replacement = await readDetailedSidecarHeader(sidecar);
    expect(replacement.version).toBeGreaterThan(30);
    expect(replacement.counts.callerCalls).toBe(3);
  });
});
