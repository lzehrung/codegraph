import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { compareAnswers, groupDifferences } from "../../scripts/accuracy/compare-release/report.mjs";
import { loadReviews } from "../../scripts/accuracy/compare-release/reviews.mjs";
import { mkTmpDirSync } from "../helpers/filesystem.js";

const script = path.resolve("scripts/accuracy/compare-release/compare.mjs");
const dist = path.resolve(process.env.CODEGRAPH_COMPARE_TEST_DIST ?? "dist");

type Change = {
  phase: string;
  surface: string;
  cause: string;
  place: [string, number, number, ...string[]];
  previousPlace?: [string, number, number, ...string[]];
  before: { coverage?: string; sites?: [string, number, number][] } | null;
  after: { coverage?: string; sites?: [string, number, number][] } | null;
};

type Comparison = {
  projects: {
    differences: Change[];
    alsoInOld: Change[];
    edit: { cache: { hits: number } };
    groups: { phase: string; surface: string; cause: string; examples: Change[] }[];
  }[];
  errors: { project: string; error: string }[];
};

function compare(next: string, projects = "mixed", baseline = dist) {
  const scratch = mkTmpDirSync("release-report-");
  const output = path.join(scratch, "report.json");
  const ledger = path.join(scratch, "reviewed.json");
  fs.writeFileSync(ledger, "[]\n");
  const entry = path.join(scratch, "run.mjs");
  fs.writeFileSync(
    entry,
    `import { runComparison } from ${JSON.stringify(pathToFileURL(script).href)};
await runComparison(process.argv.slice(2), ${JSON.stringify(ledger)});\n`,
  );
  const run = spawnSync(
    process.execPath,
    [entry, next, "--old", baseline, "--projects", projects, "--corpora", scratch, "--json", output],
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
    const use = result.references.find(({ file, range }) =>
      file.endsWith('/entry.js') && range.start.line === 3);
    if (!use) return result;
    const { start, end } = use.range;
    return { ...result, references: result.references.map((ref) => ref === use ?
      { ...use, range: { start: { ...start, line: 2 }, end: { ...end, line: 2 } } } : ref) };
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
  const symbols = outline.symbols.filter(({ name }) => name !== 'renderCard')
    .map((item) => item.name === 'render' ? { ...item, kind: 'interface' } : item);
  if (file.endsWith('/panel.ts')) for (let i = 0; i < 4; i++) {
    symbols.push({ name: 'newOutlineEntry' + i, line: 1, kind: 'variable' });
  }
  return { ...outline, symbols };
}
`,
    "agent/handles.js": "",
    "indexer/build-cache.js": "",
    "indexer/parsed-cache.js": "",
    "languages/file-prep.js": "",
    ...overrides,
  };
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","version":"0.0.1"}');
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
  expect(changes.filter(({ surface, place }) => surface === "outline" && place[3] === "render")).toEqual([
    expect.objectContaining({
      cause: "declaration kind changed",
      place: ["panel.ts", 7, 1, "render", "interface"],
      previousPlace: ["panel.ts", 7, 1, "render", "function"],
    }),
  ]);
  const groups = run.stdout.split(/\r?\n/).filter((line) => /^mixed (?:before|after|agreement) /.test(line));
  expect(groups[0]).toContain("unsafe -> safe");
  expect(groups.findIndex((line) => line.includes("sites lost while list claims complete"))).toBeLessThan(
    groups.findIndex((line) => line.includes("goto no longer resolves")),
  );
  expect(groups.at(-1)).toContain("new answer");
  expect(run.stdout).toMatch(/lost: entry.js:3:\d+ \| gained: entry.js:2:\d+/);
  const gain = report?.projects[0]?.groups.find(
    ({ phase, surface, cause }) => phase === "before" && surface === "outline" && cause === "new answer",
  );
  expect(gain?.examples.map((change) => change.place[3])).toEqual([
    "newOutlineEntry0",
    "newOutlineEntry1",
    "newOutlineEntry2",
  ]);
});

it("reviews lost imports together without hiding a gain, a call, or a changed destination", () => {
  const edge = (name: string, from: string, to: string, line = 1) => [
    `graph.edge.${name}`,
    ["main.rb", line, 1],
    { label: name, from: `main.rb::${from}`, to: `api.rb::${to}` },
  ];
  const rows = (outputs: unknown[][]) => ({ goto: [], refs: [], queries: [], outputs });
  const changes = (to: string) => {
    const before = rows([
      edge("read", "Api::import", "read::1"),
      edge("read", "Reader::import", to),
      edge("calls", "calls::import:function", "calls::2"),
      edge("calls", "start::3", "run::4", 2),
    ]);
    const after = rows([edge("write", "Api::import", "write::5")]);
    const differences: Change[] = [];
    compareAnswers("before", before, after, { gained: 0, changed: 0, lost: 0, same: 0 }, differences);
    return { project: "app", differences };
  };
  const report = changes("read::6");
  const groups = groupDifferences(report, []);
  const lost = groups.find(
    (group) => group.surface === "graph.edge.import" && group.cause === "answer no longer returned",
  );
  expect(lost).toMatchObject({ count: 2, unreviewed: 2 });
  expect(groups).toContainEqual(
    expect.objectContaining({ surface: "graph.edge.import", cause: "new answer", count: 1 }),
  );
  expect(groups).toContainEqual(expect.objectContaining({ surface: "graph.edge.calls", unreviewed: 1 }));
  const open = (to: string) => groupDifferences(changes(to), [{ ...lost }]).filter((group) => group.unreviewed);
  expect(open("read::6").map((group) => group.surface)).toEqual(["graph.edge.calls"]);
  expect(open("read::9")).toContainEqual(expect.objectContaining({ surface: "graph.edge.import", unreviewed: 2 }));
});

it("applies the example only to its exact version pair and can remove it without touching current reviews", () => {
  const filename = path.join(mkTmpDirSync("release-reviews-"), "reviewed.json");
  const example = fs.readFileSync(path.resolve("tests/accuracy/compare-release/review-example.json"), "utf8");
  fs.writeFileSync(filename, example);
  const { report } = compare(mutatedBuild());
  const differences = report?.projects[0]?.differences ?? [];
  const active = loadReviews(filename, { old: "0.0.0", new: "0.0.1" });
  const applied = groupDifferences({ project: "mixed", differences: structuredClone(differences) }, active.active);
  const phase = applied.find((group) => group.phase === "before" && group.cause === "declaration kind changed");
  expect(phase?.unreviewed).toBe(0);

  const rollover = loadReviews(filename, { old: "0.0.1", new: "0.0.2" });
  const unapplied = groupDifferences({ project: "mixed", differences }, rollover.active);
  expect(
    unapplied.find((group) => group.phase === "before" && group.cause === "declaration kind changed")?.unreviewed,
  ).toBe(1);
  expect(rollover.previous).toEqual(JSON.parse(example));
  expect(fs.readFileSync(filename, "utf8")).toBe(example);
  const [record] = rollover.previous;
  const current = { ...record, oldVersion: "0.0.1", newVersion: "0.0.2" };
  fs.writeFileSync(filename, JSON.stringify([record, current]));
  expect(loadReviews(filename, { old: "0.0.1", new: "0.0.2" }, true).previous).toEqual([record]);
  expect(JSON.parse(fs.readFileSync(filename, "utf8"))).toEqual([current]);
});

it.each([
  { name: "fails for a new disagreement", expected: 1 },
  { name: "allows a disagreement at the same site in both builds", expected: 0 },
])("$name", ({ expected }) => {
  const broken = mutatedBuild({
    "index.js": `
export async function findReferences(index, request, options) {
  const result = await real.findReferences(index, request, options);
  if (result.status !== 'ok' || request.def?.localName !== 'render') return result;
  return { ...result, references: result.references.filter(({ file, range }) =>
    !file.endsWith('/entry.js') || range.start.line !== 3) };
}
`,
    "agent.js": "",
    "agent/file-view.js": "",
  });
  const { run, report } = compare(broken, "mixed", expected ? dist : broken);
  expect(run.status, run.stderr).toBe(expected);
  expect(report?.errors).toEqual([]);
  const project = report?.projects[0];
  const issue = expect.objectContaining({
    phase: "agreement",
    surface: "goto/refs",
    cause: "goto use missing from complete list",
    place: expect.arrayContaining(["entry.js", 3, "render"]),
  });
  if (expected) {
    expect(project?.differences).toContainEqual(issue);
    expect(project?.alsoInOld).toEqual([]);
  } else {
    expect(project?.differences).toEqual([]);
    expect(project?.alsoInOld).toContainEqual(issue);
    expect(run.stdout).toMatch(/Agreement findings also in 0\.0\.1: \d+/);
  }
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
