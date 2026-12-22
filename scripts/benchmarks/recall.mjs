import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { discoverPinnedAnswerRoots, pinnedAnswerManifest } from "../answer-snapshot-lib.mjs";

const SAMPLE_SIZE = 400;
const FLOOR_VERSION = 1;
const defaultCorpora = fileURLToPath(new URL("../../.local/pinned-corpora", import.meta.url));
const floorPath = new URL("./recall-floor.json", import.meta.url);
const { values: options } = parseArgs({
  options: {
    "corpus-dir": { type: "string" },
    check: { type: "boolean" },
    write: { type: "boolean" },
    help: { type: "boolean" },
  },
});

// Only a pinned checkout's tracked files can enter the disposable index root. In particular,
// do not copy its .git pointer, ignored caches, or working tree artifacts.
function copyTrackedFiles(source, root) {
  const tracked = execFileSync("git", ["-C", source, "ls-files", "--cached", "-z"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const created = new Set();
  for (const file of tracked.split("\0")) {
    if (!file) continue;
    const from = path.resolve(source, file);
    const relative = path.relative(source, from);
    if (path.isAbsolute(file) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error(`Unexpected tracked path: ${file}`);
    }
    if (!fs.lstatSync(from).isFile()) continue;
    const to = path.resolve(root, file);
    const parent = path.dirname(to);
    if (!created.has(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      created.add(parent);
    }
    fs.copyFileSync(from, to);
  }
}

// Duplicate captures of one token are not distinct declarations. The spelling must be unique
// among indexed declarations, not just among goto results (which would hide index misses).
function uniqueMemberNames(index, normalize) {
  const byName = new Map();
  for (const { locals } of index.byFile.values()) {
    for (const def of locals) {
      const name = normalize(def.localName);
      const existing = byName.get(name);
      if (existing === null) continue;
      if (!existing) byName.set(name, def);
      else if (
        existing.file !== def.file ||
        existing.range.start.line !== def.range.start.line ||
        existing.range.start.column !== def.range.start.column
      ) {
        byName.set(name, null);
      }
    }
  }
  const names = new Set();
  for (const [name, def] of byName) {
    if (def && !def.functionScoped && (def.kind === "function" || def.kind === "variable")) names.add(name);
  }
  return names;
}

async function sampleSites(index, root, corpus, support) {
  const { ensureParsedContextForIndex } = await import("../../dist/indexer/parsed-cache.js");
  const { getMemberAccessParts, isMemberAccessNode, isMemberReferencePropertyIdentifier, invokedMemberName } =
    await import("../../dist/util/member-access.js");
  const names = uniqueMemberNames(index, support.normalizeIdentifier);
  const candidates = [];
  const files = [...index.byFile.values()].map(({ file }) => file).sort();
  for (const file of files) {
    const extension = path.extname(file);
    const primarySource = extension === corpus.touchExtension;
    const relatedSource = (support.id === "c" && extension === ".h") || (support.id === "ts" && extension === ".tsx");
    if (!primarySource && !relatedSource) continue;
    const { sup, tree, source } = await ensureParsedContextForIndex(index, file);
    const relative = path.relative(root, file).replaceAll(path.sep, "/");
    const seen = new Set();
    const nodes = [tree.rootNode];
    while (nodes.length) {
      const node = nodes.pop();
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) nodes.push(children[i]);
      if (!isMemberAccessNode(sup, node)) continue;
      const { object, property } = getMemberAccessParts(sup, node);
      if (!object || !property || !isMemberReferencePropertyIdentifier(sup, property.type)) continue;
      const name = sup.normalizeIdentifier(invokedMemberName(sup, property, source));
      if (!names.has(name) || seen.has(property.startIndex)) continue;
      seen.add(property.startIndex);
      const { row, column } = property.startPosition;
      candidates.push(`${relative}:${row + 1}:${column + 1}`);
    }
  }
  const count = candidates.length;
  const size = Math.min(SAMPLE_SIZE, count);
  if (!size) throw new Error(`${corpus.id} had no unique-name member uses in ${files.length} indexed files.`);
  const sites = Array.from({ length: size }, (_, i) => candidates[Math.floor((i * count) / size)]);
  return { count, sites };
}

async function measure(index, root, sample, goToDefinition) {
  let answers = "";
  for (const address of sample) {
    const match = /^(.+):(\d+):(\d+)$/.exec(address);
    if (!match) throw new Error(`Invalid recall sample position: ${address}`);
    const [, file, line, column] = match;
    const result = await goToDefinition(index, {
      file: path.join(root, file),
      line: Number(line),
      column: Number(column),
    });
    answers += result.status === "ok" ? "1" : "0";
  }
  return answers;
}

const share = (found, n) => `${((100 * found) / n).toFixed(1)}%`;
const foundCount = (answers) => answers.replaceAll("0", "").length;

async function run() {
  if (options.check && options.write) throw new Error("Choose --check or --write, not both.");
  const start = performance.now();
  const manifest = pinnedAnswerManifest();
  const input = path.resolve(options["corpus-dir"] ?? process.env.CODEGRAPH_CORPUS_DIR ?? defaultCorpora);
  const roots = discoverPinnedAnswerRoots(input, "", manifest);
  const floor = options.write ? undefined : JSON.parse(fs.readFileSync(floorPath, "utf8"));
  if (floor && floor.version !== FLOOR_VERSION) throw new Error("Unsupported recall floor version.");
  const { buildProjectIndex, goToDefinition } = await import("../../dist/index.js");
  const { supportForFileWithoutHeaderSample } = await import("../../dist/languages.js");
  const rows = [];
  const totals = new Map();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cg-recall-"));
  try {
    console.log("Pinned member goto: share found, not proof of correctness.");
    console.log("| Language | Corpus | Eligible uses | Sample | Found | Share found |");
    console.log("| --- | --- | ---: | ---: | ---: | ---: |");
    for (const [ordinal, corpus] of manifest.entries()) {
      const { directory, buildOptions } = roots[ordinal].projects[0];
      const root = path.join(scratch, corpus.id);
      copyTrackedFiles(directory, root);
      try {
        // Use the same single-process indexing as the fixture snapshot generators.
        const index = await buildProjectIndex(root, {
          ...buildOptions,
          cache: "off",
          threads: 1,
          useNativeWorkers: false,
          logLevel: "silent",
        });
        const support = supportForFileWithoutHeaderSample(`source${corpus.touchExtension}`);
        if (!support) throw new Error(`${corpus.id} has an unsupported source extension: ${corpus.touchExtension}`);
        const prior = floor?.corpora[ordinal];
        if (floor && (prior?.id !== corpus.id || prior.commit !== corpus.commit || prior.language !== support.id)) {
          throw new Error(`${corpus.id} has no matching pinned recall floor. Review and regenerate with --write.`);
        }
        if (prior && (!/^[01]+$/.test(prior.answers) || prior.answers.length !== prior.sites.length)) {
          throw new Error(`${corpus.id} has an invalid recall floor.`);
        }
        const { count, sites } = prior ?? (await sampleSites(index, root, corpus, support));
        const answers = await measure(index, root, sites, goToDefinition);
        const found = foundCount(answers);
        if (options.write)
          rows.push({ id: corpus.id, commit: corpus.commit, language: support.id, count, sites, answers });
        console.log(
          `| ${support.id} | ${corpus.id} | ${count} | ${sites.length} | ${found} | ${share(found, sites.length)} |`,
        );
        const total = totals.get(support.id) ?? { found: 0, previous: 0, sample: 0, losses: [] };
        total.found += found;
        total.sample += sites.length;
        if (prior) {
          total.previous += foundCount(prior.answers);
          if (options.check) {
            for (let i = 0; i < sites.length; i++) {
              if (prior.answers[i] === "1" && answers[i] === "0") total.losses.push(`${corpus.id}/${sites[i]}`);
            }
          }
        }
        totals.set(support.id, total);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    console.log("\n| Language | Found / sampled | Share found |");
    console.log("| --- | ---: | ---: |");
    for (const [lang, result] of totals) {
      console.log(`| ${lang} | ${result.found} / ${result.sample} | ${share(result.found, result.sample)} |`);
    }
    if (options.write) {
      fs.writeFileSync(floorPath, `${JSON.stringify({ version: FLOOR_VERSION, corpora: rows }, null, 2)}\n`);
    }
    if (options.check) {
      for (const [lang, { found, previous, sample, losses }] of totals) {
        if ((previous - found) * 100 <= sample) continue;
        console.error(
          `${lang}: ${share(previous, sample)} -> ${share(found, sample)} (more than one point below the floor).`,
        );
        for (const loss of losses) console.error(`  Lost answer: ${loss}`);
        process.exitCode = 1;
      }
    }
    console.log(`\nElapsed: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (options.help) {
  console.log("Usage: npm run recall -- [--corpus-dir <dir>] [--check | --write]");
  console.log("Uses CODEGRAPH_CORPUS_DIR or .local/pinned-corpora when --corpus-dir is absent.");
} else {
  try {
    await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
