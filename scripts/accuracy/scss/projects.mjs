import fs from "node:fs";
import path from "node:path";
import { runScssJudge, judgeSources } from "../../maintainer/compile-corpus.mjs";
import { scssPlaces } from "../combos/scss-places.mjs";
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

const CASES = "tests/accuracy/scss/cases";
const SAMPLES = "tests/samples";
const EDGE = "tests/edge-corpus/scss";
export const ANSWERS = path.join(REPO, "tests/accuracy/scss/answers");
const isSource = (file) => /(?:\.scss|\.module\.css|\.[jt]sx?)$/.test(file);
const isSass = (file) => file.endsWith(".scss");
const compare = ([a], [b]) => (a < b ? -1 : Number(a > b));

function pinned(directory, pin) {
  const wanted = new RegExp(pin.files);
  const files = Object.fromEntries(
    [...pinnedFiles(directory, pin, (file) => wanted.test(file))].map(([file, blob]) => [file, normalizedText(blob)]),
  );
  return { ...pin, files };
}

function grouped(dir, prefix) {
  return [...Map.groupBy(trackedFiles(dir, isSass), (file) => file.slice(dir.length + 1).split("/")[0])].map(
    ([folder, sources]) => ({ id: `${prefix}-${folder}`, files: readFixture(`${dir}/${folder}`, sources) }),
  );
}

export function projects(directory, only = "all") {
  const choose = (id, group) => ["all", group, id].includes(only);
  const selected = [];
  if (directory !== "-") {
    const override = process.env.SCSS_CORPUS;
    const corpus = override ? JSON.parse(fs.readFileSync(override, "utf8")) : pins;
    selected.push(...corpus.filter(({ id }) => choose(id, "real")).map((entry) => pinned(directory, entry)));
  }
  if (choose("handwritten", "small")) {
    const files = fs
      .readdirSync(path.join(REPO, CASES))
      .filter(isSource)
      .map((file) => `${CASES}/${file}`);
    selected.push({ id: "handwritten", files: readFixture(CASES, files), roots: ["main.scss"], run: true });
  }
  const samples = [
    { id: "samples", files: readFixture(`${SAMPLES}/scss`, trackedFiles(`${SAMPLES}/scss`, isSass)) },
    ...grouped(EDGE, "edge"),
    ...grouped(`${SAMPLES}/scss-modules`, "samples"),
  ];
  selected.push(...samples.filter(({ id }) => choose(id, "small")));
  selected.push(...[...scssPlaces()].filter(({ id }) => choose(id, "programs")));
  return selected.sort((a, b) => compare([a.id], [b.id]));
}

export function projectInput({ id, files, roots, paths = [], support = {}, run, expected }) {
  const source = Object.fromEntries(Object.entries(files).sort(compare));
  const sass = Object.keys(source).filter(isSass);
  const entrypoints = sass.filter((file) => !path.basename(file).startsWith("_"));
  return {
    id,
    files: source,
    roots: roots ?? (entrypoints.length ? entrypoints : sass),
    paths,
    support,
    run: run ?? !!expected,
    expected,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", ...judgeSources("scss")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );

export function runJudge(action, projects) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects }));
    const output = await runScssJudge(root, import.meta.dirname, { signal: AbortSignal.timeout(14 * 60_000) });
    if (
      !output.tools.versions.startsWith("Dart Sass 2.3.0 / PostCSS Modules 9.1.4") ||
      output.result.length !== projects.length
    )
      throw new Error("Unexpected Sass judge toolchain or response size");
    return output;
  });
}
