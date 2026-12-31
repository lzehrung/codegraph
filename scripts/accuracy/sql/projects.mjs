import fs from "node:fs";
import path from "node:path";
import { judgeSources, runSqlJudge } from "../../maintainer/compile-corpus.mjs";
import { sqlPlaces } from "../combos/sql-places.mjs";
import {
  normalizedText,
  pinnedFiles,
  readFixture,
  REPO,
  textDigest,
  trackedFiles,
  withTempTree,
} from "../shared/projects.mjs";
import pins from "./corpus.json" with { type: "json" };

export const ANSWERS = path.join(REPO, "tests/accuracy/sql/answers");
const CASES = "tests/accuracy/sql/cases";
const SAMPLES = "tests/samples/sql";
const isSource = (file) => file.endsWith(".sql");
const IN_ORDER = [{ files: "." }];

function pinnedProject(directory, pin) {
  const wanted = new RegExp(pin.files);
  const files = [...pinnedFiles(directory, pin, (file) => wanted.test(file))];
  if (!files.length || files.length > 450) throw new Error(`Unexpected source count for ${pin.id}: ${files.length}`);
  return { ...pin, files: Object.fromEntries(files.map(([file, blob]) => [file, normalizedText(blob)])) };
}

/** `SQL_CORPUS` names another list of pinned projects, for a project that must stay unknown to the rules. */
function pinned() {
  const other = process.env.SQL_CORPUS;
  return other ? JSON.parse(fs.readFileSync(other, "utf8")) : pins;
}

export async function projects(directory, only = "all") {
  const cases = (name) => readFixture(`${CASES}/${name}`, trackedFiles(`${CASES}/${name}`, isSource));
  const sample = (name) => readFixture(`${SAMPLES}/${name}`, trackedFiles(`${SAMPLES}/${name}`, isSource));
  const result = [
    { id: "handwritten", files: cases("postgres"), load: [{ files: "^migrations/" }, { files: "." }] },
    { id: "handwritten-sqlite", files: cases("sqlite"), engine: "sqlite", run: true },
    { id: "samples-graph", files: sample("graph") },
    ...sqlPlaces(),
  ];
  const group = ({ commit, run }) => (commit ? "real" : run ? "programs" : "small");
  const real = pinned().filter(({ id }) => ["all", "real", id].includes(only));
  if (directory !== "-") result.push(...real.map((pin) => pinnedProject(directory, pin)));
  return result
    .filter((project) => ["all", project.id, group(project)].includes(only))
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function projectInput({
  id,
  files,
  engine = "postgres",
  dialect,
  boot = [],
  session = [],
  load,
  parameters = [],
  run,
}) {
  const inOrder = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
  const steps = load ?? IN_ORDER;
  return { id, files: inOrder, support: {}, engine, dialect, boot, session, load: steps, parameters, run: !!run };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", "tree_hook.c", ...judgeSources("sql")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );

export function runJudge(action, entries) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects: entries }));
    const answer = await runSqlJudge(root, import.meta.dirname);
    if (answer.result.length !== entries.length || !answer.tools.postgres.startsWith("postgres (PostgreSQL) 17.12 "))
      throw new Error("Unexpected SQL judge response.");
    return answer;
  });
}
