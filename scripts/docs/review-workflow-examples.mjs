import fs from "node:fs";
import path from "node:path";
import { classifyAnswerPair, collectOracleEvidence } from "../answer-ledger-classify.mjs";
import { probeBatch } from "../answer-ledger-worker.mjs";
import { answerProjectRecords, loadAnswerApi } from "../answer-snapshot-lib.mjs";
import { normalizeExample } from "./doc-examples-lib.mjs";
import { copyCommittedFixture, runExampleNode } from "./doc-examples-runtime.mjs";

const FIXTURE = "tests/edge-corpus/python/scopes/api.py";
const NAME = "python";
const PAGE = "docs/review-workflows.md";
const json = (value) => JSON.stringify(value, null, 2);
const site = ({ file, line, column }) => `${file}:${line}:${column}`;

async function fixtureEvidence(root, scratch) {
  const dist = path.join(root, "dist");
  const fixture = copyCommittedFixture(root, scratch, FIXTURE);
  const directory = path.dirname(fixture);
  const file = path.basename(fixture);
  const original = fs.readFileSync(fixture, "utf8").trimEnd();
  const source = `${original}\n\n\ndef invoke(run):\n    return run()`;
  fs.writeFileSync(fixture, `${source}\n`);
  const project = { directory, prefix: "", label: FIXTURE };
  const target = { file, line: source.split("\n").length, column: 12 };
  const decoy = { file, line: original.split("\n").findIndex((line) => line.startsWith("def run(")) + 1, column: 5 };
  const records = await answerProjectRecords(await loadAnswerApi(dist), project);

  function gotoRecord(position) {
    const prefix = `goto ${site(position)} "run" -> `;
    const record = records.find((line) => line.startsWith(`${prefix}ok `));
    if (!record) throw new Error(`The fixture has no resolved run name at ${site(position)}.`);
    return { prefix, answer: record.slice(prefix.length).replace(/ (?:via|prov)=.*/u, "") };
  }

  const actual = gotoRecord(target);
  const wrong = gotoRecord(decoy);
  const fixtureAnswers = { name: NAME };
  for (const [side, answer] of [
    ["base", actual.answer],
    ["head", wrong.answer],
  ]) {
    const answers = path.join(scratch, `${side}-answers`);
    fs.mkdirSync(answers);
    const filename = path.join(answers, `${NAME}.txt`);
    fs.writeFileSync(filename, `${actual.prefix}${answer}\n`);
    fixtureAnswers[side] = filename;
  }

  const observed = [];
  await probeBatch(
    { dist, project, cacheDir: path.join(scratch, "replay-cache") },
    [target, decoy],
    30_000,
    (_target, answer) => observed.push(answer),
  );
  const [base, other] = observed;
  // Simulate a head build that returns the real same-named declaration from the wrong scope.
  const head = { ...base, goto: other.goto };
  const row = { project, target, base, head, different: true };
  collectOracleEvidence([row]);
  const oracle = row.oracle;
  const classification = classifyAnswerPair(base, head, oracle, { target });
  if (classification?.class !== "regression") {
    throw new Error(`The Python oracle did not confirm the wrong binding: ${oracle?.reason ?? json(classification)}.`);
  }
  const pointsTo = ({ definition }) => site({ file: definition.file, ...definition.range.start });
  const ledger = {
    target: site(target),
    baseGoto: pointsTo(base.goto),
    simulatedHeadGoto: pointsTo(head.goto),
    oracle: { base: oracle.base.goto, head: oracle.head.goto },
    classification,
  };
  const finding = {
    severity: "P0",
    title: "The call inside invoke resolves to the module function",
    location: ledger.target,
    evidence: `Base points to the parameter at ${ledger.baseGoto}; head points to the module function at ${ledger.simulatedHeadGoto}.`,
    suggestedFix: "Resolve the call to the local parameter.",
  };
  return { source, fixtureAnswers, ledger, finding };
}

function captureReview(root, scratch, { fixtureAnswers, finding }) {
  const plan = path.join(scratch, "review-example.json");
  fs.writeFileSync(plan, json({ fixtureAnswers, finding }));
  // Use only the example test, without loading working-tree dotenv files or using its cache.
  const config = path.join(scratch, "vitest.config.mjs");
  const testFile = "tests/codegraph-pre-merge.test.ts";
  fs.writeFileSync(
    config,
    `export default ${json({ envDir: false, cacheDir: path.join(scratch, "vite-cache"), test: { include: [testFile] } })};\n`,
  );
  runExampleNode(
    [
      path.join(root, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--root",
      root,
      "--config",
      config,
      testFile,
      "--maxWorkers=1",
      "--pool=threads",
      "-t",
      "reports blockers and work that needs acceptance separately",
    ],
    scratch,
    { CODEGRAPH_REVIEW_EXAMPLE_PLAN: plan, CODEGRAPH_TEST_WORKFLOW_DIR: path.join(root, ".odw", "workflows") },
  );
  return JSON.parse(fs.readFileSync(`${plan}.out.json`, "utf8"));
}

export function reviewExamples({ root, scratch }) {
  let evidence;
  let review;
  const prepare = () => (evidence ??= fixtureEvidence(root, scratch));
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
    { id: "review-fixture", language: "python", run: async () => (await prepare()).source },
    { id: "review-snapshot-diff", language: "diff", run: async () => (await runReview()).snapshotDiff },
    { id: "review-ledger", language: "json", run: async () => json((await prepare()).ledger) },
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
