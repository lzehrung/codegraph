// Which go-to-definition answers does a new build no longer give? Both builds are asked at every name of a project's
// syntax trees, so no compiler is needed. See "Compare two builds name by name" in CONTRIBUTING.md.
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { identifierSites } from "../../answer-snapshot-lib.mjs";

const USAGE = `usage: node scripts/accuracy/shared/lost.mjs <old-dist> <new-dist> <root> [options]
  --language id     ask only in files of one language
  --every n         ask every nth name
  --old-env K=V     environment of the old build (repeatable); --new-env for the new one
  --lists           check that no complete reference list of the new build lacks a use that goto finds
  --json file       write every lost and moved answer to a file
  --fail-above n    exit with 1 if more than n answers are lost`;

const SIDE_FLAG = "--side";
const EXAMPLES = 5;
const IMPORT_CLAUSES = new Set([
  "extern_crate_declaration",
  "future_import_statement",
  "import",
  "import_declaration",
  "import_from_statement",
  "import_header",
  "import_statement",
  "namespace_use_declaration",
  "use_declaration",
  "using_declaration",
  "using_directive",
]);

const compareText = (a, b) => Number(a > b) - Number(a < b);
// The first line of an error, without the folder of the project, which differs from machine to machine.
function messageOf(error, root) {
  const [line] = String(error?.message ?? error).split("\n", 1);
  return line.replaceAll("\\", "/").replaceAll(root.replaceAll("\\", "/"), ".");
}

// ---- One build, in a process of its own so that its environment and modules are its own. ----

async function openSide({ dist, root, language }) {
  const load = (name) => import(pathToFileURL(path.join(dist, name)).href);
  const [api, { ensureParsedContextForIndex }, { LANGUAGE_SUPPORTS, supportForFile }] = await Promise.all([
    load("index.js"),
    load("indexer/parsed-cache.js"),
    load("languages.js"),
  ]);
  if (language && !LANGUAGE_SUPPORTS.some((support) => support.id === language)) {
    throw new Error(`Unknown language: ${language}.`);
  }
  const index = await api.buildProjectIndex(root, { cache: "off", logLevel: "silent" });
  const relative = (file) => path.relative(root, file).split(path.sep).join("/");
  const modules = new Map([...index.byFile.values()].map((module) => [relative(module.file), module.file]));
  const side = { api, index, modules, relative, parse: (file) => ensureParsedContextForIndex(index, file) };

  const files = [];
  const unread = [];
  for (const name of [...modules.keys()].sort(compareText)) {
    const file = modules.get(name);
    // A build also indexes files that it has no grammar for, such as a Makefile: they hold no names.
    const support = supportForFile(file, index.languageExtensions);
    if (!support || (language && support.id !== language)) continue;
    let parsed;
    try {
      parsed = await side.parse(file);
    } catch (error) {
      unread.push([name, messageOf(error, root)]);
      continue;
    }
    files.push([name, identifierSites(parsed).map(({ line, column, text }) => [line, column, text])]);
  }
  const families = Object.entries(index.buildReport?.engine?.families ?? {});
  const engines = families.map(([family, { engine }]) => `${family}=${engine}`).sort(compareText);
  return { side, reply: { files, unread, engines } };
}

/** Why a complete list may lack this use without being wrong. */
function harmless(parsed, [line, column, name]) {
  if (name === "Self") return "Self";
  const start = { row: line - 1, column: column - 1 };
  let node = parsed.tree.rootNode.descendantForPosition(start, { row: line - 1, column });
  const { shorthandPropertyIdentifier, shorthandPropertyParent } = parsed.sup.nodeTypes;
  const isShorthand =
    shorthandPropertyIdentifier?.includes(node.type) ||
    (!!shorthandPropertyParent && node.parent?.type === shorthandPropertyParent);
  if (isShorthand) return "object or pattern shorthand";
  for (; node; node = node.parent) {
    if (IMPORT_CLAUSES.has(node.type)) return "name in its own import clause";
  }
  return undefined;
}

async function completeList(side, definition) {
  const { line, column } = definition.range.start;
  const found = await side.api.findReferences(side.index, { file: definition.file, line, column });
  if (found.status !== "ok" || found.referenceCoverage.state !== "complete") return null;
  return new Set(
    found.references.map(({ file, range }) => `${side.relative(file)}:${range.start.line}:${range.start.column}`),
  );
}

