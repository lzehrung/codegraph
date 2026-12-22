import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkExamples } from "./benchmark-examples.mjs";
import { cachingExamples } from "./caching-examples.mjs";
import { chunkingExamples } from "./chunking-examples.mjs";
import { cliExamples } from "./cli-examples.mjs";
import { howItWorksExamples } from "./how-it-works-examples.mjs";
import { installExamples } from "./install-examples.mjs";
import { libraryExamples } from "./library-examples.mjs";
import { mcpExamples } from "./mcp-examples.mjs";
import { reviewExamples } from "./review-workflow-examples.mjs";
import { searchExamples } from "./search-examples.mjs";
import { createTour } from "./tour-project.mjs";
import { workflowExamples } from "./workflow-examples.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scratch = process.cwd();
const tour = createTour({ root, scratch, concurrency: 8 });
// Build every group before running any example, so the sample-project commands start while the first one is read.
// The groups with long chains of commands come first, so that they take their pool slots before the short ones.
const slow = [...cachingExamples({ tour }), ...benchmarkExamples({ tour, root, scratch })];
const entries = [
  ...reviewExamples({ root, scratch }),
  ...cliExamples({ tour }),
  ...mcpExamples({ tour }),
  ...workflowExamples({ tour }),
  ...searchExamples({ tour }),
  ...chunkingExamples({ tour }),
  ...libraryExamples({ tour }),
  ...howItWorksExamples({ tour }),
  ...installExamples({ tour }),
  ...slow,
];
const examples = [];
for (const { id, page, language, run } of entries) {
  try {
    examples.push({ id, page, language, text: await run() });
  } catch {
    // Do not forward producer exceptions: subprocess output may contain private data.
    examples.push({ id, page, failed: true });
    break;
  }
}
fs.writeFileSync(path.join(scratch, "examples.json"), JSON.stringify(examples));
