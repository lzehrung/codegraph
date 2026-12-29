// If go-to-definition opens D from a use, a complete list for D must include that use.
// Usage: node scripts/accuracy/shared/two-ways.mjs <dist> <project> [...project]
// For JVM projects set both CODEGRAPH_RUST_JAVA=1 and CODEGRAPH_RUST_KOTLIN=1.
import fs from "node:fs";
import path from "node:path";
import { openEngine } from "./engine.mjs";

const [dist, ...roots] = process.argv.slice(2);
if (!roots.length) throw new Error("Expected a dist directory and at least one project");
const engine = await openEngine(dist);
const key = ({ file, line, column }) => file + ":" + line + ":" + column;
const location = ({ file, range }) => ({ file, ...range.start });

// These spellings play two roles. Keep their counts visible, not in the missing-use list.
function exception(use, definition, list, lines) {
  const { file, line, column } = use;
  const { range, localName } = definition;
  // Go: the package name inside the path string is part of the import itself.
  if (
    file.endsWith(".go") &&
    definition.kind === "module" &&
    definition.file === file &&
    line === range.start.line &&
    column >= range.start.column &&
    /^[^"\x60]*["\x60][^"\x60]*$/.test(lines[line - 1].slice(range.start.column - 1, column - 1))
  )
    return "import";
  if (/\.pyi?$/.test(file)) {
    // Self stands for the enclosing type. TypeVar("T") repeats T in a string, not a use.
    if (localName === "Self") return "self";
    const prefix = lines[line - 1].slice(0, column - 1);
    if (
      /\bTypeVar\s*\(\s*["']$/.test(prefix) ||
      (/^\s*["']$/.test(prefix) && /\bTypeVar\s*\(\s*$/.test(lines[line - 2]))
    )
      return "typeVar";
  }
  // In new { cost } or { cost }, asking at the property can give the variable's list.
  if (
    /\.(?:cs|[cm]?[jt]sx?)$/.test(definition.file) &&
    list.localName === localName &&
    key(location(list)) !== key(location(definition))
  )
    return "shorthand";
}

async function check(root) {
  const index = await engine.buildProjectIndex(root, {
    cache: "off",
    threads: 1,
    logLevel: "silent",
    useNativeWorkers: false,
  });
  const files = Array.from(index.byFile.values(), (m) => m.file).filter((f) =>
    /\.(?:cs|go|pyi?|[cm]?[tj]sx?|java|kt)$/.test(f),
  );
  if (!files.length) throw new Error("No supported files in " + root);
  engine.checkEngine(index, files, root);
  const lists = new Map();
  const except = {};
  let asked = 0,
    found = 0,
    complete = 0,
    absent = 0;
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const tokens = file.endsWith(".kt")
      ? /\x60[^\x60]+\x60|[\p{ID_Start}_$][\p{ID_Continue}$]*/gu
      : /[\p{ID_Start}_$][\p{ID_Continue}$]*/gu;
    const context = await engine.ensureParsedContextForIndex(index, file);
    for (const [i, text] of lines.entries()) {
      for (const token of text.matchAll(tokens)) {
        const use = { file, line: i + 1, column: token.index + 1 };
        asked++;
        const goto = await engine.goToDefinition(index, use, context);
        if (goto.status !== "ok") continue;
        found++;
        const decl = location(goto.definition);
        const target = key(decl);
        const here = key(use);
        // A declaration is not its own use. An alias has a list under its own spelling.
        if (here === target) continue;
        const name = token[0].startsWith("\x60") ? token[0].slice(1, -1) : token[0];
        if (goto.definition.localName !== name) continue;
        if (!lists.has(target)) {
          const result = await engine.findReferences(index, decl, { maxReferences: 100_000 });
          if (result.status === "ok" && result.referenceCoverage.state === "complete") {
            complete++;
            lists.set(target, {
              definition: result.definition,
              sites: new Set(result.references.map((site) => key(location(site)))),
            });
          } else lists.set(target, null);
        }
        const list = lists.get(target);
        if (!list || list.sites.has(here)) continue;
        const reason = exception(use, goto.definition, list.definition, lines);
        if (reason) except[reason] = (except[reason] ?? 0) + 1;
        else {
          absent++;
          console.log(JSON.stringify({ here, target, name }));
        }
      }
    }
  }
  console.log(
    JSON.stringify({
      project: path.basename(root),
      files: files.length,
      asked,
      found,
      lists: lists.size,
      complete,
      except,
      absent,
    }),
  );
  if (absent) process.exitCode = 1;
}
for (const root of roots) await check(path.resolve(root));
