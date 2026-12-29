#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { rustPrograms } from "../combos/rust.mjs";
import { DEFAULT_ANSWER_CACHE, storeCachedAnswer } from "../shared/answer-cache.mjs";
import { encodeAnswers, FORMAT_VERSION } from "../shared/answers.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { textDigest } from "../shared/projects.mjs";
import { ANSWERS, inputSha, judgeSha, MANIFEST, projectInput, projects, runJudge, TOOLCHAIN } from "./projects.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
});
const [pinned, output, only, ...extra] = positionals;
if (!pinned || !output || extra.length) {
  throw new Error(
    "Usage: node scripts/accuracy/rust/generate.mjs <pinned-corpora> <output-directory> [project|small|programs] [--cache-dir DIR]",
  );
}
const generated = [...rustPrograms()].map((program) => ({ ...program, id: `program-${program.id}` }));
const selected = [...(await projects(pinned)), ...generated].filter(({ id, commit }) => {
  if (!only) return true;
  if (only === "small") return !commit && !id.startsWith("program-");
  if (only === "programs") return id.startsWith("program-");
  return id === only;
});

/** Give each generated program its own dependency-free crate. The shared
 * workspace lets the analyzer load its toolchain inputs once per batch. */
async function collectBatch(inputs) {
  const split = inputs.findIndex(({ id }) => id.startsWith("program-"));
  if (split < 0 || inputs.length - split === 1) return runJudge("answers", inputs);
  const programs = inputs.slice(split);
  const files = {};
  const members = programs.map((_, i) => `case_${i.toString().padStart(3, "0")}`);
  files["Cargo.toml"] = `[workspace]\nresolver = "3"\nmembers = ${JSON.stringify(members)}\n`;
  for (const [i, { files: program }] of programs.entries()) {
    if (Object.keys(program).length !== 2 || program["Cargo.toml"] !== MANIFEST || !program["src/main.rs"]) {
      throw new Error("Rust program answer batch requires independent one-file programs");
    }
    files[`${members[i]}/Cargo.toml`] = MANIFEST.replace('"probe"', `"${members[i]}"`);
    files[`${members[i]}/src/main.rs`] = program["src/main.rs"];
  }
  const combined = projectInput({ id: "generated-workspace", files });
  const answer = await runJudge("answers", [...inputs.slice(0, split), combined]);
  const joined = answer.result.pop();
  if (joined.cargo.reason || joined.cargo.targets !== programs.length || joined.files.length !== programs.length) {
    throw new Error("Rust program answer workspace did not load all programs");
  }
  const sources = joined.files.map((file) => ({ file, sites: [], declarations: [] }));
  const local = ([file, ...place], src) => {
    if (file !== src) throw new Error("Rust analyzer bound one combination to another");
    return [0, ...place];
  };
  for (const site of joined.sites) {
    const file = site.at[0];
    const { at, targets, alternates } = site;
    sources[file].sites.push({
      ...site,
      at: local(at, file),
      targets: targets.map((p) => local(p, file)),
      alternates: alternates.map((p) => local(p, file)),
    });
  }
  for (const { at, optional } of joined.declarations) {
    const file = at[0];
    sources[file].declarations.push({ at: local(at, file), optional: optional.map((p) => local(p, file)) });
  }
  for (const [i, data] of sources.entries()) {
    if (data.file !== `${members[i]}/src/main.rs`) throw new Error("Unexpected Rust program answer file order");
    const { sites, declarations } = data;
    answer.result.push({ files: ["src/main.rs"], sites, declarations, cargo: { ...joined.cargo, targets: 1 } });
  }
  return answer;
}

if (!selected.length) throw new Error("No matching Rust projects.");
if (path.resolve(output) === path.resolve(ANSWERS)) throw new Error("Generate Rust answers in scratch, not in Git.");
const sets = [];
const outputs = [];
let tools;
const digest = judgeSha();
const started = performance.now();
for (let off = 0; off < selected.length; off += 20) {
  const batch = selected.slice(off, off + 20);
  const inputs = batch.map(projectInput);
  const answer = await collectBatch(inputs);
  tools ??= answer.tools;
  if (JSON.stringify(answer.tools) !== JSON.stringify(tools))
    throw new Error("Rust toolchain changed during generation");
  for (const [i, { id, commit }] of batch.entries()) {
    const { files, sites, declarations } = answer.result[i];
    const data = { files, sites, declarations };
    const encoded = encodeAnswers({ ...data, tools });
    const unknown = sites.reduce((count, site) => count + Number(!!site.unknown), 0);
    const file = id === "handwritten" ? `${id}.json.gz` : undefined;
    const answerSha256 = file ? textDigest(encoded) : storeCachedAnswer(values["cache-dir"], encoded);
    sets.push({
      id,
      commit,
      inputSha256: inputSha(inputs[i]),
      answerSha256,
      file,
      files: data.files.length,
      names: data.sites.length,
      declarations: data.declarations.length,
      unknown,
    });
    if (file) outputs.push([file, packText(encoded)]);
  }
  console.log(`Rust answers ${sets.length}/${selected.length}`);
}
if (judgeSha() !== digest) throw new Error("Rust judge changed while collecting answers.");
const manifest = { version: FORMAT_VERSION, tools, image: TOOLCHAIN, judgeSha256: digest, view: "linux-test-default" };
const header = JSON.stringify(manifest, null, 2).slice(0, -2);
const rows = sets.map((set) => `    ${JSON.stringify(set)}`).join(",\n");
outputs.push(["manifest.json", Buffer.from(`${header},\n  "sets": [\n${rows}\n  ]\n}\n`)]);
const { changed, bytes } = writeChanged(path.resolve(output), outputs);
console.log(
  `${sets.length} Rust sets, ${bytes} bytes, ${changed} changed, ${((performance.now() - started) / 1000).toFixed(1)} s`,
);
