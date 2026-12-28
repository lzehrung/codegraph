import { languageEntriesForPath } from "./test-related-languages.mjs";

const LANGUAGE_PATH =
  /^(?:src\/(?:languages\/|indexer\/(?!build-cache\/)|graphs\/|util\/resolution\/)|tests\/(?:languages\/|edge-corpus\/|samples\/|call-form-matrix[./]))/;
const SUPPORT_PATH =
  /^(?:(?:changes|docs|tests)\/|(?:AGENTS|CLAUDE|CONTRIBUTING|README|CHANGELOG|PUBLISHING)\.md$|src\/indexer\/build-cache\/epochs\/(?:core|language)\/[^/]+\.txt$)/;

export function reviewLanguageScope(files) {
  const families = new Map();
  let shared;
  for (const file of files) {
    let named = false;
    if (LANGUAGE_PATH.test(file)) {
      for (const { family } of languageEntriesForPath(file)) {
        named = true;
        if (!families.has(family)) families.set(family, file);
      }
    }
    if (!shared && !named && !SUPPORT_PATH.test(file)) shared = file;
  }
  return { families, shared };
}

export function reviewTimingCorpora(scope, pins, roots) {
  const targets = new Map(scope.families);
  if (scope.shared || !targets.size) {
    const reason = scope.shared ? `shared input ${scope.shared}` : "no language-specific input";
    targets.set("ecmascript", reason);
  }
  const result = [];
  const unmatched = [];
  for (const [family, reason] of targets) {
    // CPython is the larger Python workload. Other families have exactly one pin.
    const primary = family === "python" && pins.find(({ id }) => id === "cpython");
    const pin = primary || pins.find((pin) => pin.family === family);
    if (pin) result.push(timingProject(roots, pin, `${family}: ${reason}`));
    else unmatched.push(family);
  }
  if (unmatched.length) {
    const reason = `no pinned timing corpus for ${unmatched.join(", ")}; Hono fallback`;
    const representative = result.find(({ id }) => id === "hono");
    if (representative) representative.reason += `; ${reason}`;
    else
      result.push(
        timingProject(
          roots,
          pins.find(({ id }) => id === "hono"),
          reason,
        ),
      );
  }
  return result;
}

function timingProject(roots, { id, touchExtension }, reason) {
  const project = roots.find(({ name }) => name === id)?.projects[0];
  if (!project) throw new Error(`Review preparation stopped: no pinned timing project for ${id}`);
  return { id, directory: project.directory, buildOptions: project.buildOptions ?? {}, touchExtension, reason };
}

const CACHE_DIRECTORY =
  /^(?:src\/(?:indexer\/build-cache|mcp|native|agent\/query-index|util\/(?:project-files|resolution))|packages\/codegraph-native)\//;
