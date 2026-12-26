/**
 * Runs Vitest's default discovery with the Rust switch on or off. Only the
 * switched-on run skips the suites below; the off run covers them too.
 *
 *   node scripts/test-engine.mjs <rust|off> [vitest options]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Exact names keep a new suite in both runs unless it is explicitly excluded.
const UNNEEDED_WITH_RUST = [
  // These check documentation text, generation helpers, or compilation of examples, not engine answers.
  "doc-examples-tour.test.ts",
  "doc-examples.test.ts",
  "docs-examples.test.ts",
  "markdown-link-validation.test.ts",
  // These test maintainer scripts, not the engine those scripts may invoke in production.
  "codegraph-pre-merge.test.ts",
  "compile-corpus.test.ts",
  "merge-pr-script.test.ts",
  "security-production-audit.test.ts",
  // These compare TypeScript's module-record encoding and worker extraction with its main-thread path.
  "module-records.test.ts",
  // These check release artifacts and workflow behavior, not the source checkout's engine.
  "certification-assembly.test.ts",
  "certification-package-contract.test.ts",
  "certification-package-smoke.test.ts",
  "certification-release-workflow.test.ts",
  "certification-report.test.ts",
  "change-records.test.ts",
  "publish-release-candidates.test.ts",
  "publish-release-resume-evidence.test.ts",
  "release-process.test.ts",
  "release-script.test.ts",
];

const [engine, ...options] = process.argv.slice(2);
if (engine !== "rust" && engine !== "off") {
  console.error("usage: node scripts/test-engine.mjs <rust|off> [vitest options]");
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const env = { ...process.env };
if (engine === "rust") env.CODEGRAPH_ENGINE = "rust";
else delete env.CODEGRAPH_ENGINE;
const excludes = engine === "rust" ? UNNEEDED_WITH_RUST.flatMap((file) => ["--exclude", `tests/${file}`]) : [];
const { status } = spawnSync(process.execPath, [vitest, "run", ...excludes, ...options], {
  cwd: root,
  env,
  stdio: "inherit",
  windowsHide: true,
});
process.exit(status ?? 1);
