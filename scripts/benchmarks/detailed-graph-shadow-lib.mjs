// Edit templates and summaries for the detailed graph shadow compare (docs/plans/2026-11-28-incremental-detailed-graph.md,
// sections 5b and 5c): the corpus mutation matrix and seeded sequences in detailed-graph-shadow-matrix.mjs, and the
// shadow compare test over the sample and edge-corpus projects. Each edit works on one file's text and returns the new
// text, or `undefined` when the file has no place for it.

/** Language ids whose files the detailed passes read. */
export const CODE_LANGUAGES = new Set([
  "c",
  "cpp",
  "csharp",
  "go",
  "java",
  "js",
  "kotlin",
  "php",
  "python",
  "ruby",
  "rust",
  "svelte",
  "swift",
  "ts",
  "tsx",
  "vue",
  "zig",
]);

const HASH_COMMENT_LANGUAGES = new Set(["python", "ruby", "terraform"]);
const MARKUP_LANGUAGES = new Set(["html", "svelte", "vue"]);
const ECMASCRIPT_LANGUAGES = new Set(["js", "svelte", "ts", "tsx", "vue"]);

/** A comment line that no language reads as code, for the file's language. */
export function commentLine(language, text) {
  if (HASH_COMMENT_LANGUAGES.has(language)) return `# ${text}`;
  if (MARKUP_LANGUAGES.has(language)) return `<!-- ${text} -->`;
  if (language === "css") return `/* ${text} */`;
  if (language === "sql") return `-- ${text}`;
  return `// ${text}`;
}

/** The marker that comments out a code line; a single-file component's script takes `//`. */
function lineMarker(language) {
  return HASH_COMMENT_LANGUAGES.has(language) ? "# " : "// ";
}

