/**
 * Runs the suites whose answers come from the Rust engine when `CODEGRAPH_ENGINE=rust` selects it: with the switch on, or with it off to compare.
 *
 *   node scripts/test-engine.mjs <rust|off> [vitest options]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The beginnings of the names of the test files: caches, sessions and updates, the scenarios, and what the engines say. */
const SUITES =
  `agent-session answer-snapshot build-native c-family-declaration-use-cache cache call-form-matrix.go call-form-matrix.js
  call-form-matrix.ts call-hierarchy-warm caller cli-cache cli-compile cli-current compact compilation config detailed-graph-snapshot
  detailed-symbol disk edge-corpus engine-differences export-cache fs graph-adjacency graph-dependency graph-edge incremental index-manifest
  lifecycle manifest mcp module-cache native parsed path-identity query-index raw resolution-cache rust-engine rust-super session shared-owner
  snapshot source-structure sqlite symlink thin warm`.split(/\s+/);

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
const files = SUITES.map((name) => `tests/${name}`);
const { status } = spawnSync(process.execPath, [vitest, "run", ...files, ...options], {
  cwd: root,
  env,
  stdio: "inherit",
  windowsHide: true,
});
process.exit(status ?? 1);
