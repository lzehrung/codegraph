import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { nativeRequiredSuites } from "./run-native-required-tests.mjs";

const consumerCore = [
  "tests/goto.test.ts",
  "tests/references.test.ts",
  "tests/native-semantic-parity.test.ts",
  "tests/scope-node-tables.test.ts",
  "tests/source-structure.test.ts",
  "tests/cross-consumer-agreement.test.ts",
  // Every language's corpus markers: a shared indexing change can move another language's answer.
  "tests/edge-corpus.test.ts",
];
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies",
  "overrides",
];

// Language suite, call-form runner (if any), and additional exact path tokens.
const languages = [
  ["adoc", null],
  ["astro", null],
  ["c", "c", "c-family"],
  ["cpp", "cpp", "c-family"],
  ["csharp", "csharp"],
  ["css", null],
  ["go", "go"],
  ["hbs", null],
  ["html", null],
  ["java", "java", "jvm"],
  ["javascript", "js", "js-family", "ecmascript"],
  ["kotlin", "kotlin", "jvm"],
  ["less", null],
  ["markdown", null],
  ["mdx", null],
  ["php", "php"],
  ["python", "python"],
  ["rst", null],
  ["ruby", "ruby"],
  ["rust", "rust"],
  ["scss", null],
  ["sql", null],
  ["svelte", null],
  ["swift", "swift"],
  ["terraform", null],
  ["tsx", "tsx", "js-family", "ecmascript"],
  ["typescript", "ts", "js-family", "ecmascript"],
  ["vue", null],
  ["zig", "zig"],
].map(([language, matrix, ...aliases]) => {
  const tokens = [language, matrix, ...aliases].filter(Boolean).join("|");
  return {
    language,
    matrix,
    matches: new RegExp(`(?:^|[/_.-])(?:${tokens})(?=$|[/_.-])`),
    // A top-level suite named for the language or an alias: tests/<token>.test.ts or tests/<token>-*.test.ts.
    suite: new RegExp(`^tests/(?:${tokens})(?:-[^/]*)?\\.test\\.ts$`),
  };
});

const extensions = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];
const tsSubstitutions = new Map([
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
]);

function resolveImport(file, specifier, files) {
  const name = specifier.split(/[?#]/, 1)[0];
  let target;
  if (name === "@lzehrung/codegraph") target = "src/index.ts";
  else if (name.startsWith("@/")) target = path.posix.join("src", name.slice(2));
  else if (name.startsWith("./") || name.startsWith("../")) target = path.posix.join(path.posix.dirname(file), name);
  else return;
  if (files.has(target)) return target;

  const ext = path.posix.extname(target);
  if (ext) {
    const stem = target.slice(0, -ext.length);
    for (const suffix of tsSubstitutions.get(ext) ?? []) {
      const candidate = stem + suffix;
      if (files.has(candidate)) return candidate;
    }
    return;
  }
  for (const stem of [target, `${target}/index`]) {
    for (const suffix of extensions) {
      if (files.has(stem + suffix)) return stem + suffix;
    }
  }
}

function importReader(files, readFile) {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) {
      const deps = [];
      const text = /\.[cm]?[jt]sx?$/.test(file) ? readFile(file) : undefined;
      if (text) {
        for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
          const dependency = resolveImport(file, fileName, files);
          if (dependency) deps.push(dependency);
        }
      }
      cache.set(file, deps);
    }
    return cache.get(file);
  };
}

function isHelper(file) {
  return file.startsWith("tests/") && !file.endsWith(".test.ts");
}

function configFallback(file, readFile, readBaseManifest) {
  if (/^vitest\.config\.[^/]+$/.test(file)) return `test runner config: ${file}`;
  if (file === "packages/codegraph-native" || file.startsWith("packages/codegraph-native/")) {
    return `native package: ${file}`;
  }
  if (file === "package-lock.json") return `dependency lockfile: ${file}`;
  if (file !== "package.json" && !/^packages\/[^/]+\/package\.json$/.test(file)) return;
  const before = JSON.parse(readBaseManifest(file) ?? "{}");
  const after = JSON.parse(readFile(file) ?? "{}");
  if (dependencyFields.some((field) => !isDeepStrictEqual(before[field], after[field]))) {
    return `package dependencies: ${file}`;
  }
}

