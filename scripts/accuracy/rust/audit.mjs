#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DEFAULT_ANSWER_CACHE } from "../shared/answer-cache.mjs";
import { textDigest } from "../shared/projects.mjs";
import { loadAnswers, readManifest } from "./answers.mjs";
import { projectInput, projects } from "./projects.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "cache-dir": { type: "string", default: DEFAULT_ANSWER_CACHE } },
});
const [pinned, ...extra] = positionals;
if (!pinned || extra.length)
  throw new Error("Usage: node scripts/accuracy/rust/audit.mjs <pinned-corpora> [--cache-dir DIR]");
const manifest = readManifest();
for (const project of (await projects(pinned)).filter(({ commit }) => commit)) {
  const { id, files } = project;
  const entry = manifest.sets.find((set) => set.id === id);
  if (!entry) throw new Error(`Missing Rust answer digest for ${id}`);
  const data = await loadAnswers(manifest, entry, projectInput(project), values["cache-dir"]);
  const source = data.files.map((file) => files[file].split("\n"));
  const show = ([file, line, col]) => [data.files[file], line, col, source[file][line - 1].trim()];
  const ranked = data.sites.map((site) => ({
    site,
    hash: textDigest(JSON.stringify(["rust-source-audit-v1", id, ...show(site.at).slice(0, 3)])),
  }));
  ranked.sort((a, b) => (a.hash < b.hash ? -1 : Number(a.hash > b.hash)));
  if (ranked.length < 50) throw new Error(`Not enough Rust answers for audit: ${id}`);
  for (const [i, { site }] of ranked.slice(0, 50).entries()) {
    console.log(
      JSON.stringify({
        project: id,
        sample: i + 1,
        at: show(site.at),
        name: site.name,
        targets: site.targets.map(show),
        reason: site.reason,
      }),
    );
  }
}
