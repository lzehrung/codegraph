import fsp from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RenamePreviewResponse } from "../src/agent/rename-preview.js";
import type { CompactFileProjection, CompactSymbolProjection } from "../src/cli/graph.js";
import type {
  BuildReport,
  FindReferencesResult,
  GoToResult,
  GraphDeltaReport,
  Reference,
} from "../src/indexer/types.js";
import { captureCli, runCliOrThrow } from "./helpers/cli.js";
import { decompactFileGraph } from "./helpers/compact-graph.js";
import { RUST_ENGINE } from "./helpers/engine.js";
import { createTempRootRegistry, normalizeTestPath } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const roots = createTempRootRegistry();
const stableMtime = new Date("2024-01-01T00:00:00Z");
const lib = "src/lib.ts";
const alt = "src/alt.ts";
const use = "src/use.ts";
const useSites = [`${use}:1:10`, `${use}:2:22`];

afterEach(async () => await roots.cleanup());

async function createProject(root: string): Promise<void> {
  await fsp.mkdir(path.join(root, "src"));
  await fsp.writeFile(path.join(root, lib), "export function target(a: number): number { return a + 1; }\n");
  await fsp.writeFile(path.join(root, alt), "export function target(a: number): number { return a + 2; }\n");
  const importer = path.join(root, use);
  await fsp.writeFile(importer, "import { target } from './lib';\nexport const value = target(1);\n");
  await fsp.utimes(importer, stableMtime, stableMtime);
}

