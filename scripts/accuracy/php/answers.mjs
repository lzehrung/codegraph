import { scorePhpRelease } from "../../maintainer/compile-corpus.mjs";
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
        .matchAll(
          /@(def|use|outside|unknown|alternate|observed|inferred|inferredOutside|notTarget) ([\w$]+)(?:=([\w$]+))?/g,
        )) {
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
    if (kind === "notTarget") {
      const forbidden = declarations.get(id);
      return !forbidden || [...site.targets, ...site.alternates].some((at) => positionKey(at) === forbidden);
    }
    if (kind === "inferredOutside" || kind === "inferred") {
      if (site.reason !== "phpstan-native" || site.tentative || site.unknown) return true;
      if (kind === "inferredOutside") return site.targets.length;
    }
    if (kind === "outside") return site.unknown || site.targets.length;
    if (kind === "observed" && !site.tentative) return true;
    if (kind === "use" && site.tentative) return true;
    const targets = kind === "alternate" ? site.alternates : site.targets;
    return site.unknown || !targets.some((at) => positionKey(at) === declarations.get(id));
  });
  if (data.witness === false) failures.push({ expected: input.expected });
  if (input.id.startsWith("program-")) {
    const main = data.files.indexOf("main.php");
    const receiver = data.sites.filter(
      (site) => site.at[0] === main && site.role === "method" && site.name === "measure",
    );
    const targets = new Set(
      data.sites
        .filter(({ name, at, declares }) => name === "measure" && declares && [2, 3].includes(at[1]))
        .map(({ at }) => positionKey(at)),
    );
    if (receiver.length !== 1 || !receiver[0].targets.some((at) => targets.has(positionKey(at)))) {
      failures.push({ receiver });
    }
  }
  return failures;
}

function count(data) {
  const unknown = new Map();
  for (const site of data.sites) {
    if (!site.unknown && !site.tentative) continue;
    const reason = site.reason ?? "observed-only";
    unknown.set(reason, (unknown.get(reason) ?? 0) + 1);
  }
  return { evidence: data.coverage, undecidedByReason: Object.fromEntries(unknown) };
}

/** The name of a site as PHP looks for it: some have no case, and `$row->size` reads the property `$size`. */
function spelled({ declares, name, reason, role }) {
  // A declaration says what it is in its reason.
  const kind = declares ? reason : role;
  if (["method", "type", "function"].includes(kind)) return name.toLowerCase();
  return ["property", "property-parameter"].includes(kind) ? name.replace(/^\$/, "") : name;
}

/**
 * Methods whose name a class can have given them: `use Sized { size as length; }`. The judge does not class the names of
 * such a clause, so a call of `length` that it cannot follow can run a method with any name.
 */
function renamed(sites) {
  const given = new Set(
    sites.filter((site) => site.reason === "unclassified-name").map(({ name }) => name.toLowerCase()),
  );
  return sites.filter((site) => site.unknown && site.role === "method" && given.has(site.name.toLowerCase()));
}

export const checker = createChecker({
  language: "PHP",
  folder: "php",
  judge: "PHP",
  tool: "versions",
  release: "3.19.1",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors", "coverage", "witness"],
  hasUnseen: true,
  spelled,
  renamed,
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scorePhpRelease(root, import.meta.dirname, options),
  planViews,
  finishViews,
  verify,
  count,
});
export const { readManifest, loadAnswers } = checker;
