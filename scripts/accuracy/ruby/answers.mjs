import { scoreRubyRelease } from "../../maintainer/compile-corpus.mjs";
import * as views from "../cpp/views.mjs";
import { contradictions } from "../python/markers.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

export const checker = createChecker({
  language: "Ruby",
  folder: "ruby",
  judge: "Ruby",
  tool: "ruby",
  release: "3.18.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "confirmed", "errors"],
  // Text such as `send("name")` and templates: a listed place there is neither right nor wrong.
  hasUnseen: true,
  // Codegraph gives the colon of `attr_reader :size`, and the start of `class Shop::Cart`.
  named: true,
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreRubyRelease(root, import.meta.dirname, options),
  planViews: views.planViews,
  finishViews: async (items, judge) => {
    const before = items.filter(({ jobs }) => jobs.length).map(({ data }) => data);
    const reports = await views.finishViews(items, (requests) => judge(requests, before));
    return reports.map((report, i) => ({ ...report, likely: likely(items[i].data, report) }));
  },
  verify: (input, data) => contradictions(data, new Map(Object.entries(input.files))).failures,
});

export const { readManifest, loadAnswers } = checker;

/**
 * Calls whose receiver nobody can prove, for which the engine names a method anyway. A run refutes nothing, so these
 * are no wrong answers. `hit`: a method of that name in the project. `miss`: something else. `other`: a run reached
 * methods, and this one is not among them.
 */
export function likely(data, { unknownClaims }) {
  const result = { hit: 0, miss: 0, other: 0 };
  const methods = new Map();
  for (const { role, reason, name, at } of data.sites) {
    if (role !== "decl" || !["method", "symbol"].includes(reason)) continue;
    if (!methods.has(name)) methods.set(name, new Set());
    methods.get(name).add(positionKey([data.files[at[0]], at[1], at[2]]));
  }
  for (const { role, name, actual, reason } of unknownClaims) {
    if (role !== "call") continue;
    if (reason.startsWith("ran")) result.other++;
    else result[methods.get(name)?.has(positionKey(actual)) ? "hit" : "miss"]++;
  }
  return result;
}
