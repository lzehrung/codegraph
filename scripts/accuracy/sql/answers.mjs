import { scoreSqlRelease } from "../../maintainer/compile-corpus.mjs";
import * as views from "../cpp/views.mjs";
import { contradictions } from "../python/markers.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

/** The markers of tests/edge-corpus, behind the comment sign of SQL. */
export const markedTexts = (files) =>
  new Map(Object.entries(files).map(([file, text]) => [file, text.replaceAll("-- @", "# @")]));

export const checker = createChecker({
  language: "SQL",
  folder: "sql",
  judge: "SQL",
  tool: "postgres",
  release: "3.18.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors"],
  // Texts that a function runs later, and names that a program puts together.
  hasUnseen: true,
  // Codegraph gives the start of a CREATE statement, and the schema in front of a name.
  named: "schemas",
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreSqlRelease(root, import.meta.dirname, options),
  planViews: views.planViews,
  finishViews: views.finishViews,
  count,
  verify: (input, data) => contradictions(data, markedTexts(input.files)).failures,
});

export const { readManifest, loadAnswers } = checker;

const FIELDS = ["names", "right", "near", "wrong", "missing", "unknown", "falseComplete", "otherList", "falseSafe"];

/**
 * Numbers by kind. `near`: the table of a column, of an alias or behind a schema, in place of its own declaration.
 * Codegraph documents that, so it is neither right nor wrong.
 */
export function count(data, report) {
  const key = (at) => positionKey([data.files[at[0]], at[1], at[2]]);
  const near = new Map(data.relations.map(([, [at], [table]]) => [key(at), key(table)]));
  const isNear = ({ at, actual }) => near.get(positionKey(at)) === positionKey(actual);
  /** @type {Record<string, Record<string, number>>} */
  const kinds = {};
  const add = (kind, field, number = 1) => {
    kinds[kind] ??= Object.fromEntries(FIELDS.map((each) => [each, 0]));
    kinds[kind][field] += number;
  };
  const kindOf = new Map();
  const found = new Set();
  for (const site of data.sites) {
    const kind = site.role === "decl" ? site.reason : site.role;
    kindOf.set(key(site.at), kind);
    if (site.targets.length) found.add(key(site.at));
    add(kind, "names");
    if (site.unknown) add(kind, "unknown");
  }
  const counts = { ...report.counts, near: 0 };
  for (const row of report.wrong) {
    if (!isNear(row)) {
      add(kindOf.get(positionKey(row.at)), "wrong");
      continue;
    }
    counts[row.result]--;
    counts.near++;
    add(kindOf.get(positionKey(row.at)), "near");
  }
  for (const [at, question] of report.claims.right)
    if (question === "definition" && found.has(key(at))) add(kindOf.get(key(at)), "right");
  for (const row of report.missing) add(kindOf.get(positionKey(row.at)), "missing");
  // Asked about a column of CREATE TABLE, Codegraph lists the uses of the table. The list says so, but it is no answer.
  const isOther = ({ at, actualTarget: [file, line, column] }) =>
    file === at[0] && (line < at[1] || (line === at[1] && column < at[2]));
  for (const row of report.falseComplete)
    add(kindOf.get(positionKey(row.at)), isOther(row) ? "otherList" : "falseComplete");
  for (const row of report.falseSafe) add(kindOf.get(positionKey(row.at)), "falseSafe");
  const refCounts = { ...report.refCounts, otherList: report.falseComplete.filter(isOther).length };
  refCounts.falseComplete -= refCounts.otherList;
  const wrong = report.wrong.filter((row) => !isNear(row));
  // With hidden files, the answers here are not those that the report has used.
  return { counts, refCounts, wrong, ...(report.hidden?.length ? {} : { kinds }) };
}
