/**
 * Runs Vitest's default discovery with the Rust switch on or off. Only the
 * switched-on run skips the suites below; the off run covers them too.
 *
 *   node scripts/test-engine.mjs <rust|off> [vitest options]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEngine } from "./accuracy/shared/engine.mjs";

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
// A positive control even when Vitest is filtered: every ported language must answer a real build.
if (engine === "rust") process.env.CODEGRAPH_ENGINE = "rust";
else delete process.env.CODEGRAPH_ENGINE;
const api = await openEngine(path.join(root, "dist"));
const probe = fs.mkdtempSync(path.join(os.tmpdir(), "cg-engine-route-"));
try {
  const sources = {
    "route.go": "package route\nfunc Route() int { return 1 }\n",
    "route.ts": "export function typed(): number { return 1; }\n",
    "route.js": "export function plain() { return 1; }\n",
  };
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(probe, name), text);
  const files = Object.keys(sources).map((name) => path.join(probe, name));
  const index = await api.buildProjectIndexFromFiles(probe, files, { cache: "off", threads: 1, logLevel: "silent" });
  api.checkEngine(index, files, "test-engine positive control");
  for (const family of ["js", "go"]) {
    if (index.buildReport.engine.families[family].fallback) {
      throw new Error(`ENGINE_ROUTE test-engine positive control fell back for ${family}`);
    }
  }
} finally {
  fs.rmSync(probe, { recursive: true, force: true });
}
const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.CODEGRAPH_CACHE_DIR;
const excludes = engine === "rust" ? UNNEEDED_WITH_RUST.flatMap((file) => ["--exclude", `tests/${file}`]) : [];
const { status } = spawnSync(process.execPath, [vitest, "run", ...excludes, ...options], {
  cwd: root,
  env,
  stdio: "inherit",
  windowsHide: true,
});
process.exit(status ?? 1);
