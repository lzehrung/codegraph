// Does an answer stay honest if nobody can read a part of the project? Hides the text of one file after the other and asks
// for the definition of every name again. No compiler is needed, because the whole project says what each name means.
// See "Hide one file" in CONTRIBUTING.md.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { identifierSites } from "../../answer-snapshot-lib.mjs";

const USAGE = `usage: node scripts/accuracy/shared/less.mjs <dist> <root> [options]
  --files n       how many files to hide, one at a time (default 40)
  --every n       ask every nth name
  --language id   hide and ask only files of one language
  --json file     write every lost, denied and wrong answer to a file
  --fail-above n  exit with 1 if more than n answers are denied or wrong`;

const EXAMPLES = 5;
const LEFT_OUT = new Set([".git", ".codegraph", "node_modules", "target"]);
/** The answer that claims that no declaration of the project is meant. */
const OUTSIDE = "Declared outside the project";
/** What the report shows with examples. */
const BAD = new Set(["lost", "denied", "wrong"]);
/** What stands between a name and the value or the type before it. */
const BEHIND = /(?:\.|::|->)\s*$/;

const compareText = (a, b) => Number(a > b) - Number(a < b);

/** The file whose text nobody can read at the moment. */
let hidden;

/** Lets every read of the hidden file fail, as if somebody had taken the right to read it away. */
function guardReads() {
  const isHidden = (file) => hidden !== undefined && path.relative(hidden, path.resolve(String(file))) === "";
  for (const name of ["readFile", "open"]) {
    const read = fsp[name];
    fsp[name] = async (file, ...rest) => {
      if (isHidden(file)) throw Object.assign(new Error(`EACCES: permission denied, ${name}`), { code: "EACCES" });
      return await read(file, ...rest);
    };
  }
  syncBuiltinESMExports();
}

function wholeNumber(value, flag, least) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < least) throw new Error(`${flag} needs a whole number from ${least}.`);
  return number;
}

