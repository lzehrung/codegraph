import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reviewExamples } from "./review-workflow-examples.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scratch = process.cwd();
const examples = [];
for (const { id, page, language, run } of reviewExamples({ root, scratch })) {
  try {
    examples.push({ id, page, language, text: await run() });
  } catch {
    // Do not forward producer exceptions: subprocess output may contain private data.
    examples.push({ id, page, failed: true });
    break;
  }
}
fs.writeFileSync(path.join(scratch, "examples.json"), JSON.stringify(examples));