export function selectAffectedTests({ changedFiles, files, testFiles, readFile, readBaseManifest }) {
  const ordered = [...changedFiles].sort();
  const changed = new Set(ordered);
  const suites = new Set([...testFiles].sort());
  const selected = new Map();
  const full = (reason) => ({ full: true, selected: new Map([...suites].map((file) => [file, reason])) });
  const add = (file, reason) => {
    if (suites.has(file) && !selected.has(file)) selected.set(file, reason);
  };
  for (const file of changed) {
    const reason = configFallback(file, readFile, readBaseManifest);
    if (reason) return full(reason);
    add(file, "changed test");
  }

  // Keep deleted paths as possible import targets without counting them as runnable tests.
  const importsOf = importReader(new Set([...files, ...suites, ...changed]), readFile);
  const checkHelpers = ordered.some(isHelper);
  const helperFans = new Map();
  for (const test of suites) {
    const direct = importsOf(test);
    if (checkHelpers) {
      const seen = new Set();
      const queue = [...direct];
      for (const helper of queue) {
        if (!isHelper(helper) || seen.has(helper)) continue;
        seen.add(helper);
        if (changed.has(helper)) {
          const fans = (helperFans.get(helper) ?? 0) + 1;
          helperFans.set(helper, fans);
          if (fans * 2 > suites.size) return full(`shared test helper: ${helper} (used by more than half the suite)`);
          add(test, `test helper: ${helper}`);
        }
        queue.push(...importsOf(helper));
      }
    }
    if (selected.has(test)) continue;
    const dependency = direct.find((file) => changed.has(file));
    if (dependency) add(test, `direct import: ${dependency}`);
  }

  // Suites reach language code through the public entry point, so an import scan cannot find them.
  const addLanguageSuites = ({ language, suite }, reason) => {
    for (const test of suites) if (suite.test(test)) add(test, `language test (${language}): ${reason}`);
  };
  for (const file of changed) {
    if (!/^(?:src|tests)\//.test(file)) continue;
    const stem = file.slice(0, file.length - path.posix.extname(file).length);
    for (const entry of languages) {
      const { language, matrix, matches } = entry;
      if (!matches.test(stem)) continue;
      const reason = `${language} language: ${file}`;
      add(`tests/languages/${language}.test.ts`, reason);
      if (matrix) add(`tests/call-form-matrix.${matrix}.test.ts`, reason);
      if (file.startsWith("src/")) addLanguageSuites(entry, file);
    }
  }
  const coreChange = ordered.find((file) => /^src\/(?:indexer|graphs|util\/resolution|native)\//.test(file));
  if (coreChange) for (const test of consumerCore) add(test, `consumer core: ${coreChange}`);
  // The scope tables serve every language, and language suites reach them only through the public entry point.
  const sharedScopeChange = ordered.find((file) => /^src\/indexer\/scope(?:-[a-z]+)?\.ts$/.test(file));
  if (sharedScopeChange) for (const entry of languages) addLanguageSuites(entry, sharedScopeChange);
  // The delta mutation oracle reaches shared scope code through the public API.
  const scopeChange = ordered.find((file) => /^src\/indexer\/scope[.-]/.test(file));
  if (scopeChange) add("tests/graph-delta.test.ts", `scope delta oracle: ${scopeChange}`);
  const nativeChange = ordered.find(
    (file) => file.startsWith("src/native/") || file === "scripts/run-native-required-tests.mjs",
  );
  if (nativeChange) for (const test of nativeRequiredSuites) add(test, `native suite: ${nativeChange}`);

  return { full: false, selected };
}
