import fs from "node:fs";
import path from "node:path";
import { tsImport } from "tsx/esm/api";
import { judgeSources, runRubyJudge } from "../../maintainer/compile-corpus.mjs";
import { rubyPlaces } from "../combos/ruby-places.mjs";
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

export const ANSWERS = path.join(REPO, "tests/accuracy/ruby/answers");
const CASES = "tests/accuracy/ruby/cases";
// As in a Rails application: a file below app/ is read when its constant is first used.
const AUTOLOAD = ['require "zeitwerk"', "loader = Zeitwerk::Loader.new", 'loader.push_dir("app")', "loader.setup"];
const RUBY = "3.4.13";
export const isSource = (file) => /\.(?:rb|rake|gemspec)$|(?:^|\/)(?:Rakefile|Gemfile)$/.test(file);

const grouped = (dir, prefix) =>
  [...Map.groupBy(trackedFiles(dir, isSource), (file) => file.slice(dir.length + 1).split("/")[0])].map(
    ([root, files]) => ({ id: `${prefix}-${root.replace(/^\./, "")}`, files: readFixture(`${dir}/${root}`, files) }),
  );

async function matrix() {
  const [{ rubyCells }, { rubyScenarios }] = await Promise.all([
    tsImport("../../../tests/call-form-matrix/languages/ruby.ts", import.meta.url),
    tsImport("../../../tests/call-form-matrix/scenarios/ruby.ts", import.meta.url),
  ]);
  const cells = rubyCells.flatMap(({ id, files, moved }) => {
    const project = { id: `matrix-${id.replaceAll("/", "-")}`, files };
    return moved ? [project, { id: `${project.id}-moved`, files: moved.files }] : [project];
  });
  const scenarios = Object.entries(rubyScenarios).flatMap(([id, { files }]) => {
    if (!files) return [];
    const plain = Object.entries(files).map(([file, text]) => [file, text.replaceAll(/@\[\w+\]/g, "")]);
    return [{ id: `scenario-${id}`, files: Object.fromEntries(plain) }];
  });
  return [...cells, ...scenarios];
}

function pinnedProject(directory, pin) {
  const [chosen, omitted, support] = [pin.files, pin.omit ?? "^$", pin.support ?? "^$"].map((text) => new RegExp(text));
  const isJudged = (file) => isSource(file) && chosen.test(file) && !omitted.test(file);
  const blobs = [...pinnedFiles(directory, pin, (file) => isJudged(file) || support.test(file))];
  const files = blobs.filter(([file]) => isJudged(file)).map(([file, blob]) => [file, normalizedText(blob)]);
  if (!files.length || files.length > 450) throw new Error(`Unexpected source count for ${pin.id}: ${files.length}`);
  // What the tests read must keep its bytes.
  const others = blobs.filter(([file]) => !isJudged(file)).map(([file, blob]) => [file, blob.toString("base64")]);
  return { ...pin, files: Object.fromEntries(files), others: Object.fromEntries(others) };
}

/** `RUBY_CORPUS` names another list of pinned projects, for a project that must stay unknown to the rules. */
function pinned() {
  const other = process.env.RUBY_CORPUS;
  return other ? JSON.parse(fs.readFileSync(other, "utf8")) : pins;
}

export async function projects(directory, only = "all") {
  const result = [
    {
      id: "handwritten",
      files: readFixture(CASES, trackedFiles(CASES, isSource)),
      boot: AUTOLOAD,
      load: "^[a-z_]+[.]rb$",
    },
    ...grouped("tests/edge-corpus/ruby", "edge"),
    { id: "samples-ruby", files: readFixture("tests/samples/ruby", trackedFiles("tests/samples/ruby", isSource)) },
    ...(await matrix()),
    ...rubyPlaces(),
  ];
  const group = ({ commit, run }) => (commit ? "real" : run ? "programs" : "small");
  const real = pinned().filter(({ id }) => ["all", "real", id].includes(only));
  if (directory !== "-") result.push(...real.map((pin) => pinnedProject(directory, pin)));
  return result
    .filter((project) => ["all", project.id, group(project)].includes(only))
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function projectInput({ id, files, others = {}, load, boot = [], tests = [], run = false }) {
  const inOrder = (table) => Object.fromEntries(Object.entries(table).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
  return { id, files: inOrder(files), others: inOrder(others), support: {}, load, boot, tests, run };
}

export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(
    JSON.stringify(
      ["Dockerfile", "gems.txt", "install.rb", ...judgeSources("ruby")].map((file) =>
        normalizedText(fs.readFileSync(new URL(file, import.meta.url))),
      ),
    ),
  );

export function runJudge(action, entries, before) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects: entries, before }));
    const answer = await runRubyJudge(root, import.meta.dirname);
    if (answer.result.length !== entries.length || !answer.tools.ruby.startsWith(`ruby ${RUBY} `))
      throw new Error("Unexpected Ruby judge response.");
    return answer;
  });
}
