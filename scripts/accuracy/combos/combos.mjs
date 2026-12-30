#!/usr/bin/env node
// Applies every rename that an engine calls safe in small programs that combine all forms of giving a name away, taking it
// and passing it on, and runs each program before and after. A rename is wrong if the program does something else then.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compileCorpus } from "../../maintainer/compile-corpus.mjs";
import { writeReport } from "../shared/files.mjs";
import { REPO, textDigest, withTempTree } from "../shared/projects.mjs";
import { csharpPrograms, runCsharp } from "./csharp.mjs";
import { goPrograms } from "./go.mjs";
import { javascriptPrograms } from "./javascript.mjs";
import { javaPrograms, kotlinPrograms, mixedJvmPrograms, runJvm, verifyJvmKinds } from "./jvm.mjs";
import { pythonPrograms } from "./python.mjs";
import { LISTED, unusedForms } from "./python-library.mjs";
import { WRITTEN_SYNTAX } from "./python-written.mjs";
import { allRustPrograms, checkRust, runRust } from "./rust.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SAMPLE = path.join(REPO, "tests/accuracy/combos.json");
/** The two sides of a run. Each program is asked with one of them by name, never with the default. */
const ENGINES = ["rust", "typescript"];
/** Each process needs about 400 MB. */
const JOBS = 12;
const PER_PROCESS = 100;
const SHOWN = 20;

/** Hands the items to processes that run a script of this directory, and gives all of their answers in order. */
async function inProcesses(script, args, items, engine = ENGINES[0], command = process.execPath) {
  const answers = [];
  const env = { ...process.env, NODE_NO_WARNINGS: "1", CODEGRAPH_ENGINE: engine };
  let next = 0;
  async function work() {
    while (next < items.length) {
      const first = next;
      next += PER_PROCESS;
      const child = spawn(command, [path.join(HERE, script), ...args], {
        env,
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      });
      child.stdin.end(JSON.stringify(items.slice(first, next)));
      const said = JSON.parse(await text(child.stdout));
      for (const [at, answer] of said.entries()) answers[first + at] = answer;
    }
  }
  await Promise.all(Array.from({ length: JOBS }, work));
  return answers;
}

const runJavascript = (programs) => inProcesses("run-javascript.mjs", [], programs);

/** Nothing for a program that stops with a mistake. */
async function runPython(programs) {
  const said = await inProcesses("run-python.py", [], programs, undefined, "python3");
  return said.map((printed) => printed ?? undefined);
}

/** Stops a run that would leave out something that Python can do with a container or an attribute. */
export function checkPython(programs) {
  const { status, stderr } = spawnSync("python3", [path.join(HERE, "python-names.py")], {
    input: JSON.stringify({ ...LISTED, written: WRITTEN_SYNTAX }),
    encoding: "utf8",
    windowsHide: true,
  });
  if (status) throw new Error(`The tables of Python forms do not fit:\n${stderr}`);
  const unused = unusedForms(programs.map(({ id }) => id));
  if (unused.length) throw new Error(`No program that runs has these forms: ${unused.join(", ")}`);
}

/** Nothing for a program that does not compile. */
function runGo(programs) {
  return withTempTree(async (root) => {
    const write = (file, content) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    };
    write("go.mod", "module example.test/combos\n\ngo 1.27.0\n");
    write("driver/main.go", fs.readFileSync(path.join(HERE, "run-go.go"), "utf8"));
    for (const [at, { files }] of programs.entries()) {
      const { "go.mod": _, ...sources } = files;
      for (const [file, content] of Object.entries(sources)) {
        write(
          `programs/p${at}/${file}`,
          content.replaceAll('"example.test/shop', `"example.test/combos/programs/p${at}`),
        );
      }
    }
    let said = "";
    const status = await compileCorpus(["go-run", root], { out: (part) => (said += part) });
    if (status) throw new Error(`The sealed Go runner failed (exit ${status})`);
    const answers = JSON.parse(said);
    return programs.map((_, at) => answers[`p${at}`]);
  });
}

export const LANGUAGES = {
  javascript: { programs: javascriptPrograms, run: runJavascript },
  go: { programs: goPrograms, run: runGo },
  python: { programs: pythonPrograms, run: runPython, check: checkPython },
  csharp: { programs: csharpPrograms, run: runCsharp, requireAll: true },
  rust: { programs: allRustPrograms, run: runRust, check: checkRust, requireAll: true },
  java: { programs: javaPrograms, run: runJvm, requireAll: true, jvm: true },
  kotlin: { programs: kotlinPrograms, run: runJvm, requireAll: true, jvm: true },
  "jvm-mixed": { programs: mixedJvmPrograms, run: runJvm, requireAll: true, jvm: true },
};

/**
 * The programs of `tests/accuracy/combos.test.ts`: one for each way that once failed, and others until every form takes part.
 * `proven` holds, for each one in Go and Python, the digests of its files after a rename that keeps what it prints.
 */
export const readSample = () => JSON.parse(fs.readFileSync(SAMPLE, "utf8"));
export const digestOf = (files) => textDigest(JSON.stringify(files)).slice(0, 12);

