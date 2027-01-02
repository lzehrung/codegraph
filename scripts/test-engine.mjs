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

// That engine still has older rules for C, C++, C#, CSS, Java, Kotlin, Less, Ruby, Rust, SCSS, SQL, Terraform and Zig. They change no more, so these suites are enough:
// definitions, references, renames, calls, imports, and updates of a cache and a session.
const GUARD = [
  "c-cpp-swift-navigation",
  "call-form-matrix.cpp",
  "languages/c",
  "languages/cpp",
  "languages/css",
  "languages/less",
  "languages/scss",
  "languages/cpp-module-incremental",
  "call-form-matrix.csharp",
  "call-form-matrix.java",
  "call-form-matrix.kotlin",
  "call-form-matrix.ruby",
  "call-form-matrix.rust",
  "call-form-matrix.zig",
  "complete-by-proof",
  "cross-consumer-agreement",
  "csharp-binder-scopes",
  "csharp-discard-recovery",
  "csharp-global-usings-review",
  "csharp-tree",
  "declared-return-receivers",
  "declared-type-receivers",
  "edge-corpus",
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
  "languages/java",
  "languages/kotlin",
  "languages/ruby",
  "languages/rust",
  "languages/sql",
  "languages/terraform",
  "languages/zig",
  "loop-catch-shadow",
  "module-alias-shadowing",
  "monorepo-navigation",
  "receiver-call-edges",
  "receiver-ownership",
  "reference-candidates",
  "references",
  "rename-preview",
  "resolution",
  "ruby-default-values",
  "ruby-local-operand-references",
  "ruby-method-symbol-references",
  "ruby-owner-and-capture-references",
  "ruby-php-navigation",
  "ruby-reader-operands",
  "ruby-receiver-and-reopen",
  "ruby-reference-safety",
  "ruby-singleton-and-redefinition",
  "rust-cargo-and-impl-navigation",
  "rust-go-zig-navigation",
  "rust-let-initializer",
  "rust-macro-name-uses",
  "rust-pattern-bindings",
  "rust-super-import-cache",
  "shared-wrong-claims",
  "terraform-rename-safety",
  "type-hierarchy-language-parity",
  "written-receivers",
  "zig-parameters",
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
    "route.c": "int c_route(void) { return 1; }\n",
    "route.cpp": "int cpp_route() { return 1; }\n",
    "Route.cs": "class Route { }\n",
    "Route.java": "class Route { }\n",
    "Route.kt": "fun route() = Route()\n",
    "route.go": "package route\nfunc Route() int { return 1 }\n",
    "route.ts": "export function typed(): number { return 1; }\n",
    "route.js": "export function plain() { return 1; }\n",
    "route.py": "def script(): return 1\n",
    "route.rb": "def route = 1\n",
    "route.rs": "pub fn route() -> i32 { 1 }\n",
    "route.css": ".route { color: red; }\n",
    "route.less": ".route { color: red; }\n",
    "route.scss": "$route: 1;\n",
    "route.sql": "create table route (id int);\n",
    "route.tf": 'variable "route" {}\n',
    "route.zig": "pub fn route() i32 { return 1; }\n",
  };
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(probe, name), text);
  const files = Object.keys(sources).map((name) => path.join(probe, name));
  const index = await api.buildProjectIndexFromFiles(probe, files, { cache: "off", threads: 1, logLevel: "silent" });
  api.checkEngine(index, files, "test-engine positive control");
  for (const family of [
    "cfamily",
    "js",
    "go",
    "python",
    "csharp",
    "jvm",
    "ruby",
    "rust",
    "scss",
    "sql",
    "terraform",
    "zig",
  ]) {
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
