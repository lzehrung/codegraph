import { scoreZigRelease } from "../../maintainer/compile-corpus.mjs";
import { finishViews, planViews } from "../cpp/views.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { ANSWERS, projects, projectInput, inputSha, judgeSha, runJudge } from "./projects.mjs";

export function verify(input, data) {
  const source = new Map();
  const assertions = [];
  for (const [i, file] of data.files.entries()) {
    for (const [index, text] of input.files[file].split("\n").entries()) {
      const line = index + 1;
      const marker = /\/\/ @(?:def|use|outside|unknown)\b/.exec(text);
      if (!marker) continue;
      const candidates = data.sites.filter((site) => site.at[0] === i && site.at[1] === line);
      for (const [, kind, id, name = id] of text
        .slice(marker.index)
        .matchAll(/@(def|use|outside|unknown)\s+(\w+)(?:=(\w+))?/g)) {
        const found = candidates.filter((site) => site.name === name && !!site.declares === (kind === "def"));
        if (kind === "def") {
          if (found.length === 1) source.set(id, positionKey(found[0].at));
          else assertions.push({ kind, id, file, line, found });
        } else assertions.push({ kind, id, file, line, found });
      }
    }
  }
  return assertions.filter(({ kind, id, found }) => {
    if (found.length !== 1 || kind === "def") return true;
    const [site] = found;
    if (kind === "outside") return site.unknown || site.targets.length;
    if (kind === "unknown") return !site.unknown;
    return site.unknown || !site.targets.some((target) => positionKey(target) === source.get(id));
  });
}

export const checker = createChecker({
  language: "Zig",
  folder: "zig",
  judge: "Zig",
  tool: "versions",
  release: "3.19.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors", "strings", "compiler"],
  hasUnseen: true,
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreZigRelease(root, import.meta.dirname, options),
  planViews,
  finishViews,
  verify,
});
export const { readManifest, loadAnswers } = checker;
