import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { mkTmpDirSync } from "../helpers/filesystem.js";

const script = path.resolve("scripts/accuracy/compare-release/compare.mjs");
const dist = path.resolve(process.env.CODEGRAPH_COMPARE_TEST_DIST ?? "dist");

type Change = {
  phase: string;
  surface: string;
  cause: string;
  place: [string, number, number, ...string[]];
  before: { coverage?: string; sites?: [string, number, number][] } | null;
  after: { coverage?: string; sites?: [string, number, number][] } | null;
};

type Comparison = {
  projects: { differences: Change[]; edit: { cache: { hits: number } } }[];
  errors: { project: string; error: string }[];
};

function compare(next: string, projects = "mixed", baseline = dist) {
  const scratch = mkTmpDirSync("release-report-");
  const output = path.join(scratch, "report.json");
  const run = spawnSync(
    process.execPath,
    [script, next, "--old", baseline, "--projects", projects, "--corpora", scratch, "--json", output],
    {
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const report = fs.existsSync(output) ? (JSON.parse(fs.readFileSync(output, "utf8")) as Comparison) : undefined;
  return { run, report };
}

function mutatedBuild(overrides: Record<string, string> = {}) {
  const root = mkTmpDirSync("release-dist-");
  const patch: Record<string, string> = {
    "index.js": `
export async function goToDefinition(index, request, parsed) {
  if (request.file.endsWith('/panel.ts') && request.line === 8 && request.column === 10) {
    return { status: 'not_found', reason: 'removed known definition' };
  }
  return real.goToDefinition(index, request, parsed);
}
export async function findReferences(index, request, options) {
  const result = await real.findReferences(index, request, options);
  if (result.status !== 'ok') return result;
  const { localName } = request.def ?? {};
  if (localName === 'render') {
    return { ...result, references: result.references.filter(({ file, range }) =>
      !file.endsWith('/entry.js') || range.start.line !== 3) };
  }
  if (localName === '$primary') {
    return { ...result, references: result.references.filter(({ file }) => !file.endsWith('/theme.scss')) };
  }
  return result;
}
`,
    "agent.js": `
export async function previewRenameInSnapshot(snapshot, request) {
  const preview = await real.previewRenameInSnapshot(snapshot, request);
  return preview.target.localName === 'card' ? { ...preview, safe: true } : preview;
}
export function createAgentSession(options) {
  const session = real.createAgentSession(options);
  return { ...session, async loadProject(options) {
    const snapshot = await session.loadProject(options);
    const graph = snapshot.symbolGraph;
    return { ...snapshot, symbolGraph: { ...graph, edges: graph.edges.filter((edge) => edge.label !== 'calls') } };
  } };
}
`,
    "agent/file-view.js": `
export function buildFileGraphContext(snapshot, file) {
  const outline = real.buildFileGraphContext(snapshot, file);
  if (!outline) return outline;
  return { ...outline, symbols: outline.symbols.filter(({ name }) => name !== 'renderCard') };
}
`,
    "agent/handles.js": "",
    "indexer/build-cache.js": "",
    "indexer/parsed-cache.js": "",
    "languages/file-prep.js": "",
    ...overrides,
  };
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const built = path.join(root, "dist");
  for (const [file, text] of Object.entries(patch)) {
    const target = path.join(built, file);
    const upstream = JSON.stringify(pathToFileURL(path.join(dist, file)).href);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `import * as real from ${upstream};\nexport * from ${upstream};\n${text}`);
  }
  return built;
}

it("compares the edited fixture from disk and a fresh build", () => {
  const { run, report } = compare(dist);
  expect(run.status, run.stderr).toBe(0);
  expect(report?.projects[0]?.differences).toEqual([]);
  expect(report?.projects[0]?.edit.cache.hits).toBeGreaterThan(0);
});

it("names a lost definition, a lost complete-list site, an unsafe rename, an outline loss, a graph loss, and a lost stylesheet use", () => {
  const { run, report } = compare(mutatedBuild());
  expect(run.status, run.stderr).toBe(1);
  expect(report?.errors, run.stderr).toEqual([]);
  const changes = report?.projects[0]?.differences.filter(({ phase }) => phase === "before") ?? [];
  expect(changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ surface: "goto", place: ["panel.ts", 8, 10, "renderCard"] }),
      expect.objectContaining({ surface: "outline", place: ["panel.ts", 3, 1, "renderCard", "function"] }),
      expect.objectContaining({ surface: "graph.edge.calls", after: null }),
      expect.objectContaining({ surface: "rename", cause: "unsafe -> safe" }),
    ]),
  );
  for (const [file, use, line] of [
    ["panel.ts", "entry.js", 3],
    ["_colors.scss", "theme.scss", 2],
  ] as const) {
    const change = changes.find(
      ({ surface, place }) => surface === "refs" && place[0] === file && (file !== "panel.ts" || place[3] === "render"),
    );
    expect(change?.cause).toBe("reference sites lost while list claims complete");
    expect(change?.before?.sites).toContainEqual(expect.arrayContaining([use, line]));
    expect(change?.after?.coverage).toBe("complete");
    expect(change?.after?.sites).not.toContainEqual(expect.arrayContaining([use, line]));
  }
  expect(changes).not.toContainEqual(
    expect.objectContaining({ surface: "outline", place: ["panel.ts", 7, 1, "render", "function"] }),
  );
});

it("fails instead of treating missing inputs as empty projects", () => {
  const missing = path.join(mkTmpDirSync("release-missing-"), "dist");
  const absentDist = compare(dist, "mixed", missing);
  expect(absentDist.run.status).toBe(1);
  expect(absentDist.run.stderr).toContain("index.js is missing");
  const absentCorpus = compare(dist, "gin");
  expect(absentCorpus.run.status).toBe(1);
  expect(absentCorpus.report?.errors[0]?.project).toBe("gin");
});

it.each([
  ["empty name inventory", { "index.js": "export function supportForFile() {}" }, "No names to compare"],
  [
    "unexpected command failure",
    { "agent.js": 'export function previewRenameInSnapshot() { throw new TypeError("broken rename query"); }' },
    "broken rename query",
  ],
] as const)("reports %s instead of accepting an empty answer", (_case, overrides, message) => {
  const { run, report } = compare(mutatedBuild(overrides));
  expect(run.status, run.stderr).toBe(1);
  expect(report?.errors[0]?.error).toContain(message);
  expect(report?.projects).toEqual([]);
});
