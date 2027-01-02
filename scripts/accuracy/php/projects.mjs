import fs from "node:fs";
import path from "node:path";
import { judgeSources, runPhpJudge } from "../../maintainer/compile-corpus.mjs";
import { phpPlaces } from "../combos/php-places.mjs";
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

export const ANSWERS = path.join(REPO, "tests/accuracy/php/answers");
const base = "tests/accuracy/php/cases";
const edge = "tests/edge-corpus/php";
const samples = "tests/samples/php";
const isPhp = (file) => file.endsWith(".php");
const isManifest = (file) => file.endsWith("/composer.json") || file === "composer.json";
const sorted = (entries) => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : Number(a > b))));

function fixture(id, directory, paths) {
  return {
    id,
    files: readFixture(directory, paths.filter(isPhp)),
    support: readFixture(directory, paths.filter(isManifest)),
  };
}

function fixtures() {
  const sources = (dir) => trackedFiles(dir, (file) => isPhp(file) || isManifest(file));
  const local = fs
    .readdirSync(path.join(REPO, base))
    .filter(isPhp)
    .map((file) => `${base}/${file}`);
  const handwritten = { ...fixture("handwritten", base, local), run: true, expected: "17" };
  const folders = Map.groupBy(sources(edge), (file) => file.slice(0, file.lastIndexOf("/")));
  return [
    handwritten,
    fixture("samples", samples, sources(samples)),
    ...[...folders].map(([root, paths]) =>
      fixture(`edge-${root.slice(edge.length + 1).replaceAll("/", "-")}`, root, paths),
    ),
  ];
}

function fromPin(pinned, pin) {
  const matches = new RegExp(pin.files);
  const files = [...pinnedFiles(pinned, pin, (file) => matches.test(file) || file === "composer.json")];
  return {
    ...pin,
    files: Object.fromEntries(
      files.filter(([file]) => matches.test(file)).map(([file, blob]) => [file, normalizedText(blob)]),
    ),
    support: Object.fromEntries(
      files.filter(([file]) => file === "composer.json").map(([file, blob]) => [file, normalizedText(blob)]),
    ),
  };
}

export function projects(pinned, only = "all") {
  const keep = (group, id) => ["all", group, id].includes(only);
  const chosen = [];
  if (pinned !== "-") {
    const custom = process.env.PHP_CORPUS;
    const corpus = custom ? JSON.parse(fs.readFileSync(custom, "utf8")) : pins;
    for (const pin of corpus) if (keep("real", pin.id)) chosen.push(fromPin(pinned, pin));
  }
  if (["all", "small", "handwritten", "samples"].includes(only) || only.startsWith("edge-")) {
    for (const project of fixtures()) if (keep("small", project.id)) chosen.push(project);
  }
  for (const project of phpPlaces()) if (keep("programs", project.id)) chosen.push(project);
  return chosen;
}

export function projectInput({ id, files, support = {}, runs, profile, run = false, expected }) {
  return {
    id,
    files: sorted(Object.entries(files)),
    support: sorted(Object.entries(support)),
    profile,
    run,
    runs: runs ?? (run ? [["file", "main.php"]] : []),
    expected,
  };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", "toolchain.lock", "toolchain.json", ...judgeSources("php")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );

export function runJudge(action, projects) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects }));
    const output = await runPhpJudge(root, import.meta.dirname, { signal: AbortSignal.timeout(16 * 60_000) });
    if (
      output.tools.versions !== "PHP 8.3.38 / PHP-Parser v5.10.0 / PHPStan 2.4.1" ||
      output.result.length !== projects.length
    ) {
      throw new Error(`Unexpected PHP judge toolchain or response size: ${JSON.stringify(output.tools)}`);
    }
    return output;
  });
}
