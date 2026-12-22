import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  displayCommand,
  excerpt,
  headLines,
  keepBlocks,
  keepItems,
  keepLines,
  renderJson,
} from "../scripts/docs/doc-examples-format.mjs";
import { copyCommittedTree, spawnExampleNode } from "../scripts/docs/doc-examples-runtime.mjs";
import { createPool, createTour, TOUR_FIXTURE } from "../scripts/docs/tour-project.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const roots = createTempRootRegistry();
afterEach(() => {
  vi.unstubAllEnvs();
  return roots.cleanup();
});

function write(root: string, relative: string, text: string) {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function listFiles(directory: string, prefix = ""): string[] {
  return fs
    .readdirSync(path.join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? listFiles(directory, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    )
    .sort();
}

it("marks every omitted run of lines, including at either end, with one ellipsis line", () => {
  const text = "a\nb\nc\nd\ne\nf";
  expect(keepLines(text, (line: string) => line === "c" || line === "d")).toBe("...\nc\nd\n...");
  expect(keepLines(text, (line: string) => line !== "c")).toBe("a\nb\n...\nd\ne\nf");
  expect(keepLines(`${text}\r\n`, () => true)).toBe(text);
  expect(keepBlocks("one\n\ntwo\n\nthree", (block: string) => block !== "two")).toBe("one\n\n...\n\nthree");
  expect(headLines("a\nb\nc", 2)).toBe("a\nb\n...");
  expect(headLines("a\nb", 2)).toBe("a\nb");
});

it("shows a command as a reader types it, quoting only what a shell would split or expand", () => {
  expect(displayCommand(["search", "price with tax", "--limit", "3"])).toBe(
    'codegraph search "price with tax" --limit 3',
  );
  expect(displayCommand(["refs", "symbol:src%2Fa.ts:f:3:17", "--json"])).toBe(
    "codegraph refs symbol:src%2Fa.ts:f:3:17 --json",
  );
  expect(displayCommand(["grep", "a$b", "it's", "it's $x"])).toBe(`codegraph grep 'a$b' "it's" 'it'\\''s $x'`);
});

it("keeps the named parts of a JSON value, marks each cut, and fails when the output drifts", () => {
  const value = {
    status: "ok",
    references: [
      {
        file: "src/a.ts",
        range: { start: { line: 1, column: 2, index: 3 }, end: { line: 1, column: 5, index: 6 } },
        via: 1,
      },
      {
        file: "src/b.ts",
        range: { start: { line: 4, column: 5, index: 9 }, end: { line: 4, column: 8, index: 12 } },
        importBinding: "imported",
      },
    ],
    extra: true,
  };
  const shape = { references: { file: true, range: { start: { line: true, column: true } }, "importBinding?": true } };
  expect(renderJson(excerpt(value, shape, { quiet: ["references"] }))).toBe(
    [
      "{",
      "  // ...",
      '  "references": [',
      '    { "file": "src/a.ts", "range": { "start": { "line": 1, "column": 2 } } },',
      '    { "file": "src/b.ts", "range": { "start": { "line": 4, "column": 5 } }, "importBinding": "imported" }',
      "  ]",
      "  // ...",
      "}",
    ].join("\n"),
  );
  // Without `quiet`, each item shows where fields were cut.
  expect(renderJson(excerpt({ item: { keep: 1, drop: 2 } }, { item: { keep: true } }))).toBe(
    ["{", '  "item": {', '    "keep": 1', "    // ...", "  }", "}"].join("\n"),
  );
  expect(() => excerpt({ a: 1 }, { b: true })).toThrow("Excerpt key b is not in the value.");
  expect(excerpt({ a: 1 }, { "b?": true })).toEqual({ cut0: expect.anything() });
});

it("keeps long strings whole and marks the items a filter drops", () => {
  const text = "x".repeat(200);
  expect(renderJson({ text })).toBe(`{\n  "text": "${text}"\n}`);
  expect(renderJson(keepItems([1, 2, 3, 4], (item: number) => item === 2 || item === 3))).toBe(
    "[\n  // ...\n  2,\n  3\n  // ...\n]",
  );
});

it("copies a committed fixture directory without staged, modified, or untracked content", async () => {
  const repository = await roots.create("codegraph-doc-tree-");
  const scratch = await roots.create("codegraph-doc-tree-copy-");
  const directory = "tests/fixtures/tour";
  write(repository, `${directory}/src/a.ts`, "export const a = 1;\n");
  write(repository, `${directory}/README.md`, "# Tour\n");
  write(repository, "tests/fixtures/other/b.ts", "export const b = 2;\n");
  runGit(repository, ["init", "--template="]);
  runGit(repository, ["add", "."]);
  runGit(repository, ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${scratch}`, "commit", "-m", "Fixture"]);
  write(repository, `${directory}/src/a.ts`, "export const a = 'working tree';\n");
  write(repository, `${directory}/src/staged.ts`, "export const staged = 1;\n");
  runGit(repository, ["add", `${directory}/src/staged.ts`]);
  write(repository, `${directory}/src/untracked.ts`, "export const untracked = 1;\n");

  const destination = path.join(scratch, "copy");
  copyCommittedTree(repository, scratch, directory, destination);
  expect(listFiles(destination)).toEqual(["README.md", "src/a.ts"]);
  expect(fs.readFileSync(path.join(destination, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
  expect(() =>
    copyCommittedTree(repository, scratch, "tests/fixtures/missing", path.join(scratch, "missing")),
  ).toThrow();
  expect(() => copyCommittedTree(repository, scratch, "src", path.join(scratch, "outside"))).toThrow();
  expect(fs.existsSync(path.join(scratch, "missing"))).toBe(false);
  expect(fs.existsSync(path.join(scratch, "outside"))).toBe(false);
});

it("runs an asynchronous example child with the example environment and drops its stderr", async () => {
  const scratch = fs.realpathSync(await roots.create("codegraph-doc-async-"));
  vi.stubEnv("CODEGRAPH_TEST_PLANTED_PRIVATE", "unpublished-from-parent");
  const child = `
    console.error("private diagnostics");
    console.log(JSON.stringify({ cwd: process.cwd(), planted: process.env.CODEGRAPH_TEST_PLANTED_PRIVATE ?? null }));
    process.exitCode = 3;
  `;
  const result = await spawnExampleNode(["-e", child], scratch);
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout)).toEqual({ cwd: scratch, planted: null });
  expect(JSON.stringify(result)).not.toContain("private diagnostics");
});

it("starts a waiting task only when a running one finishes and returns every result", async () => {
  const pool = createPool(2);
  const started: number[] = [];
  const gates = [1, 2, 3].map(() => Promise.withResolvers<void>());
  const results = [1, 2, 3].map((number, index) =>
    pool(async () => {
      started.push(number);
      await gates[index]!.promise;
      return number * 2;
    }),
  );
  await vi.waitFor(() => expect(started).toEqual([1, 2]));
  gates[0]!.resolve();
  await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));
  gates[1]!.resolve();
  gates[2]!.resolve();
  expect(await Promise.all(results)).toEqual([2, 4, 6]);
});

it("builds each sample-project state from the committed files with exact edits and one fixed commit", async () => {
  const scratch = await roots.create("codegraph-doc-tour-");
  const tour = createTour({ root: repositoryRoot, scratch });
  const current = (name: string, file: string) =>
    fs.readFileSync(path.join(tour.state(name), ...file.split("/")), "utf8");
  const committed = (file: string) => runGit(repositoryRoot, ["show", `HEAD:${TOUR_FIXTURE}/${file}`]);

  expect(current("pristine", "src/pricing.ts").trimEnd()).toBe(committed("src/pricing.ts"));
  expect(current("signature", "src/pricing.ts")).toContain("priceWithTax(net: number, rate: number, discount: number)");
  expect(current("signature", "src/order-service.ts").trimEnd()).toBe(committed("src/order-service.ts"));
  expect(current("service-updated", "src/order-service.ts")).toContain("priceWithTax(net, TAX_RATE, 0)");
  expect(current("service-updated", "src/invoice.ts").trimEnd()).toBe(committed("src/invoice.ts"));
  expect(current("done", "src/invoice.ts")).toContain("priceWithTax(line.unitPrice * line.quantity, TAX_RATE, 0)");
  expect(() => tour.state("missing")).toThrow("Unknown tour state missing.");

  const diff = tour.diff("done");
  expect(diff.split("\n").filter((line: string) => line.startsWith("--- "))).toEqual([
    "--- a/src/invoice.ts",
    "--- a/src/order-service.ts",
    "--- a/src/pricing.ts",
  ]);
  expect(diff).not.toMatch(/^(?:diff --git|index) /mu);
  expect(tour.diff("done", ["src/invoice.ts"])).not.toContain("src/pricing.ts");
  expect(runGit(tour.state("done"), ["log", "--format=%an %ae %aI"])).toBe(
    "Tour Author tour@example.invalid 2024-01-02T03:04:05Z",
  );
});

it("shows every documentation program on a docs page exactly as the generator runs it", () => {
  const programDirectory = path.join(repositoryRoot, "tests", "fixtures", "doc-programs");
  const docsDirectory = path.join(repositoryRoot, "docs");
  const pages = fs
    .readdirSync(docsDirectory)
    .filter((name) => name.endsWith(".md"))
    .map((name) => ({ name, text: fs.readFileSync(path.join(docsDirectory, name), "utf8") }));
  const programs = fs.readdirSync(programDirectory);
  expect(programs.length).toBeGreaterThan(0);
  for (const program of programs) {
    const source = fs.readFileSync(path.join(programDirectory, program), "utf8").trimEnd();
    const shown = pages.filter(({ text }) => text.includes(`\`\`\`ts\n${source}\n\`\`\`\n`));
    expect(
      shown.map(({ name }) => name),
      `${program} must appear as a ts fence on exactly one page`,
    ).toHaveLength(1);
  }
});
