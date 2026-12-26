#!/usr/bin/env node
import fs from "node:fs";
import { compileCorpus, IMAGES } from "../../maintainer/compile-corpus.mjs";
import { packText, writeChanged } from "../shared/files.mjs";
import { inputDigest, inputRevision, textDigest } from "../shared/projects.mjs";
import { ANSWERS, lockFiles, projects, withProject } from "./projects.mjs";
import { ORACLE_FILE, sourceFiles } from "./schema.mjs";

const [pinned, destination = ANSWERS, ...extra] = process.argv.slice(2);
if (!pinned || extra.length) {
  throw new Error("Usage: node scripts/accuracy/go/generate.mjs <pinned-corpora> [answer-directory]");
}

const interrupt = new AbortController();
const stop = () => interrupt.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  const output = new Map();
  const repos = projects(pinned);
  const sets = [];
  for (const project of repos) {
    await withProject(project, async (root) => {
      const files = sourceFiles(root);
      const entry = {
        id: project.id,
        source: project.dir ?? project.id,
        commit: inputRevision(project),
        inputSha256: inputDigest(root, [...files, ...lockFiles(root)]),
        variants: [],
      };
      for (const tags of project.tags) {
        if (interrupt.signal.aborted) throw new Error("Go answer regeneration interrupted.");
        const name = tags || "default";
        const file = `${project.id}.${name}.json.gz`;
        let text = "";
        const exit = await compileCorpus(["go-answers", root, tags], {
          out: (chunk) => (text += chunk),
          signal: interrupt.signal,
        });
        if (exit) throw new Error(`Go oracle failed for ${project.id}/${name} (exit ${exit}).`);
        const data = JSON.parse(text); // compileCorpus publishes only schema-validated data.
        const production = data.production.sites.length;
        const testView = data.tests?.sites.length ?? 0;
        entry.variants.push({ file, tags, production, testView, answerSha256: textDigest(text) });
        output.set(file, packText(text));
        console.log(`${project.id}/${name}: ${production} production sites, ${testView} test-view sites`);
      }
      sets.push(entry);
    });
  }
  const collectorSha256 = textDigest(fs.readFileSync(new URL(ORACLE_FILE, import.meta.url), "utf8"));
  const manifest = { version: 1, image: IMAGES.go, collectorSha256, sets };
  output.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  const { changed, bytes } = writeChanged(destination, output);
  console.log(`${output.size} files (${changed} changed, ${bytes} bytes)`);
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