/** One import, using, include, or require statement on a single line, per language. */
const IMPORT_LINE = {
  c: /^\s*#\s*include\s*"[^"]+"\s*$/,
  cpp: /^\s*#\s*include\s*"[^"]+"\s*$/,
  csharp: /^\s*(?:global\s+)?using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.]+)?\s*;\s*$/,
  ecmascript: /^\s*(?:import\b.*\bfrom\s*["'][^"']+["']|import\s*["'][^"']+["'])\s*;?\s*$/,
  java: /^\s*import\s+(?:static\s+)?[\w.*]+\s*;\s*$/,
  kotlin: /^\s*import\s+[\w.*`]+(?:\s+as\s+\w+)?\s*$/,
  php: /^\s*use\s+[\w\\]+(?:\s+as\s+\w+)?\s*;\s*$/,
  python: /^(?:from\s+[\w.]+\s+import\s+[^(\\#]+|import\s+[\w.]+(?:\s+as\s+\w+)?)$/,
  ruby: /^\s*require(?:_relative)?\s*\(?\s*["'][^"']+["']\s*\)?\s*$/,
  rust: /^\s*(?:pub\s+)?use\s+[^;{]+;\s*$/,
  swift: /^\s*(?:@testable\s+)?import\s+\w+\s*$/,
  zig: /^\s*(?:pub\s+)?const\s+\w+\s*=\s*@import\("[^"]+"\)\s*;\s*$/,
};

const GO_IMPORT_LINE = /^import\s+(?:[\w.]+\s+)?"[^"]+"\s*$/;
const GO_IMPORT_BLOCK_START = /^import\s*\(\s*$/;
const GO_IMPORT_SPEC = /^\s*(?:[\w.]+\s+)?"[^"]+"\s*$/;

/** The index of the first single-line import of `lines`; Go specs count only inside an import block. */
function importLineIndex(language, lines) {
  if (language === "go") {
    let inBlock = false;
    for (const [index, line] of lines.entries()) {
      if (GO_IMPORT_LINE.test(line)) return index;
      if (GO_IMPORT_BLOCK_START.test(line)) inBlock = true;
      else if (inBlock && /^\s*\)/.test(line)) inBlock = false;
      else if (inBlock && GO_IMPORT_SPEC.test(line)) return index;
    }
    return -1;
  }
  const pattern = ECMASCRIPT_LANGUAGES.has(language) ? IMPORT_LINE.ecmascript : IMPORT_LINE[language];
  return pattern ? lines.findIndex((line) => pattern.test(line)) : -1;
}

/** A star export or star import on one line. */
const STAR_LINE = {
  ecmascript: /^\s*export\s+\*\s+from\s*["'][^"']+["']\s*;?\s*$/,
  python: /^from\s+[\w.]+\s+import\s+\*\s*$/,
};

function starLineIndex(language, lines) {
  const pattern = ECMASCRIPT_LANGUAGES.has(language) ? STAR_LINE.ecmascript : STAR_LINE[language];
  return pattern ? lines.findIndex((line) => pattern.test(line)) : -1;
}

/** A declaration that publishes a name, and how to withdraw it, per language. */
const EXPORT_REMOVALS = [
  {
    languages: ECMASCRIPT_LANGUAGES,
    pattern:
      /^(\s*)export\s+((?:declare\s+|async\s+|abstract\s+)*(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+[A-Za-z_$])/m,
    replacement: "$1$2",
  },
  {
    languages: new Set(["csharp"]),
    pattern:
      /^(\s*)public\s+((?:static\s+|sealed\s+|abstract\s+|partial\s+|readonly\s+)*(?:class|interface|enum|struct|record)\s)/m,
    replacement: "$1internal $2",
  },
  {
    languages: new Set(["java"]),
    pattern: /^public\s+((?:final\s+|abstract\s+)*(?:class|interface|enum|record)\s)/m,
    replacement: "$1",
  },
  {
    languages: new Set(["kotlin"]),
    pattern: /^((?:data\s+|enum\s+|sealed\s+|abstract\s+|open\s+)*(?:fun|class|object|interface)\s)/m,
    replacement: "private $1",
  },
  { languages: new Set(["go"]), pattern: /^(func\s+(?:\([^)]*\)\s*)?)([A-Z])/m, replacement: "$1cg$2" },
  {
    languages: new Set(["rust"]),
    pattern: /^(\s*)pub\s+((?:async\s+|unsafe\s+|const\s+)*(?:fn|struct|enum|trait|type|mod)\s)/m,
    replacement: "$1$2",
  },
  { languages: new Set(["swift"]), pattern: /^(\s*)(?:public|open)\s+/m, replacement: "$1" },
  { languages: new Set(["zig"]), pattern: /^pub\s+((?:fn|const|var)\s)/m, replacement: "$1" },
];

/** A class header's base clause, per language; the edit keeps the two captured parts around it. */
const BASE_CLAUSES = {
  csharp: /^(\s*(?:\w+\s+)*class\s+\w+(?:<[^>]*>)?)\s*:\s*[\w.<>, ]+?(\s*(?:\{|where\b|$))/m,
  ecmascript:
    /^(\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+\w+(?:<[^>]*>)?)\s+extends\s+[\w.]+(?:<[^>]*>)?(\s)/m,
  java: /^(\s*(?:\w+\s+)*class\s+\w+(?:<[^>]*>)?)\s+extends\s+[\w.<>]+(\s)/m,
  kotlin: /^(\s*(?:\w+\s+)*class\s+\w+(?:\([^)]*\))?)\s*:\s*[\w.<>]+(?:\([^)]*\))?(\s*(?:\{|$))/m,
  php: /^(\s*(?:\w+\s+)*class\s+\w+)\s+extends\s+[\w\\]+(\s)/m,
  python: /^(\s*class\s+\w+)\([^)]*\)(\s*:)/m,
  ruby: /^(\s*class\s+[\w:]+)\s*<\s*[\w:]+(\s*$)/m,
  swift: /^(\s*(?:\w+\s+)*class\s+\w+)\s*:\s*[\w., ]+?(\s*\{)/m,
};

function basePattern(language) {
  return ECMASCRIPT_LANGUAGES.has(language) ? BASE_CLAUSES.ecmascript : BASE_CLAUSES[language];
}

/** A new top-level declaration that publishes `cgShadowN` (or the language's spelling of it). */
function exportedDeclaration(language, n) {
  if (ECMASCRIPT_LANGUAGES.has(language)) return `export function cgShadow${n}() { return ${n}; }`;
  switch (language) {
    case "python":
      return `def cg_shadow_${n}():\n    return ${n}`;
    case "csharp":
      return `internal static class CgShadow${n} { public static int Value() => ${n}; }`;
    case "java":
      return `class CgShadow${n} { static int value() { return ${n}; } }`;
    case "kotlin":
      return `fun cgShadow${n}(): Int = ${n}`;
    case "go":
      return `func CgShadow${n}() int { return ${n} }`;
    case "rust":
      return `pub fn cg_shadow_${n}() -> i32 { ${n} }`;
    case "ruby":
      return `def cg_shadow_${n}\n  ${n}\nend`;
    case "php":
      return `function cg_shadow_${n}() { return ${n}; }`;
    case "swift":
      return `func cgShadow${n}() -> Int { ${n} }`;
    case "c":
    case "cpp":
      return `int cg_shadow_${n}(void) { return ${n}; }`;
    case "zig":
      return `pub fn cgShadow${n}() i32 { return ${n}; }`;
    default:
      return undefined;
  }
}

function eol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function appendBlock(text, block) {
  const newline = eol(text);
  const separator = !text || text.endsWith(newline) ? "" : newline;
  return `${text}${separator}${newline}${block.split("\n").join(newline)}${newline}`;
}

/** `text` with line `index` commented out; `undefined` for a negative index. */
function commentOutLine(text, index, language) {
  if (index < 0) return undefined;
  const newline = eol(text);
  const lines = text.split(newline);
  lines[index] = `${lineMarker(language)}${lines[index]}`;
  return lines.join(newline);
}

function splitLines(text) {
  return text.split(eol(text));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WORD_NAME = /^[A-Za-z_]\w{2,}$/;

/** Whether `name` can be renamed by whole-word replacement: a plain identifier of three or more characters. */
export function renamableName(name) {
  return WORD_NAME.test(name);
}

/** Every whole-word use of `name` renamed to `name + suffix`; `undefined` when the text never uses it. */
function renameEverywhere(text, name, suffix) {
  const word = `\\b${escapeRegExp(name)}\\b`;
  if (text.search(new RegExp(word)) < 0) return undefined;
  return text.replace(new RegExp(word, "g"), () => `${name}${suffix}`);
}

/** The declaration of `name` at `start` renamed, its uses left dangling; `undefined` when the text there differs. */
function renameDeclarationAt(text, name, start) {
  if (start === undefined || text.slice(start, start + name.length) !== name) return undefined;
  return `${text.slice(0, start)}${name}CgGone${text.slice(start + name.length)}`;
}

/**
 * The text after edit `kind`:
 * - `comment`: a comment line at the end; `shift`: two lines at the top, so every declaration moves.
 * - `rename-decl`: `declaration.name` and its uses in this file renamed.
 * - `import-change`: the first single-line import, using, include, or require commented out.
 * - `export-add`: a new exported declaration (`n` makes its name unique); `export-remove`: the first published
 *   declaration withdrawn (made private or internal), else `declaration` renamed at its declaration only.
 * - `star-export`: the first `export *` or `from x import *` commented out.
 * - `base-remove`: the first class header's base clause dropped.
 */
export function applyTextEdit(kind, language, text, { n = 0, declaration } = {}) {
  switch (kind) {
    case "comment":
      return appendBlock(text, commentLine(language, `codegraph shadow edit ${n}`));
    case "shift": {
      const newline = eol(text);
      return `${newline}${newline}${text}`;
    }
    case "rename-decl":
      if (!declaration || !renamableName(declaration.name)) return undefined;
      return renameEverywhere(text, declaration.name, "CgRenamed");
    case "import-change":
      return commentOutLine(text, importLineIndex(language, splitLines(text)), language);
    case "export-add": {
      const block = exportedDeclaration(language, n);
      return block ? appendBlock(text, block) : undefined;
    }
    case "export-remove": {
      const removal = EXPORT_REMOVALS.find((candidate) => candidate.languages.has(language));
      if (removal?.pattern.test(text)) return text.replace(removal.pattern, removal.replacement);
      return declaration ? renameDeclarationAt(text, declaration.name, declaration.start) : undefined;
    }
    case "star-export":
      return commentOutLine(text, starLineIndex(language, splitLines(text)), language);
    case "base-remove": {
      const pattern = basePattern(language);
      return pattern?.test(text) ? text.replace(pattern, "$1$2") : undefined;
    }
    default:
      throw new Error(`Unknown text edit ${kind}.`);
  }
}

/** Whether `text` has a line that edit `kind` changes: a star export, an import, or a class base clause. */
export function hasEditSite(kind, language, text) {
  if (kind === "star-export") return starLineIndex(language, splitLines(text)) >= 0;
  if (kind === "import-change") return importLineIndex(language, splitLines(text)) >= 0;
  if (kind === "base-remove") return Boolean(basePattern(language)?.test(text));
  throw new Error(`No edit site test for ${kind}.`);
}

/** Whether the full and incremental graphs differ (nodes, edges, order, aliases, flags, or saved payload). */
function graphDiffers(record) {
  const graph = record.graphDigest;
  const payload = record.payloadDigest;
  return Boolean(graph && graph.full !== graph.incremental) || Boolean(payload && payload.full !== payload.incremental);
}

/** Whether a step's build assembled the incremental graph: a shadow record's compared build, or a served one. */
function builtIncrementally(record) {
  return record.kind === "shadow-compare" ? record.mode === "incremental" : record.served === "incremental";
}

/**
 * Shadow or reuse records summed per edit kind: units reused over units total (a fallback reuses none), steps that
 * served the incremental graph, fallbacks by reason, graph mismatches, reused units whose writes differ, rebuilt units
 * whose keys differ, differing answers (answer differential), and steps without a record.
 */
export function summarizeShadowSteps(steps) {
  const byKind = new Map();
  for (const step of steps) {
    let row = byKind.get(step.kind);
    if (!row) {
      row = {
        kind: step.kind,
        steps: 0,
        incremental: 0,
        served: 0,
        unitsReused: 0,
        unitsTotal: 0,
        fallbacks: {},
        mismatches: 0,
        unitMismatches: 0,
        keySetMismatches: 0,
        answerMismatches: 0,
        errors: 0,
      };
      byKind.set(step.kind, row);
    }
    row.steps += 1;
    const record = step.record;
    if (step.error || !record) {
      row.errors += 1;
      continue;
    }
    row.unitsTotal += record.filesTotal;
    if (record.served === "incremental") row.served += 1;
    if (builtIncrementally(record)) {
      row.incremental += 1;
      row.unitsReused += record.unitsReused;
    } else {
      const reason = record.fallbackReason ?? "unknown";
      row.fallbacks[reason] = (row.fallbacks[reason] ?? 0) + 1;
    }
    if (graphDiffers(record) || step.answers?.graphMatch === false) row.mismatches += 1;
    row.unitMismatches += record.unitMismatches ?? 0;
    row.keySetMismatches += record.keySetMismatches ?? 0;
    row.answerMismatches += step.answers?.mismatches ?? 0;
    if (record.fallbackReason === "incremental-error") row.errors += 1;
  }
  return [...byKind.values()]
    .sort((left, right) => left.kind.localeCompare(right.kind))
    .map((row) => ({ ...row, reuseRate: row.unitsTotal ? row.unitsReused / row.unitsTotal : 0 }));
}

/**
 * Whether a step failed: no record, a mismatch of the graphs, of a reused unit's writes, or of a rebuilt unit's keys,
 * an exception in the incremental build, or (answer differential) an answer or graph that differs from the cold
 * build's. A fallback for a doubt or a changed base identity is not a failure.
 */
export function stepFailed(step) {
  const record = step.record;
  if (step.error || !record) return true;
  if (record.fallbackReason === "incremental-error") return true;
  if (record.kind === "incremental-build") return !step.answers?.graphMatch || step.answers.mismatches > 0;
  return !record.match || record.unitMismatches > 0 || record.keySetMismatches > 0;
}
