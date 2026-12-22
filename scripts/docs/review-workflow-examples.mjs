import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runAnswerLedger } from "../answer-ledger.mjs";
import { generateAnswerSnapshots, loadAnswerApi } from "../answer-snapshot-lib.mjs";
import { ledgerCacheProblem } from "../review-evidence-cache.mjs";
import { normalizeExample } from "./doc-examples-lib.mjs";

const FIXTURE = "tests/edge-corpus/typescript/reexports-clean";
const NAME = "reexports-clean";
const PAGE = "docs/review-workflows.md";
const json = (value) => JSON.stringify(value, null, 2);

async function fixtureSnapshots(root, scratch) {
  const api = await loadAnswerApi(path.join(root, "dist"));
  const base = path.join(scratch, "base-project");
  const head = path.join(scratch, "head-project");
  fs.cpSync(path.join(root, FIXTURE), base, { recursive: true });
  fs.cpSync(base, head, { recursive: true });
  const file = path.join(head, "facade.ts");
  const before = fs.readFileSync(file, "utf8");
  const after = before.replace('export * from "./source";', 'export { original as renamed } from "./source";');
  if (before === after) throw new Error("The fixture no longer has the expected star re-export.");
  fs.writeFileSync(file, after);

  const context = ["source.ts", "consumer.ts"].flatMap((name) => [
    `  // ${name}`,
    ...fs
      .readFileSync(path.join(base, name), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => `  ${line}`),
  ]);
  const source = [
    ...context,
    "  // facade.ts",
    ...before
      .trimEnd()
      .split("\n")
      .map((line) => `- ${line}`),
    ...after
      .trimEnd()
      .split("\n")
      .map((line) => `+ ${line}`),
  ].join("\n");

  async function snapshot(side, directory) {
    const fixture = { name: NAME, description: FIXTURE, projects: [{ directory, prefix: "", label: FIXTURE }] };
    const filename = `${NAME}.txt`;
    const records = await generateAnswerSnapshots(api, [fixture]);
    const answers = path.join(scratch, `${side}-answers`);
    fs.mkdirSync(answers);
    fs.writeFileSync(path.join(answers, filename), records.get(filename));
    return { fixture, answers };
  }

  return { source, base: await snapshot("base", base), head: await snapshot("head", head) };
}

function captureReview(root, scratch, { base, head }) {
  const filename = `${NAME}.txt`;
  const plan = path.join(scratch, "review-example.json");
  fs.writeFileSync(
    plan,
    json({ name: NAME, base: path.join(base.answers, filename), head: path.join(head.answers, filename) }),
  );
  // Use just the example scenario from the existing fake-adapter harness, not the workflow suite.
  execFileSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "tests/codegraph-pre-merge.test.ts",
      "--maxWorkers=1",
      "--pool=threads",
      "-t",
      "reports blockers and work that needs acceptance separately",
    ],
    {
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        CODEGRAPH_REVIEW_EXAMPLE_PLAN: plan,
        CODEGRAPH_TEST_WORKFLOW_DIR: path.join(root, ".odw", "workflows"),
      },
    },
  );
  return JSON.parse(fs.readFileSync(`${plan}.out.json`, "utf8"));
}

async function ledgerExcerpt(root, scratch, { base, head }) {
  const dist = path.join(root, "dist");
  const out = path.join(scratch, "ledger");
  const ledger = await runAnswerLedger(
    [
      "--base-dist",
      dist,
      "--head-dist",
      dist,
      "--base-answers",
      base.answers,
      "--head-answers",
      head.answers,
      "--out",
      out,
    ],
    [base.fixture],
  );
  const problem = ledgerCacheProblem(ledger);
  if (problem) throw new Error(problem);
  const row = ledger.targets.find(
    ({ target }) => target.file === "consumer.ts" && target.line === 2 && !target.declaration,
  );
  if (!row?.classification) throw new Error("The ledger did not classify the changed use in consumer.ts.");
  return json({
    target: row.target,
    selection: row.selection,
    baseGoto: row.base.goto.status,
    headGoto: row.head.goto.status,
    classification: row.classification,
  });
}

export function reviewExamples({ root, scratch }) {
  let snapshots;
  let review;
  const prepare = () => (snapshots ??= fixtureSnapshots(root, scratch));
  const runReview = async () => (review ??= captureReview(root, scratch, await prepare()));
  return [
    {
      id: "review-args",
      language: "json",
      async run() {
        const { args, root: harnessRoot } = await runReview();
        return normalizeExample(json(args), { tempRoot: harnessRoot }).replaceAll("<tmp>", "/example");
      },
    },
    { id: "review-goals", language: "json", run: async () => json((await runReview()).goals) },
    { id: "review-fixture", language: "diff", run: async () => (await prepare()).source },
    {
      id: "review-snapshot-diff",
      language: "diff",
      async run() {
        const { snapshotDiff } = await runReview();
        return snapshotDiff
          .split("\n")
          .filter((line) => line.startsWith("### ") || /^[+-] goto consumer\.ts:\d+:\d+ "original" -> /.test(line))
          .map((line) => line.replace(/ (?:via|prov)=.*/u, ""))
          .join("\n");
      },
    },
    { id: "review-ledger", language: "json", run: async () => ledgerExcerpt(root, scratch, await prepare()) },
    { id: "review-result", language: "json", run: async () => json((await runReview()).result) },
    {
      id: "review-report",
      language: "text",
      async run() {
        const { report } = await runReview();
        return report
          .split("\n")
          .filter((line) =>
            /^(?:# Codegraph|Verification:|- (?:Range|Outcome|Answers):|- (?:BLOCKER|NEEDS ACCEPTANCE) )/u.test(line),
          )
          .join("\n");
      },
    },
  ].map((entry) => ({ page: PAGE, ...entry }));
}
