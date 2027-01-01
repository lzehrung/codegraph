import { scoreSwiftRelease } from "../../maintainer/compile-corpus.mjs";
import { finishViews, planViews } from "../cpp/views.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

export function verify(input, data) {
  const names = Map.groupBy(data.sites, ({ at: [file, line] }) => `${file}:${line}`);
  const declarations = new Map();
  const tests = [];
  for (const [i, file] of data.files.entries()) {
    for (const [row, text] of input.files[file].split("\n").entries()) {
      const mark = text.indexOf("// @");
      if (mark < 0) continue;
      for (const [, kind, id, name = id] of text
        .slice(mark)
        .matchAll(/@(def|use|outside|unknown) ([\w$]+)(?:=([\w$]+))?/g)) {
        const at = `${i}:${row + 1}`;
        const sites = (names.get(at) ?? []).filter(
          (site) => site.name === name && (kind === "def" ? site.declares : !site.declares),
        );
        if (kind === "def" && sites.length === 1) declarations.set(id, positionKey(sites[0].at));
        else tests.push({ at, kind, id, name, sites });
      }
    }
  }
  const failures = tests.filter(({ kind, id, sites }) => {
    if (sites.length !== 1 || kind === "def") return true;
    const [site] = sites;
    if (kind === "unknown") return !site.unknown;
    if (kind === "outside") return site.unknown || site.targets.length;
    return site.unknown || !site.targets.some((at) => positionKey(at) === declarations.get(id));
  });
  if (data.witness === false) failures.push({ expected: input.expected });
  return failures;
}

export const checker = createChecker({
  language: "Swift",
  folder: "swift",
  judge: "Swift",
  tool: "swift",
  release: "3.19.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors", "coverage", "calls", "witness"],
  hasUnseen: true,
  calls: true,
  named: "prefixes",
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreSwiftRelease(root, import.meta.dirname, options),
  planViews,
  finishViews,
  verify,
});
export const { readManifest, loadAnswers } = checker;
