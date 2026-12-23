import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, orientCodegraph, orientCodegraphWithSession } from "../src/agent.js";
import { formatAgentOrientation } from "../src/cli/orient.js";
import { dedupeAgentFollowUps, formatAgentFollowUpAsCli } from "../src/agent/follow-ups.js";
import * as duplicates from "../src/duplicates.js";
import { spyOnDetailedGraphBuilds } from "./helpers/detailed-graph-builds.js";
import { countingSession } from "./helpers/agent.js";
import { runGit } from "./helpers/git.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const tempRoots = createTempRootRegistry();
async function mkTmpDir(prefix: string): Promise<string> {
  return await tempRoots.create(prefix);
}

async function writeFile(root: string, relativePath: string, content: string): Promise<void> {
  const filePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

describe("agent orient", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await tempRoots.cleanup();
  });

  it("returns compact orientation with file focus targets", async () => {
    const root = await mkTmpDir("cg-agent-orient-");
    await writeFile(root, "src/index.ts", "export { run } from './run';\n");
    await writeFile(root, "src/run.ts", "export function run() { return 1; }\n");

    const response = await orientCodegraph({ root, includeRoots: ["src"], budget: "small" });

    expect(response.schemaVersion).toBe(2);
    expect(response.summary.length).toBeGreaterThan(0);
    expect(response.tree.some((entry) => entry.path === "src/index.ts")).toBe(true);
    expect(response.focus.some((focus) => focus.file === "src/index.ts")).toBe(true);
    expect(response.recommendedNext.length).toBeGreaterThan(0);
    expect(response.recommendedNext.some((next) => next.command.startsWith("codegraph packet get "))).toBe(false);
  });
  it("reports an absolute root for a relative request root", async () => {
    const root = await mkTmpDir("cg-agent-orient-relative-");
    await writeFile(root, "src/index.ts", "export const value = 1;\n");
    vi.spyOn(process, "cwd").mockReturnValue(root);

    const response = await orientCodegraph({ root: ".", includeRoots: ["src"], budget: "small" });

    expect(response.root).toBe(path.resolve(root));
  });
  it("emits byte-identical JSON for repeated orientations", async () => {
    const root = await mkTmpDir("cg-agent-orient-repeat-");
    await writeFile(root, "src/index.ts", "export { run } from './run';\n");
    await writeFile(root, "src/run.ts", "export function run() { return 1; }\n");

    const first = await orientCodegraph({ root, includeRoots: ["src"], budget: "small" });
    const second = await orientCodegraph({ root, includeRoots: ["src"], budget: "small" });

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("quotes dash-prefixed file targets in follow-up commands", async () => {
    const root = await mkTmpDir("cg-agent-orient-dash-file-");
    await writeFile(root, "-entry.ts", "export const value = 1;\n");

    const response = await orientCodegraph({ root, includeRoots: ["."], budget: "small" });

    expect(response.focus[0]?.file).toBe("-entry.ts");
    expect(formatAgentFollowUpAsCli(response.focus[0]!.followUps[0]!)).toBe("codegraph packet get ./-entry.ts");
  });

  it("deduplicates focus follow-ups by tool and serialized arguments, not label", () => {
    const first = { tool: "packet_get", arguments: { target: "src/core.ts" }, label: "Read core" };
    const repeated = { tool: "packet_get", arguments: { target: "src/core.ts" }, label: "Inspect core" };
    const second = { tool: "packet_get", arguments: { target: "src/entry.ts" }, label: "Read entry" };

    expect(dedupeAgentFollowUps([first, repeated, second])).toEqual([first, second]);
  });

  it("does not collide when a tool name and serialized arguments contain the dedupe separator", () => {
    const first = { tool: "packet|get", arguments: { target: "src|core.ts" } };
    const second = { tool: "packet", arguments: { target: "get|src|core.ts" } };

    expect(dedupeAgentFollowUps([first, second])).toEqual([first, second]);
  });

  it.skipIf(process.platform === "win32")("disambiguates handle-like file targets in follow-up commands", async () => {
    const root = await mkTmpDir("cg-agent-orient-handle-like-file-");
    await writeFile(root, "file:entry.ts", "export const value = 1;\n");

    const response = await orientCodegraph({ root, includeRoots: ["."], budget: "small" });
    expect(response.focus[0]?.file).toBe("file:entry.ts");
    expect(formatAgentFollowUpAsCli(response.focus[0]!.followUps[0]!)).toBe("codegraph packet get ./file:entry.ts");
  });

  it("does not build the detailed symbol graph for orientation", async () => {
    const root = await mkTmpDir("cg-agent-orient-skip-symbol-graph-");
    await writeFile(root, "src/index.ts", "export { run } from './run';\n");
    await writeFile(root, "src/run.ts", "export function run() { return 1; }\n");
    const counted = countingSession(createAgentSession({ root }));
    const symbolGraphSpy = spyOnDetailedGraphBuilds();

    const response = await orientCodegraphWithSession(counted.session, {
      root,
      includeRoots: ["src"],
      budget: "small",
    });

    expect(response.tree.some((entry) => entry.path === "src/index.ts")).toBe(true);
    expect(symbolGraphSpy).not.toHaveBeenCalled();
    expect(counted.loads()).toBe(1);
  });

  it("keeps review orientation within the focus target budget", async () => {
    const root = await mkTmpDir("cg-agent-orient-review-budget-");
    for (let index = 0; index < 8; index += 1) {
      await writeFile(root, `src/file-${index}.ts`, `export const value${index} = ${index};\n`);
    }

    const response = await orientCodegraph({
      root,
      includeRoots: ["src"],
      budget: "small",
      review: { base: "HEAD~1", head: "HEAD" },
    });

    expect(response.focus).toHaveLength(5);
    expect(response.focus[0]?.kind).toBe("review");
    expect(response.focus.filter((focus) => focus.file).length).toBe(4);
    expect(response.recommendedNext[0]?.label).toBe("Review HEAD~1..HEAD");
    expect(response.recommendedNext[1]?.label).toBe("Map impact for HEAD~1..HEAD");
  });

  it("treats dot include root as unscoped orientation", async () => {
    const root = await mkTmpDir("cg-agent-orient-dot-");
    await writeFile(root, "src/index.ts", "export const value = 1;\n");

    const response = await orientCodegraph({ root, includeRoots: ["."], budget: "small" });

    expect(response.tree.some((entry) => entry.path === "src/index.ts")).toBe(true);
    expect(response.focus.some((focus) => focus.file === "src/index.ts")).toBe(true);
    expect(response.omittedCounts.focusTargets).toBe(0);
    expect(response.recommendedNext.some((next) => next.command === "codegraph hotspots . --limit 20")).toBe(true);
    expect(
      response.recommendedNext.some((next) => next.command === "codegraph impact --base HEAD --head WORKTREE"),
    ).toBe(false);
    expect(
      response.recommendedNext.some((next) => next.command === "codegraph review --base HEAD --head WORKTREE"),
    ).toBe(false);
  });

  it("recommends worktree review commands inside git repos", async () => {
    const root = await mkTmpDir("cg-agent-orient-git-");
    runGit(root, ["init"]);
    await writeFile(root, "src/index.ts", "export const value = 1;\n");

    const response = await orientCodegraph({ root, includeRoots: ["."], budget: "small" });

    expect(
      response.recommendedNext.some((next) => next.command === "codegraph impact --base HEAD --head WORKTREE"),
    ).toBe(true);
    expect(
      response.recommendedNext.some((next) => next.command === "codegraph review --base HEAD --head WORKTREE"),
    ).toBe(true);
  });

  it("normalizes absolute include roots against the project root", async () => {
    const root = await mkTmpDir("cg-agent-orient-absolute-root-");
    await writeFile(root, "src/index.ts", "export const value = 1;\n");
    await writeFile(root, "docs/guide.md", "# Guide\n");

    const response = await orientCodegraph({ root, includeRoots: [path.join(root, "src")], budget: "small" });

    expect(response.tree.some((entry) => entry.path === "src/index.ts")).toBe(true);
    expect(response.tree.some((entry) => entry.path === "docs/guide.md")).toBe(false);
    expect(response.focus.some((focus) => focus.file === "src/index.ts")).toBe(true);
    expect(response.focus.some((focus) => focus.file === "docs/guide.md")).toBe(false);
  });

  it("prioritizes graph-central files over shallow root files", async () => {
    const root = await mkTmpDir("cg-agent-orient-hotspot-first-");
    await writeFile(root, "package.json", '{"name":"sample"}\n');
    await writeFile(root, "src/core.ts", "export function core() { return 1; }\n");
    await writeFile(root, "src/alpha.ts", "import { core } from './core';\nexport const alpha = core();\n");
    await writeFile(root, "src/beta.ts", "import { core } from './core';\nexport const beta = core();\n");
    await writeFile(root, "src/gamma.ts", "import { core } from './core';\nexport const gamma = core();\n");

    const response = await orientCodegraph({ root, includeRoots: ["."], budget: "small" });

    expect(response.focus[0]?.file).toBe("src/core.ts");
    expect(response.focus[0]?.kind).toBe("hotspot");
    expect(response.focus[0]?.followUps).toEqual([{ tool: "packet_get", arguments: { target: "src/core.ts" } }]);
  });

  it("uses small budget to skip deep health analysis", async () => {
    const root = await mkTmpDir("cg-agent-orient-budget-");
    await writeFile(root, "src/first.ts", "export function first() { return 1; }\n");
    await writeFile(root, "src/second.ts", "export function second() { return 2; }\n");

    const response = await orientCodegraph({ root, includeRoots: ["src"], budget: "small" });

    expect(response.health.cycles).toBeNull();
    expect(response.health.unresolved).toBeNull();
    expect(response.health.duplicateGroups).toBeNull();
    expect(response.omittedCounts.healthAnalyses).toBe(3);
    expect(response.summary).toContain("Health analysis skipped for small budget.");
  });

  it("uses summary health by default for medium budgets without duplicate detection", async () => {
    const root = await mkTmpDir("cg-agent-orient-summary-health-");
    await writeFile(root, "src/first.ts", "export function first() { return 1; }\n");
    await writeFile(root, "src/second.ts", "import { first } from './first';\nexport const second = first();\n");
    const duplicateSpy = vi.spyOn(duplicates, "findDuplicates");

    const response = await orientCodegraph({ root, includeRoots: ["src"], budget: "medium" });

    expect(response.health.cycles).toBe(0);
    expect(response.health.unresolved).toBe(0);
    expect(response.health.duplicateGroups).toBeNull();
    expect(response.omittedCounts.healthAnalyses).toBe(1);
    expect(response.summary).toContain("0 cycle(s), 0 unresolved import group(s); duplicate health skipped.");
    expect(duplicateSpy).not.toHaveBeenCalled();
  });

  it("uses bounded count-only duplicate health for large-budget orient", async () => {
    const root = await mkTmpDir("cg-agent-orient-full-health-");
    const duplicateSource = [
      "export function normalizeInvoiceRows(rows: Array<{ amount: number; tax: number }>) {",
      "  const totals: number[] = [];",
      "  const labels: string[] = [];",
      "  for (const row of rows) {",
      "    const subtotal = row.amount + row.tax;",
      "    const rounded = Math.round(subtotal * 100) / 100;",
      '    const label = rounded > 100 ? "large" : "small";',
      "    labels.push(label);",
      "    totals.push(rounded);",
      "  }",
      '  return totals.map((value, index) => labels[index] + ":" + value.toFixed(2)).join(",");',
      "}",
      "",
    ].join("\n");
    await writeFile(root, "src/first.ts", duplicateSource);
    await writeFile(root, "src/second.ts", duplicateSource);
    const duplicateSpy = vi.spyOn(duplicates, "findDuplicates");

    const response = await orientCodegraph({ root, includeRoots: ["src"], budget: "large", health: "full" });

    expect(response.health.cycles).toBe(0);
    expect(response.health.unresolved).toBe(0);
    expect(response.health.duplicateGroups).toBe(1);
    expect(response.omittedCounts.healthAnalyses).toBe(0);
    expect(duplicateSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ countOnly: true, maxBucketSize: 64 }),
    );
  });

  it("prints each file of the pretty tree under its own folder, not under the top-level files", async () => {
    const root = await mkTmpDir("cg-agent-orient-pretty-tree-");
    await writeFile(root, "README.md", "# Project\n");
    await writeFile(root, "lib/util.ts", "export const util = 1;\n");
    await writeFile(root, "src/index.ts", "import { util } from '../lib/util';\nexport const value = util;\n");
    await writeFile(root, "src/deep/leaf.ts", "export const leaf = 1;\n");

    const response = await orientCodegraph({ root, budget: "medium" });
    const lines = formatAgentOrientation(response).split("\n");
    const treeStart = lines.indexOf("Tree") + 1;

    expect(lines.slice(treeStart, treeStart + 7)).toEqual([
      "- lib",
      "  - lib/util.ts",
      "- src",
      "  - src/deep",
      "    - src/deep/leaf.ts",
      "  - src/index.ts",
      "- README.md",
    ]);
    // The JSON tree keeps its order: the entries of one folder together.
    expect(response.tree.map((entry) => entry.path)).toEqual([
      "lib",
      "src",
      "README.md",
      "lib/util.ts",
      "src/deep",
      "src/index.ts",
      "src/deep/leaf.ts",
    ]);
  });
});
