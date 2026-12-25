import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import base from "../../vitest.config.ts";

const root = path.resolve(import.meta.dirname, "../..");
const subjects = JSON.parse(fs.readFileSync(path.join(process.env.CONFORM_RUN, "subjects.json"), "utf8"));
const boundaries = {
  "src/util/paths.ts": ["resetFileIdentityCaseSensitivityForTests"],
  "src/indexer/build-index.ts": [
    "buildProjectIndex",
    "buildProjectIndexFromFiles",
    "buildProjectIndexIncremental",
    "buildDiscoveredProjectIndex",
    "buildGraphDelta",
  ],
  "src/indexer/build-cache/module-cache.ts": ["clearMemoryCache", "closeDiskCacheDatabase"],
  "src/indexer/build-cache/project-snapshot.ts": ["tryLoadProjectIndexSnapshot"],
  "src/indexer/navigation.ts": ["goToDefinition", "findReferences", "findUsageReferences", "findRenameReferences"],
  "src/indexer/symbols.ts": ["goToDefinitionById", "findReferencesById"],
  "src/graph-builder.ts": ["collectGraph"],
  "src/graphs/unresolved.ts": ["getUnresolvedImports"],
  "src/graphs/symbol-graph.ts": ["buildSymbolGraph"],
  "src/graphs/symbol-graph-detailed.ts": ["buildSymbolGraphDetailed"],
  "src/agent/rename-preview.ts": ["previewRenameInSnapshot"],
};

function intercept(code, names) {
  for (const name of names) {
    const declaration = new RegExp(`export (?:async )?function ${name}\\b`);
    if (!declaration.test(code)) throw new Error(`Missing conformance boundary ${name}`);
    code = code.replace(declaration, (match) => match.replace("export ", "").replace(name, `${name}$original`));
    code += `\nexport function ${name}(...args) {
      return globalThis.__conform.invoke("${name}", args, () => ${name}$original(...args));
    }\n`;
  }
  return code;
}

// Mark the *executing* test, not every caller of a helper containing a spy. Do not install spies on fs or vi.
// Edits are observed at engine barriers, including queries of an old generation after a live write.
const writes =
  /^(writeFile|appendFile|rename|rm|rmdir|mkdir|unlink|symlink|link|copyFile|cp|truncate|utimes|chmod|write)(Sync)?$/u;
// Only a direct path from an API result and a literal expectation are safe to carry to another engine.
// Never evaluate a getter, matcher or assertion argument twice.
function literalAssertion(call) {
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || !ts.isCallExpression(target.expression)) return;
  const expect = target.expression;
  if (!ts.isIdentifier(expect.expression) || expect.expression.text !== "expect") return;
  const matcher = target.name.text;
  if (!["toBe", "toEqual", "toHaveLength", "toBeGreaterThanOrEqual", "toBeDefined", "toBeUndefined"].includes(matcher))
    return;
  const fields = [];
  let result = expect.arguments[0];
  while (result && ts.isPropertyAccessExpression(result)) {
    fields.unshift(result.name.text);
    result = result.expression;
  }
  if (!result || !ts.isIdentifier(result)) return;
  const assertion = { fields, matcher };
  const arg = call.arguments[0];
  if (arg) {
    if (ts.isStringLiteral(arg)) assertion.value = arg.text;
    else if (ts.isNumericLiteral(arg)) assertion.value = Number(arg.text);
    else if (arg.kind === ts.SyntaxKind.TrueKeyword || arg.kind === ts.SyntaxKind.FalseKeyword)
      assertion.value = arg.kind === ts.SyntaxKind.TrueKeyword;
    else return;
  }
  return { result: result.text, assertion };
}

