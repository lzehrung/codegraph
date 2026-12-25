import { decode, digest } from "./format.mjs";

const grouped = { js: "typescript", ts: "typescript", tsx: "typescript", vue: "typescript", svelte: "typescript" };
Object.assign(grouped, { java: "jvm", kotlin: "jvm", c: "cpp", cpp: "cpp" });
/** The engine moves one language family at a time. A mixed project belongs to every family in it. */
export const family = (language) => grouped[language] ?? language;

/** The language families in a case, by the names of its files. */
export function caseFamilies(entry, supportFor) {
  const names = new Set();
  for (const { effective, input } of entry.steps) {
    const extensions = effective && decode("/", effective.languageExtensions);
    for (const { $path } of effective?.selected ?? input?.files ?? []) {
      const language = $path && supportFor($path, extensions)?.id;
      if (language) names.add(family(language));
    }
  }
  return [...names].sort();
}

/** The places that a replay asks about in one project. */
export const siteCount = ({ files }) =>
  files.reduce((sum, file) => sum + file.identifiers.length + file.mentions.length + file.declarations.length, 0);

function change(image, { op, path, from, target, blob }) {
  if (op === "delete") image.delete(path);
  else if (op === "mkdir") image.set(path, "directory");
  else if (op === "link") image.set(path, `link ${target}`);
  else if (op === "move") {
    // A directory moves with everything in it.
    for (const [name, entry] of [...image]) {
      if (name !== from && !name.startsWith(`${from}/`)) continue;
      image.delete(name);
      image.set(path + name.slice(from.length), entry);
    }
  } else image.set(path, blob);
}

export const at = ({ id }, generation) => `${id} ${generation}`;

/** The settings of a recorded file graph that an index takes too. */
function graphSettings({ kind, input: { options } }) {
  const given = kind === "collectGraph" ? options : (options.graph ?? {});
  const names = ["resolveNodeModules", "dynamicImportHeuristics", "resolutionHints"];
  return Object.fromEntries(names.filter((name) => Object.hasOwn(given, name)).map((name) => [name, given[name]]));
}

/**
 * The project behind every recorded build, by case and generation: its files, Git state, selection and settings.
 * Caches, threads, Bloom filters and reports must not change an answer, so builds that differ only there share a state.
 */
export function projectStates(suite) {
  const states = new Map();
  for (const entry of suite.cases) {
    const image = new Map();
    let git = null;
    for (const step of entry.steps) {
      const { op, input, generation } = step;
      if (op === "git") git = step;
      else if (step.path) change(image, step);
      else if ((op === "build" || op === "update") && !step.observed) {
        const files = [...image].sort(([a], [b]) => (a < b ? -1 : 1));
        const { selected, languageExtensions, discovery, graph } = step.effective ?? { graph: graphSettings(step) };
        const chosen = selected?.map((file) => file.$path);
        const state = [files, git, chosen, languageExtensions, discovery, graph, input.caseInsensitive];
        states.set(at(entry, generation), digest(JSON.stringify(state)).slice(0, 16));
      }
    }
  }
  return states;
}

function freshBuild(step) {
  const { generation, test, effective, input } = step;
  const { files, caseInsensitive } = input;
  const fresh = { op: "build", generation: `${generation}-fresh`, test };
  // A file graph can start from one file. The index of its whole project has more names to ask about.
  if (!effective) {
    const options = { cache: "off", graph: graphSettings(step) };
    return { ...fresh, kind: "buildProjectIndex", input: { options, caseInsensitive } };
  }
  const kind = files ? "buildProjectIndexFromFiles" : "buildProjectIndex";
  return { ...fresh, kind, input: { options: { ...input.options, cache: "off" }, files, caseInsensitive } };
}

/**
 * The recorded cases that reach a new project state, or a known one by a new update, with every recorded question
 * replaced by a `site` step that asks about the whole project. The first `site` of a state follows a fresh build.
 * Each later one follows an update or a reopened cache, which must give the same answers, or it asks an index again
 * that an update has replaced (`after`).
 * @param {{ updates?: boolean, wanted?: (state: string) => boolean }} [options]
 */