function options(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      files: { type: "string", default: "40" },
      every: { type: "string", default: "1" },
      language: { type: "string" },
      json: { type: "string" },
      "fail-above": { type: "string" },
    },
  });
  if (positionals.length !== 2) throw new Error(USAGE);
  const [dist, root] = positionals.map((value) => path.resolve(value));
  if (!fs.existsSync(path.join(dist, "index.js"))) throw new Error(`No built package at ${dist}: index.js is missing.`);
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No project folder at ${root}.`);
  const failAbove = values["fail-above"];
  return {
    dist,
    root,
    count: wholeNumber(values.files, "--files", 1),
    every: wholeNumber(values.every, "--every", 1),
    language: values.language,
    json: values.json,
    failAbove: failAbove === undefined ? Infinity : wholeNumber(failAbove, "--fail-above", 0),
  };
}

/** Every nth name of a project, with what its text says about it. */
async function namesOf({ api, ensureParsedContextForIndex, supportForFile }, index, root, { every, language }) {
  const names = [];
  let seen = 0;
  const files = [...index.byFile.values()].map(({ file }) => file).sort(compareText);
  for (const file of files) {
    const support = supportForFile(file, index.languageExtensions);
    if (!support || (language && support.id !== language)) continue;
    const parsed = await ensureParsedContextForIndex(index, file).catch(() => undefined);
    if (!parsed) continue;
    const lines = parsed.source.split(/\r?\n/);
    for (const { line, column, text } of identifierSites(parsed)) {
      if (seen++ % every) continue;
      const isBehind = BEHIND.test(lines[line - 1].slice(0, column - 1));
      const place = placeOf(root, { file, line, column });
      const name = { file, line, column, place, text, isBehind, source: lines[line - 1].trim().slice(0, 160) };
      name.full = await answer(api, index, root, name);
      names.push(name);
    }
  }
  return names;
}

/** What a reader is told: the place of the definition, and whether it is only likely, also as one that another build reads. */
async function answer(api, index, root, { file, line, column }) {
  const result = await api.goToDefinition(index, { file, line, column });
  if (result.status !== "ok") return { reason: result.reason };
  const { definition, provenance } = result;
  const { start } = definition.range;
  const at = { file: definition.file, line: start.line, column: start.column };
  const isLikely = !!provenance && provenance.confidence !== "high";
  return { place: placeOf(root, at), at, isLikely };
}

const placeOf = (root, { file, line, column }) =>
  `${path.relative(root, file).split(path.sep).join("/")}:${line}:${column}`;

/**
 * The places that the whole project counts among the uses of a declaration. A name can be a use of more than one: of each
 * part of a namespace, of an alias and what it leads to, or of all functions that an import stands for.
 */
function usesOf(api, index, root) {
  const known = new Map();
  return async ({ place, at }) => {
    let uses = known.get(place);
    if (!uses) {
      const found = await api.findReferences(index, at);
      const references = found.status === "ok" ? found.references : [];
      uses = new Set(references.map(({ file, range: { start } }) => placeOf(root, { file, ...start })));
      known.set(place, uses);
    }
    return uses;
  };
}

/** Some of the files with code that others need, spread over all of them. */
function chosen(names, count) {
  const withCode = new Set(names.map(({ file }) => file));
  const needed = new Set();
  for (const { file, full } of names) {
    if (full.at && full.at.file !== file && withCode.has(full.at.file)) needed.add(full.at.file);
  }
  const files = [...needed].sort(compareText);
  const step = Math.max(files.length / count, 1);
  return files.filter((_, at) => Math.floor(at / step) !== Math.floor((at - 1) / step));
}

/** What became of an answer that was certain. Nothing in the project changed, so no other one can be certain. */
async function verdict({ isBehind, full, place }, now, uses) {
  if (now.place) {
    const isSame = now.place === full.place || (await uses(now)).has(place);
    if (now.isLikely) return isSame ? "likely" : "guessed";
    return isSame ? "certain" : "wrong";
  }
  if (now.reason === OUTSIDE) return "denied";
  // What stands before a dot can depend on anything that is hidden. The definition of any other name can still be read.
  return isBehind || full.at.file === hidden ? "open" : "lost";
}

function print({ names, files, counts, bad }) {
  const out = [`names ${names} files hidden ${files}`, Object.entries(counts).flat().join(" ")];
  for (const [kind, rows] of Map.groupBy(bad, ({ kind }) => kind)) {
    const step = Math.ceil(rows.length / EXAMPLES);
    for (const row of rows.filter((_, at) => at % step === 0)) {
      const now = row.now.place ?? row.now.reason;
      out.push(`  ${kind} ${row.at} ${row.text} -> ${row.full}, now ${now} without ${row.hidden} | ${row.source}`);
    }
  }
  console.log(out.join("\n"));
}

async function main(argv) {
  const run = options(argv);
  const load = (name) => import(pathToFileURL(path.join(run.dist, name)).href);
  const [api, { ensureParsedContextForIndex }, { supportForFile }] = await Promise.all([
    load("index.js"),
    load("indexer/parsed-cache.js"),
    load("languages.js"),
  ]);
  // The folder is real, because a build answers with real paths.
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cg-less-")));
  const root = path.join(scratch, "project");
  try {
    fs.cpSync(run.root, root, { recursive: true, filter: (from) => !LEFT_OUT.has(path.basename(from)) });
    const build = () => api.buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    const whole = await build();
    const names = await namesOf({ api, ensureParsedContextForIndex, supportForFile }, whole, root, run);
    const uses = usesOf(api, whole, root);
    const asked = names.filter(({ full }) => full.place && !full.isLikely);
    const files = chosen(names, run.count);
    const counts = { certain: 0, likely: 0, open: 0, guessed: 0, lost: 0, denied: 0, wrong: 0 };
    const bad = [];
    guardReads();
    for (const file of files) {
      hidden = file;
      const index = await build();
      const left = [...index.byFile.values()].find((module) => module.file === file);
      // The one name of a JSON file comes from its path.
      const isRead = !!left?.locals.length && path.extname(file) !== ".json";
      if (isRead) throw new Error(`The build read ${file} although nobody can.`);
      for (const name of asked) {
        if (name.file === file) continue;
        const now = await answer(api, index, root, name);
        const kind = await verdict(name, now, uses);
        counts[kind]++;
        if (!BAD.has(kind)) continue;
        const { text, source, full } = name;
        const away = path.relative(root, file).split(path.sep).join("/");
        bad.push({ kind, at: name.place, text, full: full.place, now, hidden: away, source });
      }
    }
    hidden = undefined;
    const report = { names: names.length, files: files.length, counts, bad };
    print(report);
    if (run.json) fs.writeFileSync(run.json, `${JSON.stringify(report, null, 2)}\n`);
    if (counts.denied + counts.wrong > run.failAbove) process.exitCode = 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