const PARSED_CACHE_FILE = "src/indexer/parsed-cache.ts";
const CACHE_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "src/session.ts",
  "src/agent/session.ts",
  "src/agent/session-lifecycle.ts",
  "src/agent/watched-freshness.ts",
  "src/mcp.ts",
  "src/indexer/build-cache.ts",
  "src/indexer/build-index.ts",
  "src/indexer/incremental-plan.ts",
  PARSED_CACHE_FILE,
  "src/indexer/dependency-recorder.ts",
  "src/graphs/detailed-graph-reuse.ts",
  "src/graphs/symbol-graph-detailed/file-units.ts",
  "src/util/confined-file.ts",
  "src/util/discovery-path.ts",
  "src/util/fs-probe-cache.ts",
  "src/util/git.ts",
  "src/util/glob.ts",
  "src/util/include-roots.ts",
  "src/util/paths.ts",
  "src/util/project-file-facts.ts",
  "src/util/project-file-facts-types.ts",
  "src/util/project-files.ts",
  "src/util/resolution.ts",
  "src/util/workspace.ts",
]);
const CACHE_SURFACE = /^src\/(?:.*\/)?(?:[^/]*watcher[^/]*|resolver-environment|path-identity)\.[cm]?[jt]s$/;
const EPOCH_RECORD = /^src\/indexer\/build-cache\/epochs\/(?:core|language)\/[a-z0-9-]+\.txt$/;
const RUNTIME_PATH = /^(?:src|packages)\//;
const SCRIPT_PATH = /\.[cm]?[jt]sx?$/;
// Snapshot and manifest declarations in build-cache/ are already covered by CACHE_DIRECTORY.
const PERSISTED_TYPE_FILES = new Set([
  "src/indexer/types.ts",
  "src/graphs/symbol-graph.ts",
  "src/graphs/types.ts",
  "src/drift/types.ts",
]);
const CACHE_WORD = /WeakMap|memo|cache/i;
// Top-level declarations are unindented. Also count bare constructor continuation lines.
const MODULE_MAP = /^(?:\S.*\b|[ \t]*)new[ \t]+Map[ \t]*[<(]/;

export function isWarmParityGoal(text) {
  return /\bcold\b/i.test(text) && /\b(?:warm|reopen(?:ed|ing)?)\b/i.test(text);
}

function parsedCacheExports(contents) {
  const declaration = /^\s*export\s+(?:async\s+)?(?:class|const|function|interface|type)\s+(\w+)(?=[\s(<={:]|$)/;
  const names = [];
  for (const [line] of contents.matchAll(/^[ \t]*export\b.*/gm)) {
    const name = declaration.exec(line)?.[1];
    if (!name) throw new Error("unknown parsed-cache export declaration");
    names.push(name);
  }
  if (!names.length) throw new Error("no parsed-cache exports");
  return new RegExp(`\\b(?:${names.join("|")})\\b`);
}

function cacheLineReason(line, parsedExports) {
  const word = CACHE_WORD.exec(line)?.[0];
  if (word) return `changed line mentions ${word}`;
  if (MODULE_MAP.test(line)) return "module-level Map construction changed";
  const name = parsedExports.exec(line)?.[0];
  return name && `changed line names parsed-cache export ${name}`;
}

export async function reviewCacheScope(entries, readPatch, readHead) {
  const files = [];
  for (const [file, status] of entries) {
    if (status === "A" && EPOCH_RECORD.test(file)) continue;
    if (CACHE_FILES.has(file) || CACHE_DIRECTORY.test(file) || CACHE_SURFACE.test(file))
      return { path: `cache/discovery path ${file}` };
    if (RUNTIME_PATH.test(file)) files.push(file);
  }
  if (!files.length) return {};
  const opaque = files.find((file) => !SCRIPT_PATH.test(file));
  if (opaque) return { uncertainty: `cannot rule out a cache change in ${opaque}` };

  let change;
  let parsedExports;
  for (const file of files) {
    try {
      if (!["A", "M", "D"].includes(entries.get(file))) throw new Error("unknown change status");
      const patch = await readPatch(file);
      const hunk = patch.indexOf("\n@@ ");
      if (hunk < 0 || patch.includes("\0") || patch.includes("\ndiff --git ")) throw new Error("not one text patch");
      if (PERSISTED_TYPE_FILES.has(file)) change ??= `${file}: persisted type file changed`;
      if (change) continue;
      // The parsed-cache file is identical on both sides here: changing it already triggers the path gate.
      parsedExports ??= parsedCacheExports(await readHead(PARSED_CACHE_FILE));
      for (const [, line] of patch.slice(hunk).matchAll(/^[+-]([^\n]*)/gm)) {
        const reason = cacheLineReason(line, parsedExports);
        if (!reason) continue;
        change = `${file}: ${reason}`;
        break;
      }
    } catch {
      return { change, uncertainty: `cannot classify cache changes in ${file}` };
    }
  }
  return { change };
}

export function reviewMatrixScope(cache, goals, performance) {
  const workGoal = /\bwork(?:[- ]count)? (?:matrix|counts)\b/i.test(goals);
  const persistedGoal = /\bpersisted(?:[- ]data)? (?:matrix|mutation cases)\b/i.test(goals);
  const required = cache.path || cache.uncertainty || performance === "force";
  return {
    workGoal,
    persistedGoal,
    skipWork: required || workGoal ? "" : "No cache/discovery edit or work-matrix goal applies.",
    skipPersisted: required || persistedGoal ? "" : "No cache/discovery edit or persisted-data matrix goal applies.",
  };
}

export function reviewPinnedScope(scope, pins, supportsFamilies) {
  const all = (reason) => ({ families: [], corpora: pins.map(({ id }) => id), reason });
  if (!supportsFamilies) return all("the source snapshot producer does not support --families");
  if (scope.shared) return all(`shared input ${scope.shared}`);
  const families = [...scope.families.keys()].sort();
  if (!families.length) return all("no language-specific input");
  const unmatched = families.find((family) => !pins.some((pin) => pin.family === family));
  if (unmatched) return all(`no pinned answers for ${unmatched}; cannot narrow the comparison`);
  const corpora = pins.filter(({ family }) => scope.families.has(family)).map(({ id }) => id);
  return { families, corpora, reason: `affected families ${families.join(", ")}` };
}
