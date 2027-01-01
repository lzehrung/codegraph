import { scoreScssRelease } from "../../maintainer/compile-corpus.mjs";
import { finishViews, planViews } from "../cpp/views.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { positionKey } from "../shared/scorer.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";

export function verify(input, data) {
  const defs = new Map();
  const checks = [];
  const lines = Map.groupBy(data.sites, ({ at }) => `${at[0]}:${at[1]}`);
  for (const [i, file] of data.files.entries()) {
    for (const [n, text] of input.files[file].split("\n").entries()) {
      const start = text.search(/(?:\/\/|\/\*)\s*@(?:def|use|outside|unknown)\b/);
      if (start === -1) continue;
      for (const [, kind, id, name = id] of text
        .slice(start)
        .matchAll(/@(def|use|outside|unknown)\s+([$\w-]+)(?:=([$\w-]+))?/g)) {
        const sites = (lines.get(`${i}:${n + 1}`) ?? []).filter(
          (site) => site.name === name && !!site.declares === (kind === "def"),
        );
        const [site] = sites;
        if (kind === "def" && sites.length === 1) defs.set(id, positionKey(site.at));
        else checks.push({ kind, id, file, line: n + 1, sites });
      }
    }
  }
  const failures = checks.filter(({ kind, id, sites }) => {
    if (sites.length !== 1 || kind === "def") return true;
    const [site] = sites;
    if (kind === "unknown") return !site.unknown;
    if (kind === "outside") return site.unknown || site.targets.length;
    return site.unknown || !site.targets.some((at) => positionKey(at) === defs.get(id));
  });
  return data.witness === false ? [...failures, { expectedCss: input.expected }] : failures;
}

function count(data, row) {
  const hidden = new Set(row.hidden);
  const fileIndex = new Map(data.files.map((file, i) => [file, i]));
  const grouped = Map.groupBy(
    data.sites.filter(({ at }) => !hidden.has(data.files[at[0]])),
    ({ role, reason }) => {
      if (role.startsWith("css-") || reason === "css-export") return "cssModules";
      if (["class", "id"].includes(role) || ["class", "id"].includes(reason)) return "selectors";
      return "sass";
    },
  );
  return Object.fromEntries(
    [...grouped].map(([kind, sites]) => {
      const member = new Map(sites.map((site) => [positionKey(site.at), site]));
      const countAt = (list) =>
        list.filter(({ at: [file, line, col] }) => member.has(positionKey([fileIndex.get(file), line, col]))).length;
      const right = row.claims.right.filter(
        ([at, ask]) =>
          ask === "definition" && member.get(positionKey(at))?.targets.some(([file]) => !hidden.has(data.files[file])),
      ).length;
      return [
        kind,
        {
          names: sites.length,
          right,
          wrong: countAt(row.wrong),
          missing: countAt(row.missing),
          unknown: sites.filter((site) => site.unknown).length,
          falseComplete: countAt(row.falseComplete),
          falseSafe: countAt(row.falseSafe.filter((record) => !record.safeApartFromTestLimit)),
        },
      ];
    }),
  );
}

export const checker = createChecker({
  language: "SCSS",
  folder: "scss",
  judge: "Sass",
  tool: "versions",
  release: "3.19.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors", "witness"],
  hasUnseen: true,
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreScssRelease(root, import.meta.dirname, options),
  planViews,
  finishViews,
  verify,
  count,
});
export const { readManifest, loadAnswers } = checker;
