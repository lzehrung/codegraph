import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { fenceExample, normalizeExample, updateExampleBlocks } from "./doc-examples-lib.mjs";
import { reviewExamples } from "./review-workflow-examples.mjs";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function run(mode) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-doc-examples-"));
  try {
    // Each producer returns text from a CLI command, API call, or script.
    const registry = [...reviewExamples({ root, scratch })];
    const pages = new Map();
    const style = await resolveConfig(path.join(root, "package.json"));
    for (const { id, page, language, run: produce } of registry) {
      if (!pages.has(page)) pages.set(page, new Map());
      const entries = pages.get(page);
      if (entries.has(id)) throw new Error(`${page}: duplicate registry id ${id}.`);
      let block;
      try {
        const text = normalizeExample(await produce(), { projectRoot: root, tempRoot: scratch });
        if (!text) throw new Error("The producer returned no text.");
        block = await format(fenceExample(language, text), { ...style, parser: "markdown" });
      } catch (error) {
        throw new Error(`${page}: example:${id}: ${error.message}`, { cause: error });
      }
      entries.set(id, block.trimEnd());
    }
    const updates = [];
    for (const [page, entries] of pages) {
      const file = path.join(root, page);
      try {
        const update = updateExampleBlocks(fs.readFileSync(file, "utf8"), entries);
        if (update.stale.length) updates.push({ ...update, file, page });
      } catch (error) {
        throw new Error(`${page}: ${error.message}`, { cause: error });
      }
    }
    if (!updates.length) {
      console.log("Documentation examples are current.");
      return;
    }
    if (mode === "--check") {
      for (const { page, stale } of updates) console.error(`${page}: stale examples: ${stale.join(", ")}`);
      console.error("Run npm run docs:examples to update them.");
      process.exitCode = 1;
    } else {
      for (const { file, page, stale, text } of updates) {
        fs.writeFileSync(file, text);
        console.log(`${page}: updated examples: ${stale.join(", ")}`);
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || !["--write", "--check"].includes(mode)) {
    throw new Error("Usage: node scripts/docs/doc-examples.mjs --write|--check");
  }
  await run(mode);
} catch (error) {
  console.error(`doc-examples: ${error.message}`);
  process.exitCode = 1;
}
