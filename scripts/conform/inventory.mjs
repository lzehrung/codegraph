import fs from "node:fs";
import path from "node:path";

export const repo = path.resolve(import.meta.dirname, "../..");

export function testFiles() {
  return fs
    .readdirSync(path.join(repo, "tests"), { recursive: true })
    .map((name) => `tests/${name.split(path.sep).join("/")}`)
    .filter((file) => file.endsWith(".test.ts") && !file.startsWith("tests/.tmp/"))
    .sort();
}

const rules = [
  [
    /^(cache-invalidation|module-records|warm-cache-import-resolution|java-import-resolution-regression|kotlin-import-resolution-regression|call-hierarchy-warm-query)$/u,
    "product",
    "Live cache, Git, worker or timing contract",
  ],
  [
    /^(cli-|mcp-|.*-cli\b|.*agent-tools|.*-exports$|core-package|viewer|esm-language)/u,
    "product",
    "Public surface, transport or output",
  ],
  [
    /worker|timing|deadline|performance|concurrency|event-loop|benchmark|^bench|^piscina|^pool-|^threads-|^pathological/u,
    "product",
    "Process, scheduling, timing or resource contract",
  ],
  [
    /^(agent-|session|impact|drift|review|refactor-plan|artifact|query-index|workspace|multi-root|shared-|search-|server-|sqlite|sql-|lifecycle|load-current|onboarding|links-|document-|markdown-link|chunk-|json-chunks|duplicate|graph-(compact|escaping|queries|reports|output)|project-|symlink-|aliased-|git|incremental-git|codegraph-config|root-preflight|subst-|pnpm-|mapped-link|cache-path|dotdot-|confined-|change[d]-|collections|file-view|report-file|logging|monorepo-boundary|handles|unused-|undocumented-|semantic-symbols|presets|graph-delta|config-cache|warm-cache-failed|fixture-cleanliness|disk-cache|build-file-failures|native-(runtime|file-lock|cache|binding)|language-capability|runtime-identity|windows-|query$)/u,
    "product",
    "Live discovery, repository, session, storage or consumer contract",
  ],
  [
    /^(samples\/|accuracy|answer-|graph-(dependency|edge-snapshot)|build-native|certification|change-records|compile-|codegraph-pre|coverage|doc|ensure-dist|eslint|installer|language-check|merge-|package-|public-|publish|release|security-|source-structure|standalone|temp-|test-related|conform|call-form-matrix\.report|update-notice|affected|path-identity|atomic-|error-message)/u,
    "unrelated",
    "Tooling, packaging, sample or harness",
  ],
  [
    /^(native-(?!semantic-parity|graph-edgecases)|detailed-(graph-(?!call-edges)|symbol-native)|cache-key|compact-index|caller-context-cache|incremental-plan|manifest-same-stat|module-cache|snapshot-row|query-syntax-|parsed-cache|parser-efficiency|navigation-resolve-package-reads|language-extension-reparse|thin-project|reference-candidates|analysis-summary|c-family-declaration-use-cache|swift-owner-memo|resolution-(probes|cache)|fs-probe)/u,
    "invariant",
    "Internal parser, invalidation, cache or fault invariant",
  ],
];

/** Whether a recording runs a test file (`captured`), or why it does not. A recording keeps this for every file. */
export function disposition(file) {
  const stem = file.slice(6, -8);
  for (const [pattern, fate, reason] of rules) if (pattern.test(stem)) return { fate, reason };
  const source = fs.readFileSync(path.join(repo, file), "utf8");
  if (
    /\b(?:createTestIndex\w*|buildProjectIndex\w*|buildGraphDelta|buildSymbolGraph\w*|goToDefinition\w*|findReferences\w*|collectGraph|previewRename\w*|createAgentSession|warmMatchingCold|runLanguageTests|WARM_BUILDS|coldSnapshot|warmBuildsWith|withMemberSelectorFixture|withBatch3Fixture)\b|call-form-matrix\/harness/u.test(
      source,
    )
  ) {
    return { fate: "captured", reason: "In-process engine calls; retain Vitest assertions" };
  }
  return { fate: "invariant", reason: "Direct helper or source-only invariant outside index replay" };
}