async function askSide(side, { root, files, lists }) {
  const answers = [];
  const seen = new Map();
  const check = lists ? { lists: 0, complete: 0, contradictions: [], harmless: {} } : undefined;
  for (const [source, sites] of files) {
    const file = side.modules.get(source) ?? path.join(root, source);
    for (const site of sites) {
      const [line, column, text] = site;
      let result;
      try {
        result = await side.api.goToDefinition(side.index, { file, line, column });
      } catch (error) {
        answers.push([null, `threw: ${messageOf(error, root)}`]);
        continue;
      }
      if (result.status !== "ok") {
        answers.push([null, result.reason]);
        continue;
      }
      const { definition } = result;
      const { start } = definition.range;
      const target = `${side.relative(definition.file)}:${start.line}:${start.column}`;
      answers.push([target]);
      const here = `${source}:${line}:${column}`;
      if (!check || definition.localName !== text || here === target) continue;
      let list = seen.get(target);
      if (list === undefined) {
        list = await completeList(side, definition);
        seen.set(target, list);
        check.lists++;
        if (list) check.complete++;
      }
      if (!list || list.has(here)) continue;
      const exception = harmless(await side.parse(file), site);
      if (exception) check.harmless[exception] = (check.harmless[exception] ?? 0) + 1;
      else check.contradictions.push({ file: source, line, column, name: text, target });
    }
  }
  return { answers, check };
}

function serveSide() {
  let side;
  process.on("disconnect", () => process.exit(0));
  process.on("message", async (message) => {
    try {
      if (message.type === "open") {
        const opened = await openSide(message);
        side = opened.side;
        process.send(opened.reply);
      } else process.send(await askSide(side, message));
    } catch (error) {
      process.send({ error: String(error?.message ?? error) });
    }
  });
}

// ---- The comparison. ----

function startSide(label, variables) {
  const env = { ...process.env, ...variables };
  const child = fork(fileURLToPath(import.meta.url), [SIDE_FLAG], {
    env,
    serialization: "advanced",
    windowsHide: true,
    stdio: ["ignore", 2, 2, "ipc"],
  });
  return {
    ask(message) {
      return new Promise((resolve, reject) => {
        const failed = (reason) => reject(new Error(`The ${label} build failed: ${reason}`));
        const exited = (code, signal) => failed(`its process ended (${signal ?? code}).`);
        child.once("exit", exited);
        child.once("message", (reply) => {
          child.off("exit", exited);
          if (reply.error) failed(reply.error);
          else resolve(reply);
        });
        child.send(message);
      });
    },
    stop() {
      if (child.connected) child.disconnect();
    },
  };
}

/** Both replies. A failure waits for the other side, so the same one is reported on every run. */
async function bothReplies(...asked) {
  const settled = await Promise.allSettled(asked);
  const failure = settled.find(({ status }) => status === "rejected");
  if (failure) throw failure.reason;
  return settled.map(({ value }) => value);
}

