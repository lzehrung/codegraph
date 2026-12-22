import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { fenceExample, normalizeExample, updateExampleBlocks } from "./doc-examples-lib.mjs";
import { createExamplePrivacyGuard } from "./doc-examples-privacy.mjs";
import { runExampleNode } from "./doc-examples-runtime.mjs";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function run(mode) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-doc-examples-"));
  try {
    // Producers may use only committed repository inputs and files they create in scratch.
    // Copy committed fixtures into scratch before pointing any Codegraph command or API at them.
    const validate = createExamplePrivacyGuard();
    const producer = fileURLToPath(new URL("doc-examples-produce.mjs", import.meta.url));
    runExampleNode([producer], scratch);
    const registry = JSON.parse(fs.readFileSync(path.join(scratch, "examples.json"), "utf8"));
    const pages = new Map();
    const style = await resolveConfig(path.join(root, "package.json"), {
      config: path.join(root, ".prettierrc.json"),
    });
    for (const example of registry) {
      if (!pages.has(example.page)) pages.set(example.page, []);
      pages.get(example.page).push(example);
    }
    const updates = [];
    for (const [page, examples] of pages) {
      const file = path.join(root, page);
      try {
        const entries = new Map();
        for (const { id, language, text: output, failed } of examples) {
          if (entries.has(id)) throw new Error(`Duplicate registry id ${id}.`);
          if (failed) throw new Error(`example:${id}: producer failed.`);
          const text = normalizeExample(output, { tempRoot: scratch });
          if (!text) throw new Error(`example:${id}: the producer returned no text.`);
          const block = (await format(fenceExample(language, text), { ...style, parser: "markdown" })).trimEnd();
          validate(id, block);
          entries.set(id, block);
        }
        const update = updateExampleBlocks(fs.readFileSync(file, "utf8"), entries, {
          validateExisting: mode === "--check" ? validate : undefined,
        });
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