function instrumentTests(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const inserts = [];
  const wrap = (node, prefix, suffix = ")") => {
    inserts.push([node.getStart(source), prefix], [node.end, suffix]);
  };
  const exclude = (node, reason) => wrap(node, `(globalThis.__conform.exclude("${reason}"), `);
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.text;
      if (name?.startsWith("to")) {
        const found = literalAssertion(node);
        if (found) wrap(node, `(globalThis.__conform.asserted(${found.result}, ${JSON.stringify(found.assertion)}), `);
      }
      if (
        name === "map" &&
        ts.isCallExpression(node.parent) &&
        node.parent.expression.getText(source) === "Promise.all"
      ) {
        const mapper = node.arguments[0];
        if (mapper && ts.isArrowFunction(mapper)) wrap(mapper, "globalThis.__conform.concurrent(");
      }
      if (writes.test(name)) {
        const fileArg = node.arguments[0];
        if (fileArg && !ts.isSpreadElement(fileArg)) wrap(fileArg, `globalThis.__conform.changed("${name}", `);
        else wrap(node, "(globalThis.__conform.changed(), ");
      }
      if (name === "runGit") wrap(node, "(globalThis.__conform.changed(), ");
      if (name === "captureCli" || name === "createCodegraphMcpHandlers" || name === "createCodegraphMcpProtocolServer")
        exclude(node, "CLI or MCP transport");
      if (name === "clearMemoryJsonCandidates") exclude(node, "memory cache changed outside engine");
      if (name === "writeDetailedSymbolGraphSnapshot" || name === "writeProjectIndexSnapshot")
        exclude(node, "disk cache changed outside engine");
      if (name === "now" && ["Date.now", "performance.now"].includes(callee.getText(source)))
        exclude(node, "clock-dependent test");
      if (name === "spyOn" || /^mock(Implementation|ReturnValue|ResolvedValue|RejectedValue)/u.test(name))
        exclude(node, "spy or mock");
      if (/^_*(set|inject|force).+ForTests?$/u.test(name)) exclude(node, "injected fault or binding");
      if (ts.isPropertyAccessExpression(callee) && callee.expression.getText(source) === "vi") {
        if (name === "mock") inserts.push([source.end, '\nglobalThis.__conform.exclude("module mock");\n']);
        else if (["fn", "doMock", "stubEnv", "stubGlobal", "useFakeTimers", "setSystemTime"].includes(name))
          exclude(node, "mock or injected environment");
      }
      if (file === "tests/languages/runner.ts" && (name === "goToDefinition" || name === "findReferences")) {
        wrap(node, 'globalThis.__conform.assert({ helper: "language", ...expectation }, () => ');
      }
      if (file === "tests/test-utils.ts" && name === "goToDefinition") {
        wrap(
          node,
          'globalThis.__conform.assert({ helper: "testGoToDefinition", expectedStatus, file: expectedFile, expectedLine }, () => ',
        );
      }
      if (file === "tests/test-utils.ts" && name === "findReferences") {
        wrap(node, 'globalThis.__conform.assert({ helper: "testFindReferences", expectedStatus, expected }, () => ');
      }
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === "analysis" &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      if (node.initializer.properties.some(ts.isSpreadAssignment)) exclude(node.initializer, "injected analysis");
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left)
    ) {
      if (["locals", "imports", "exports", "buildReport", "parserDegraded", "analysis"].includes(node.left.name.text))
        exclude(node, "modified index");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!inserts.length) return;
  inserts.sort(([a], [b]) => a - b);
  let start = 0;
  const parts = [];
  for (const [offset, insertion] of inserts) {
    parts.push(code.slice(start, offset), insertion);
    start = offset;
  }
  parts.push(code.slice(start));
  return parts.join("");
}

const plugin = {
  name: "conform",
  enforce: "pre",
  transform(code, id) {
    const file = path.relative(root, id.split("?")[0]).split(path.sep).join("/");
    if (Object.hasOwn(boundaries, file)) return { code: intercept(code, boundaries[file]), map: null };
    if (file.startsWith("tests/") && file.endsWith(".ts")) {
      const transformed = instrumentTests(file, code);
      if (transformed) return { code: transformed, map: null };
    }
  },
};

const recording = !process.env.CONFORM_PLAIN;
export default {
  ...base,
  root,
  plugins: recording ? [plugin] : [],
  test: {
    ...base.test,
    include: subjects,
    includeSource: [],
    setupFiles: [...base.test.setupFiles, ...(recording ? [path.join(import.meta.dirname, "setup.mjs")] : [])],
  },
};