async function redirectImport(root: string): Promise<void> {
  const importer = path.join(root, use);
  const before = await fsp.stat(importer);
  await fsp.writeFile(importer, "import { target } from './alt';\nexport const value = target(1);\n");
  await fsp.utimes(importer, stableMtime, stableMtime);
  expect(await fsp.stat(importer)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
}

function commitProject(root: string): void {
  runGit(root, ["init"]);
  runGit(root, ["config", "core.autocrlf", "false"]);
  // Hide the edit with ordinary Git stat matching, not with an assume-unchanged entry that the indexer rehashes.
  runGit(root, ["config", "core.trustctime", "false"]);
  runGit(root, ["config", "core.checkStat", "minimal"]);
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-m", "initial"]);
}

async function createIndexedGitProjectWithHiddenEdit(): Promise<string> {
  const root = await fsp.realpath(await roots.create("codegraph-cli-verify-cache-"));
  await createProject(root);
  commitProject(root);
  await runCliOrThrow(["index", "--root", root]);
  await redirectImport(root);
  expect(runGit(root, ["diff", "--name-only", "HEAD"])).toBe("");
  return root;
}

async function readCliJson<T>(root: string, args: string[]): Promise<T> {
  return JSON.parse((await runCliOrThrow([...args, "--root", root, "--json"])).stdout) as T;
}

function fixturePath(root: string, file: string): string {
  return normalizeTestPath(path.isAbsolute(file) ? path.relative(root, file) : file);
}

function fixtureSite(root: string, { file, range: { start } }: Pick<Reference, "file" | "range">): string {
  return `${fixturePath(root, file)}:${start.line}:${start.column}`;
}

async function buildWithReport(root: string, command: "index" | "inspect") {
  const reportFile = path.join(root, ".codegraph", "report.json");
  const { stdout } = await runCliOrThrow([command, "--root", root, "--json", "--report-file", reportFile]);
  const report = JSON.parse(await fsp.readFile(reportFile, "utf8")) as { index?: BuildReport };
  return { stdout, parsed: report.index?.files?.parsed };
}

type Hotspot = { file: string; fanIn: number };

function destinations(root: string, output: Hotspot[] | { hotspots: Hotspot[] }): string[] {
  const hotspots = Array.isArray(output) ? output : output.hotspots;
  return hotspots.filter((item) => item.fanIn).map((item) => fixturePath(root, item.file));
}

it("reuses a non-Git index when alternating index and inspect", async () => {
  const root = await roots.create("codegraph-cli-cache-reuse-");
  await createProject(root);
  expect((await buildWithReport(root, "index")).parsed).toBe(3);
  const inspect = await buildWithReport(root, "inspect");
  const index = await buildWithReport(root, "index");
  expect([inspect.parsed, index.parsed]).toEqual([0, 0]);
});

it.each(["index", "inspect"] as const)(
  "checks content outside Git when %s first sees a hidden edit",
  async (command) => {
    const root = await roots.create("codegraph-cli-cache-content-");
    await createProject(root);
    expect((await buildWithReport(root, "index")).parsed).toBe(3);
    await redirectImport(root);

    const first = await buildWithReport(root, command);
    const second = await buildWithReport(root, command === "index" ? "inspect" : "index");
    const inspect = command === "inspect" ? first : second;
    expect(destinations(root, JSON.parse(inspect.stdout) as { hotspots: Hotspot[] })).toEqual([alt]);
    expect([first.parsed, second.parsed]).toEqual([1, 0]);
  },
);

it.each([
  ["inspect", "--cache-verify"],
  ["hotspots", "--cache-verify"],
  ["inspect", "--cache-strict"],
  ["hotspots", "--cache-strict"],
])("%s %s detects a same-size edit that kept its mtime", async (command, flag) => {
  const root = await createIndexedGitProjectWithHiddenEdit();
  const args = [command];
  const query = async (flags: string[]) =>
    destinations(root, await readCliJson<Hotspot[] | { hotspots: Hotspot[] }>(root, [...args, ...flags]));
  expect(await query([])).toEqual([lib]);
  expect(await query([flag])).toEqual([alt]);
});

it("goto --cache-verify follows the edited import", async () => {
  const root = await createIndexedGitProjectWithHiddenEdit();
  const definition = async (flags: string[]) => {
    const result = await readCliJson<Extract<GoToResult, { status: "ok" }>>(root, ["goto", `${use}:2:22`, ...flags]);
    return fixtureSite(root, result.definition);
  };

  expect(await definition([])).toBe(`${lib}:1:17`);
  expect(await definition(["--cache-verify"])).toBe(`${alt}:1:17`);
});

it("refs --cache-verify moves the use sites and preserves complete coverage", async () => {
  const root = await createIndexedGitProjectWithHiddenEdit();
  const references = async (file: string, flags: string[]) => {
    const result = await readCliJson<Extract<FindReferencesResult, { status: "ok" }>>(root, [
      "refs",
      `${file}::target`,
      ...flags,
    ]);
    expect(result.referenceCoverage.state).toBe("complete");
    return result.references.map((site) => fixtureSite(root, site)).sort();
  };

  expect(await references(lib, [])).toEqual([`${lib}:1:17`, ...useSites]);
  expect(await references(lib, ["--cache-verify"])).toEqual([`${lib}:1:17`]);
  expect(await references(alt, ["--cache-verify"])).toEqual([`${alt}:1:17`, ...useSites]);
});

it("rename-preview --cache-verify edits only the sites bound to the selected declaration", async () => {
  const root = await createIndexedGitProjectWithHiddenEdit();
  const preview = (file: string, flags: string[]) =>
    readCliJson<RenamePreviewResponse>(root, ["rename-preview", `${file}::target`, "renamed", ...flags]);
  const edits = async (file: string, flags: string[]) => {
    const result = await preview(file, flags);
    expect(result.safe).toBe(true);
    return result.edits.map((edit) => fixtureSite(root, edit)).sort();
  };

  if (RUST_ENGINE) {
    const stale = await preview(lib, []);
    expect(stale.safe).toBe(false);
    expect(stale.edits.map((edit) => fixtureSite(root, edit))).toEqual([`${lib}:1:17`]);
    expect(stale.unsafeSites).toContainEqual(
      expect.objectContaining({
        location: expect.objectContaining({ file: use }),
        provenance: expect.objectContaining({ reason: "File changed after indexing." }),
      }),
    );
  } else {
    expect(await edits(lib, [])).toEqual([`${lib}:1:17`, ...useSites]);
  }
  expect(await edits(lib, ["--cache-verify"])).toEqual([`${lib}:1:17`]);
  expect(await edits(alt, ["--cache-verify"])).toEqual([`${alt}:1:17`, ...useSites]);
});

it("graph prints the same without a cache, into a new one, and from an old one", async () => {
  const root = await roots.create("codegraph-cli-graph-cache-");
  await createProject(root);
  const graph = async (...flags: string[]) =>
    (await runCliOrThrow(["graph", "--root", root, "--json", ...flags])).stdout;
  const targets = (json: string) =>
    decompactFileGraph(JSON.parse(json) as CompactFileProjection).edges.map((edge) =>
      edge.to.type === "file" ? fixturePath(root, edge.to.path) : edge.to.name,
    );
  const first = await graph("--cache", "off");
  expect(targets(first)).toEqual([lib]);
  expect([await graph(), await graph()]).toEqual([first, first]);
  await redirectImport(root);
  const edited = await graph("--cache", "off");
  expect(targets(edited)).toEqual([alt]);
  expect([await graph(), await graph("--cache-strict")]).toEqual([edited, edited]);
});

it.each(["--symbols", "--symbols-detailed"])(
  "graph %s --cache-verify updates the file and symbol edges",
  async (mode) => {
    const root = await createIndexedGitProjectWithHiddenEdit();
    const graphs = async (flags: string[]) => {
      const graph = await readCliJson<CompactFileProjection & CompactSymbolProjection>(root, ["graph", mode, ...flags]);
      const fileTargets = decompactFileGraph(graph).edges.flatMap((edge) =>
        fixturePath(root, edge.from) === use && edge.to.type === "file" ? [fixturePath(root, edge.to.path)] : [],
      );
      const symbolTargets = graph.symbolEdges.flatMap((edge) => {
        const from = graph.symbols[edge.from]!;
        const to = graph.symbols[edge.to]!;
        if (from.kind !== "import" || from.name !== "target") return [];
        if (to.kind !== "function" || to.name !== "target") return [];
        if (fixturePath(root, graph.files[from.file]!) !== use) return [];
        return [fixturePath(root, graph.files[to.file]!)];
      });
      return { fileTargets, symbolTargets };
    };

    expect((await graphs([])).symbolTargets).toEqual([lib]);
    expect(await graphs(["--cache-verify"])).toEqual({ fileTargets: [alt], symbolTargets: [alt] });
  },
);

it("graph-delta --cache disk --cache-verify reports the moved edge", async () => {
  const root = await createIndexedGitProjectWithHiddenEdit();
  const delta = await readCliJson<GraphDeltaReport>(root, ["graph-delta", "--cache", "disk", "--cache-verify"]);
  expect(delta).toMatchObject({
    added: [{ from: use, to: { type: "file", path: alt }, raw: "./alt" }],
    removed: [{ from: use, to: { type: "file", path: lib }, raw: "./lib" }],
  });
  expect(delta.requiresFullGraph).toBeUndefined();
});

describe("cache flag usage errors", () => {
  const usageRoots = createTempRootRegistry();
  let root: string;
  const cache = ["--cache", "disk"];
  const directory = ["--cache-dir", ".codegraph/custom-cache"];
  const strict = ["--cache-strict"];
  const verify = ["--cache-verify"];

  beforeAll(async () => {
    root = await usageRoots.create("codegraph-cli-cache-usage-");
    await createProject(root);
    commitProject(root);
  });
  afterAll(async () => await usageRoots.cleanup());

  const modes = [
    {
      args: ["drift"],
      flags: [cache, directory, strict, verify],
      message: (flag: string) => `Unknown option for drift: ${flag}`,
    },
    {
      args: ["cycles", "src"],
      flags: [cache, directory, strict, verify],
      message: (flag: string) => `${flag} for cycles is not supported with positional scan roots.`,
    },
    {
      args: ["file", use],
      flags: [cache, directory, strict, verify],
      message: (flag: string) => `${flag} for file requires --include-graph-context.`,
    },
    {
      args: ["search", "use", "--mode", "path"],
      flags: [cache, verify],
      message: (flag: string) => `${flag} for search --mode path requires --from.`,
    },
    {
      args: ["graph-delta"],
      flags: [verify],
      message: () => "--cache-verify for graph-delta requires --cache disk.",
    },
  ];

  it.each(
    modes.flatMap(({ args, flags, message }) =>
      flags.map((flagArgs) => ({
        args,
        flagArgs,
        label: `${args.join(" ")} ${flagArgs[0]}`,
        expected: message(flagArgs[0]!),
      })),
    ),
  )("rejects $label", async ({ args, flagArgs, expected }) => {
    const result = await captureCli([...args, ...flagArgs, "--root", root]);
    expect(result).toEqual({ exitCode: 2, stdout: "", stderr: `${expected}\n` });
  });
});
