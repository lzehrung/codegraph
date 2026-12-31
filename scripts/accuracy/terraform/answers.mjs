import { scoreTerraformRelease } from "../../maintainer/compile-corpus.mjs";
import * as views from "../cpp/views.mjs";
import { contradictions } from "../python/markers.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

export const checker = createChecker({
  language: "Terraform",
  folder: "terraform",
  judge: "Terraform",
  tool: "terraform",
  release: "3.18.1",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors"],
  // Keys of objects and attributes of values, which nobody declares by name.
  hasUnseen: true,
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreTerraformRelease(root, import.meta.dirname, options),
  planViews: views.planViews,
  finishViews: views.finishViews,
  count,
  verify: (input, data) => contradictions(data, new Map(Object.entries(input.files))).failures,
});

export const { readManifest, loadAnswers } = checker;

const FIELDS = ["names", "right", "wrong", "missing", "unknown", "falseComplete", "falseSafe"];

/** Numbers by kind of name. */
export function count(data, report) {
  if (report.hidden?.length) return {};
  /** @type {Record<string, Record<string, number>>} */
  const kinds = {};
  const kindOf = new Map();
  const add = (at, field) => {
    const row = (kinds[kindOf.get(positionKey(at))] ??= Object.fromEntries(FIELDS.map((each) => [each, 0])));
    row[field]++;
  };
  const show = ([file, line, column]) => [data.files[file], line, column];
  const found = new Set();
  for (const { at, role, reason, targets, unknown, refusalOk } of data.sites) {
    const key = positionKey(show(at));
    kindOf.set(key, role === "decl" ? `${reason} declared` : role);
    if (targets.length && !refusalOk) found.add(key);
    add(show(at), "names");
    if (unknown) add(show(at), "unknown");
  }
  for (const [at, question] of report.claims.right)
    if (question === "definition" && found.has(positionKey(show(at)))) add(show(at), "right");
  for (const field of ["wrong", "missing", "falseComplete", "falseSafe"])
    for (const { at } of report[field]) add(at, field);
  return { kinds };
}