export function siteCases(suite, states, { updates = true, wanted = () => true } = {}) {
  const known = new Set();
  const moves = new Set();
  const cases = [];
  for (const entry of suite.cases) {
    const steps = [];
    let end = 0;
    let reopened = false;
    const asked = new Set();
    const ask = (state, { generation, test }, after) => {
      asked.add(generation);
      if (wanted(state)) end = steps.push({ op: "site", state, generation, test, after });
    };
    for (const step of entry.steps) {
      const { op, generation, parent } = step;
      if (op === "ask") continue;
      if (op === "close" || op === "reopen") {
        reopened ||= op === "reopen";
        if (updates) steps.push(step);
        continue;
      }
      if (op !== "build" && op !== "update") {
        steps.push(step);
        continue;
      }
      const cache = step.input.options.cache ?? "off";
      const state = states.get(at(entry, generation));
      const isNew = state && !known.has(state);
      const isOwner = isNew && step.effective && op === "build";
      const before = states.get(at(entry, parent));
      const move = [before, state, cache, reopened].join(" ");
      const isNewMove = updates && step.effective && op === "update" && !moves.has(move);
      reopened = false;
      // A cached build is the parent of the next update, so a replay of updates needs each of them.
      if (isOwner || (updates && cache !== "off")) steps.push(step);
      if (isNew) {
        known.add(state);
        const fresh = isOwner ? step : freshBuild(step);
        if (!isOwner) steps.push(fresh);
        ask(state, fresh);
      }
      if (isNewMove) {
        moves.add(move);
        ask(state, step);
        if (before !== state && asked.has(parent)) ask(before, { ...step, generation: parent }, generation);
      }
    }
    if (end) cases.push({ id: entry.id, steps: steps.slice(0, end) });
  }
  return cases;
}

export const visitOf = (entry, { generation, after }) => at(entry, generation) + (after ? ` after ${after}` : "");

/** Where each state must be asked: every distinct build, update and reopening that reaches it, or that replaces it. */
export function visits(cases) {
  const found = {};
  for (const entry of cases)
    for (const step of entry.steps) if (step.op === "site") (found[step.state] ??= []).push(visitOf(entry, step));
  return found;
}

/**
 * The cases of a replay that ask about the stored projects, or about the wanted ones.
 * Another plan than the recorded one would drop a project without any wrong answer.
 */
export function plannedCases(suite, states, wanted) {
  const ids = projectStates(suite);
  const planned = visits(siteCases(suite, ids));
  for (const state of new Set([...Object.keys(states), ...Object.keys(planned)])) {
    const stored = states[state]?.asked ?? [];
    const now = planned[state] ?? [];
    if (JSON.stringify(stored) !== JSON.stringify(now))
      throw new Error(
        `project ${state} is asked at ${now.join(", ") || "no build"}, not at ${stored.join(", ") || "no build"}`,
      );
  }
  return siteCases(suite, ids, { wanted });
}

/** The columns on a line where a recorded definition or reference question points, for one project state. */
export function recordedCursors(suite, states) {
  const cursors = new Map();
  for (const entry of suite.cases) {
    for (const { op, generation, input } of entry.steps) {
      const { file, line, column, def } = (op === "ask" && (input.request ?? input.args?.[0])) || {};
      const start = def?.range.start ?? { line, column };
      if (!start.line) continue;
      const key = `${states.get(at(entry, generation))} ${(def?.file ?? file).$path}:${start.line}`;
      if (!cursors.has(key)) cursors.set(key, []);
      cursors.get(key).push(start.column);
    }
  }
  return (state, path, line) => cursors.get(`${state} ${path}:${line}`) ?? [];
}

/**
 * Lines where the recorded answer is known to be wrong, by project state: those a test expects to fail at (`it.fails`)
 * and those the recording labels itself.
 */
export function recordedGaps(suite, states) {
  const titles = new Map(suite.tests.filter((test) => test.fails).map((test) => [test.id, test.title]));
  const gaps = {};
  for (const entry of suite.cases) {
    for (const step of entry.steps) {
      const { file, line, def } = (step.op === "ask" && (step.input.request ?? step.input.args?.[0])) || {};
      const known = { ...step.gaps };
      const title = titles.get(step.test);
      const start = def?.range.start.line ?? line;
      if (title && start) known[`${(def?.file ?? file).$path}:${start}`] = title;
      if (Object.keys(known).length) Object.assign((gaps[states.get(at(entry, step.generation))] ??= {}), known);
    }
  }
  return gaps;
}