function environment(pairs = []) {
  return Object.fromEntries(
    pairs.map((pair) => {
      const split = pair.indexOf("=");
      if (split < 1) throw new Error(`Expected NAME=value, got "${pair}".`);
      return [pair.slice(0, split), pair.slice(split + 1)];
    }),
  );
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
      language: { type: "string" },
      every: { type: "string", default: "1" },
      "old-env": { type: "string", multiple: true },
      "new-env": { type: "string", multiple: true },
      lists: { type: "boolean", default: false },
      json: { type: "string" },
      "fail-above": { type: "string" },
    },
  });
  if (positionals.length !== 3) throw new Error(USAGE);
  const [oldDist, newDist, root] = positionals.map((value) => path.resolve(value));
  for (const dist of [oldDist, newDist]) {
    if (!fs.existsSync(path.join(dist, "index.js"))) {
      throw new Error(`No built package at ${dist}: index.js is missing. Pass the dist folder of a build.`);
    }
  }
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No project folder at ${root}.`);
  const failAbove = values["fail-above"];
  return {
    oldDist,
    newDist,
    root,
    language: values.language,
    every: wholeNumber(values.every, "--every", 1),
    oldEnv: environment(values["old-env"]),
    newEnv: environment(values["new-env"]),
    lists: values.lists,
    json: values.json,
    failAbove: failAbove === undefined ? Infinity : wholeNumber(failAbove, "--fail-above", 0),
  };
}

/** Every name that either build's syntax trees hold, in file and position order, then every nth of them. */
function samePositions(replies, every) {
  const files = new Map();
  for (const reply of replies) {
    for (const [file, sites] of reply.files) {
      let positions = files.get(file);
      if (!positions) files.set(file, (positions = new Map()));
      for (const site of sites) positions.set(`${site[0]}:${site[1]}`, site);
    }
  }
  let seen = 0;
  const asked = [];
  for (const file of [...files.keys()].sort(compareText)) {
    const sites = [...files.get(file).values()]
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .filter(() => seen++ % every === 0);
    if (sites.length) asked.push([file, sites]);
  }
  return asked;
}

function compare(files, before, after) {
  const counts = { same: 0, gained: 0, elsewhere: 0, lost: 0 };
  const lost = [];
  const elsewhere = [];
  let next = 0;
  for (const [file, sites] of files) {
    for (const [line, column, name] of sites) {
      const [old] = before[next];
      const [now, reason] = after[next++];
      if (old === now) counts.same++;
      else if (old === null) counts.gained++;
      else if (now === null) {
        counts.lost++;
        lost.push({ file, line, column, name, old, reason });
      } else {
        counts.elsewhere++;
        elsewhere.push({ file, line, column, name, old, now });
      }
    }
  }
  return { counts, lost, elsewhere };
}

/** Up to five rows, spread over the list so that they do not all come from one file. */
function examples(rows) {
  const stride = Math.ceil(rows.length / EXAMPLES);
  return rows.filter((_, i) => i % stride === 0);
}

function withSources(root, rows) {
  const files = new Map();
  for (const row of rows) {
    let lines = files.get(row.file);
    if (!lines) files.set(row.file, (lines = fs.readFileSync(path.join(root, row.file), "utf8").split("\n")));
    row.source = lines[row.line - 1].trim().slice(0, 160);
  }
  return rows;
}

function print(report) {
  const { names, engines, unread, counts, lost, elsewhere, check } = report;
  const out = [`names ${names}`];
  for (const label of ["old", "new"]) {
    if (engines[label].length) out.push(`${label} engines: ${engines[label].join(" ")}`);
    for (const [file, reason] of unread[label]) out.push(`${label} build could not read ${file}: ${reason}`);
  }
  out.push(Object.entries(counts).flat().join(" "));
  const extensions = Map.groupBy(lost, (row) => path.extname(row.file) || "(none)");
  if (lost.length) {
    const totals = [...extensions].sort(([a], [b]) => compareText(a, b));
    out.push(`lost by extension: ${totals.map(([extension, rows]) => `${extension} ${rows.length}`).join(", ")}`);
  }
  const groups = Map.groupBy(lost, (row) => `${path.extname(row.file) || "(none)"}: ${row.reason}`);
  const ordered = [...groups].sort(([a, x], [b, y]) => y.length - x.length || compareText(a, b));
  for (const [group, rows] of ordered) {
    out.push(`lost ${rows.length} ${group}`);
    for (const row of examples(rows)) {
      out.push(`  ${row.file}:${row.line}:${row.column} ${row.name} -> ${row.old} | ${row.source}`);
    }
  }
  if (elsewhere.length) out.push(`elsewhere ${elsewhere.length}`);
  for (const row of examples(elsewhere)) {
    out.push(`  ${row.file}:${row.line}:${row.column} ${row.name} -> ${row.old}, now ${row.now} | ${row.source}`);
  }
  if (check) {
    out.push(`lists ${check.lists} complete ${check.complete} contradictions ${check.contradictions.length}`);
    for (const [exception, count] of Object.entries(check.harmless).sort(([a], [b]) => compareText(a, b))) {
      out.push(`  harmless, ${exception}: ${count}`);
    }
    for (const row of examples(check.contradictions)) {
      out.push(`  ${row.file}:${row.line}:${row.column} ${row.name} -> ${row.target} misses it | ${row.source}`);
    }
  }
  console.log(out.join("\n"));
}

async function main(argv) {
  const run = options(argv);
  const { root, language, lists } = run;
  const old = startSide("old", run.oldEnv);
  const fresh = startSide("new", run.newEnv);
  try {
    const opened = await bothReplies(
      old.ask({ type: "open", dist: run.oldDist, root, language }),
      fresh.ask({ type: "open", dist: run.newDist, root, language }),
    );
    const files = samePositions(opened, run.every);
    const [before, after] = await bothReplies(
      old.ask({ type: "ask", root, files }),
      fresh.ask({ type: "ask", root, files, lists }),
    );
    const compared = compare(files, before.answers, after.answers);
    withSources(root, compared.lost);
    withSources(root, compared.elsewhere);
    const { check } = after;
    if (check) withSources(root, check.contradictions);
    const report = {
      names: before.answers.length,
      engines: { old: opened[0].engines, new: opened[1].engines },
      unread: { old: opened[0].unread, new: opened[1].unread },
      ...compared,
      ...(check ? { check } : {}),
    };
    print(report);
    if (run.json) fs.writeFileSync(run.json, `${JSON.stringify(report, null, 2)}\n`);
    if (report.counts.lost > run.failAbove) process.exitCode = 1;
  } finally {
    old.stop();
    fresh.stop();
  }
}

if (process.argv[2] === SIDE_FLAG) serveSide();
else {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
