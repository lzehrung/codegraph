/**
 * Runs the tests with one engine for every supported language family. `npm test` uses Rust where available.
 *
 *   rust   every suite with the Rust engine, also where the shell asks for the other one
 *   off    the TypeScript engine, without the suites that ask no engine
 *   guard  the TypeScript engine, only the suites about what it says of these languages (CI)
 *
 *   node scripts/test-engine.mjs <rust|off|guard> [vitest options]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEngine } from "./accuracy/shared/engine.mjs";

// Exact names keep a new suite in both runs unless it is explicitly excluded.
const WITHOUT_ENGINE = [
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

// That engine still reads these languages beside Vue, Svelte and Astro files and with an older addon. It changes no more,
// so these suites are enough: definitions, references, renames, calls, imports, and updates of a cache and a session.
const GUARD = [
  "angularjs-framework",
  "call-form-matrix.csharp",
  "call-form-matrix.go",
  "call-form-matrix.java",
  "call-form-matrix.js",
  "call-form-matrix.kotlin",
  "call-form-matrix.python",
  "call-form-matrix.rust",
  "call-form-matrix.ts",
  "call-form-matrix.tsx",
  "complete-by-proof",
  "cross-consumer-agreement",
  "csharp-binder-scopes",
  "csharp-discard-recovery",
  "csharp-global-usings-review",
  "csharp-tree",
  "declared-return-receivers",
  "declared-type-receivers",
  "edge-corpus",
  "function-scoped-locals",
  "go-blank-identifier",
  "go-unreadable-package-file",
  "go-workspace-resolution",
  "goto",
  "graph-navigation-parity",
  "java-import-resolution-regression",
  "jvm-ambiguous-package-declarers",
  "jvm-package-star-edges",
  "jvm-tree",
  "kotlin-extension-receiver",
  "kotlin-import-resolution-regression",
  "kotlin-lambda-receiver-scope",
  "kotlin-lambda-receiver",
  "kotlin-receiver-scope",
  "languages/callable-consumer-matrix",
  "languages/csharp",
  "languages/go",
  "languages/java",
  "languages/javascript",
  "languages/kotlin",
  "languages/python",
  "languages/rust",
  "languages/tsx",
  "languages/typescript",
  "loop-catch-shadow",
  "module-alias-shadowing",
  "monorepo-navigation",
  "python-absolute-imports",
  "python-attribute-defaults",
  "python-forms",
  "python-forward-annotations",
  "python-import-navigation",
  "python-namespace",
  "python-package-child-bindings",
  "python-rebound-names",
  "python-star-visibility",
  "python-target-declarations",
  "python-workspace",
  "receiver-call-edges",
  "receiver-ownership",
  "reference-candidates",
  "references",
  "rename-preview",
  "resolution",
  "rust-cargo-and-impl-navigation",
  "rust-go-zig-navigation",
  "rust-let-initializer",
  "rust-macro-name-uses",
  "rust-pattern-bindings",
  "rust-super-import-cache",
  "session-journey-ecma",
  "session-journey-go",
  "shared-wrong-claims",
  "type-hierarchy-language-parity",
  "typescript-javascript-navigation",
  "written-receivers",
];

const [engine, ...options] = process.argv.slice(2);
if (!["rust", "off", "guard"].includes(engine)) {
  console.error("usage: node scripts/test-engine.mjs <rust|off|guard> [vitest options]");
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
// A positive control even when Vitest is filtered: every ported language must answer a real build.
process.env.CODEGRAPH_ENGINE = engine === "rust" ? "rust" : "typescript";
const api = await openEngine(path.join(root, "dist"));
const probe = fs.mkdtempSync(path.join(os.tmpdir(), "cg-engine-route-"));
try {
  const sources = {
    "Route.cs": "class Route { }\n",
    "Route.java": "class Route { }\n",
    "Route.kt": "fun route() = Route()\n",
    "route.go": "package route\nfunc Route() int { return 1 }\n",
    "route.ts": "export function typed(): number { return 1; }\n",
    "route.js": "export function plain() { return 1; }\n",
    "route.py": "def script(): return 1\n",
    "route.rs": "pub fn route() -> i32 { 1 }\n",
  };
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(probe, name), text);
  const files = Object.keys(sources).map((name) => path.join(probe, name));
  const index = await api.buildProjectIndexFromFiles(probe, files, { cache: "off", threads: 1, logLevel: "silent" });
  api.checkEngine(index, files, "test-engine positive control");
  for (const family of ["js", "go", "python", "csharp", "jvm", "rust"]) {
    if (index.buildReport.engine.families[family].fallback) {
      throw new Error(`ENGINE_ROUTE test-engine positive control fell back for ${family}`);
    }
  }
} finally {
  fs.rmSync(probe, { recursive: true, force: true });
}
const selections = {
  rust: () => [],
  off: () => WITHOUT_ENGINE.flatMap((file) => ["--exclude", `tests/${file}`]),
  guard() {
    const files = GUARD.map((name) => `tests/${name}.test.ts`);
    // Vitest passes over a name that matches no file.
    for (const file of files) if (!fs.existsSync(path.join(root, file))) throw new Error(`No suite ${file}`);
    return files;
  },
};
const { status } = spawnSync(process.execPath, [vitest, "run", ...selections[engine](), ...options], {
  cwd: root,
  stdio: "inherit",
  windowsHide: true,
});
process.exit(status ?? 1);