/** The programs that run, each with what it prints. */
export async function runningPrograms({ programs, run, requireAll = false }, isWanted = () => true) {
  const all = [...programs()].filter((program) => program && isWanted(program));
  const said = await run(all);
  const running = all.map((program, at) => ({ ...program, before: said[at] }));
  if (requireAll) {
    const broken = running.find(({ before, prints }) => before === undefined || before !== prints);
    if (broken)
      throw new Error(`Invalid generated program ${broken.id}: expected ${broken.prints}, got ${broken.before}`);
  }
  return running.filter(({ before, prints = before }) => before !== undefined && before === prints);
}

/** Whether a program does what it did. One that prints the name of something has to print the new one. */
function isKept({ before, named }, now, name, next) {
  return now === before || (named === name && now === before.replace(name, next));
}

/** What the engine behind `ask` offers for each program, and the offers that change what the program does. */
export async function judge(ask, programs, run) {
  const answers = await ask(programs);
  const offers = answers.flatMap(({ safe }, at) => safe.map((offer) => ({ program: programs[at], ...offer })));
  const changed = new Map(offers.map(({ program, files }) => [JSON.stringify(files), { ...program, files }]));
  const said = await run([...changed.values()]);
  const after = new Map([...changed.keys()].map((key, at) => [key, said[at]]));
  const [right, wrong] = [[], []];
  for (const { program, at, name, next, files } of offers) {
    const now = after.get(JSON.stringify(files)) ?? null;
    const offer = { id: program.id, at, name, next, before: program.before, after: now, files };
    (isKept(program, now, name, next) ? right : wrong).push(offer);
  }
  return { asked: answers.reduce((sum, each) => sum + each.asked, 0), right, wrong };
}

async function main() {
  const text = { type: "string" };
  const options = { language: text, engine: text, every: text, sample: { type: "boolean" }, "jvm-toolchain": text };
  const { values, positionals } = parseArgs({ allowPositionals: true, options });
  const [dist, output, ...extra] = positionals;
  const engines = ENGINES.filter((each) => (values.engine ?? each) === each);
  if (
    !dist ||
    !output ||
    extra.length ||
    !engines.length ||
    (values.language && !Object.hasOwn(LANGUAGES, values.language))
  ) {
    throw new Error(
      "Usage: node scripts/accuracy/combos/combos.mjs <dist> <report.json[.gz]> [--language javascript|go|python|csharp|rust|java|kotlin|jvm-mixed]\n" +
        "  [--engine rust|typescript] [--every <n>] [--sample] [--jvm-toolchain <directory>]\n" +
        "--sample only judges the programs of the test, and stores which renames of those in Go and Python are proven.",
    );
  }
  const sample = readSample();
  const reports = [];
  const toolchain = values["jvm-toolchain"];
  let checkedJvmKinds = false;
  for (const [language, implementation] of Object.entries(LANGUAGES)) {
    if ((values.language ?? language) !== language) continue;
    let { run } = implementation;
    const { check } = implementation;
    if (implementation.jvm) {
      if (!toolchain && values.language) throw new Error(`${language} combinations require --jvm-toolchain.`);
      if (!toolchain) continue;
      if (!checkedJvmKinds) await verifyJvmKinds(toolchain);
      checkedJvmKinds = true;
      run = (programs) => runJvm(toolchain, programs);
    }
    let turn = 0;
    const chosen = values.sample && sample[language];
    const isWanted = ({ id }) => (chosen ? chosen.includes(id) : turn++ % Number(values.every ?? 1) === 0);
    const running = await runningPrograms({ ...implementation, run }, isWanted);
    if (!values.sample && !values.every) check?.(running);
    for (const engine of engines) {
      const ask = (all) => inProcesses("ask.mjs", [path.resolve(dist)], all, engine);
      const { asked, right, wrong } = await judge(ask, running, run);
      reports.push({ language, engine, programs: running.length, asked, safe: right.length + wrong.length, wrong });
      const affected = new Set(wrong.map(({ id }) => id)).size;
      console.log(
        `${language}, ${engine}: ${running.length} programs, ${asked} renames asked, ${right.length + wrong.length} called safe, ` +
          `${wrong.length} of them wrong in ${affected} programs`,
      );
      for (const { id, at, name, next, before, after } of wrong.slice(0, SHOWN)) {
        console.log(`  ${id}: ${name} -> ${next} at ${at} gives ${after ?? "no program"} instead of ${before}`);
      }
      if (chosen && language !== "javascript" && engine === "rust") {
        const proven = Map.groupBy(right, ({ id }) => id);
        const digests = (id) => [...new Set((proven.get(id) ?? []).map(({ files }) => digestOf(files)))].sort();
        Object.assign(sample.proven, Object.fromEntries(chosen.map((id) => [id, digests(id).join(" ")])));
        fs.writeFileSync(SAMPLE, `${JSON.stringify(sample, null, 2)}\n`);
      }
    }
  }
  writeReport(output, { version: 1, engine: engines.join(" and "), reports });
  process.exitCode = reports.some(({ engine, wrong }) => engine === "rust" && wrong.length) ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
