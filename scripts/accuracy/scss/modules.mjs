import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire("/opt/modules/package.json");
const postcss = require("postcss");
const modules = require("postcss-modules");
const selectors = require("postcss-selector-parser");
const ts = require("typescript");
const version = require("postcss-modules/package.json").version;
export const modulesVersion = `${version} / TypeScript ${ts.version}`;
export const isModule = (file) => /\.module\.(?:s?css)$/.test(file);
const isCode = (file) => /\.[jt]sx?$/.test(file);
const localRequest = (file, specifier) =>
  specifier.startsWith(".") && path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));

export async function bundle(files, css, sassSites, compositions, sourceRoot, root, canonical) {
  const coordinate = (file, start, name) => [
    pathToFileURL(path.join(sourceRoot, file)).href,
    start,
    start + name.length,
    name,
  ];
  const entries = Object.keys(files).filter(isModule);
  if (!entries.length) return { events: [], errors: {}, css: {} };
  const events = [],
    errors = {},
    exports = new Map(),
    output = {};
  const keyOf = (file, name) => `${file}\0${name}`;
  const anchors = new Map();
  const emit = (role, from, to, state) => events.push([role, from, to, state]);
  const scoped = (name, file) => {
    const relative = path.relative(root, file);
    return `cg_${createHash("sha256").update(relative).digest("hex").slice(0, 12)}_${canonical.get(`.${name}`) ?? name}`;
  };
  for (const file of entries) {
    const text = file.endsWith(".scss") ? css[file] : files[file];
    if (text === undefined) continue;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  for (const file of entries) {
    const text = file.endsWith(".scss") ? css[file] : files[file];
    if (text === undefined) continue;
    try {
      const built = await postcss([
        modules({ generateScopedName: scoped, getJSON: (_, tokens) => exports.set(file, tokens) }),
      ]).process(text, { from: path.join(root, file) });
      output[file] = canonical.size ? unrenameSelectors(built.css, canonical) : built.css;
      const own = exports.get(file);
      const define = (at) => {
        const name = at[3];
        if (!Object.hasOwn(own, name)) return;
        const key = keyOf(file, name);
        if (!anchors.has(key)) anchors.set(key, at);
        emit("css-export", at, anchors.get(key));
      };
      if (file.endsWith(".scss")) {
        // Sass emits selector source spans, including rules reached via @use.
        for (const [entry, at] of sassSites) if (entry === file) define(at);
      } else {
        postcss.parse(text).walkRules((rule) => {
          selectors((tree) =>
            tree.walkClasses((node) => {
              // Bare mode switches (:global .a) are not guessed from exports.
              let mode;
              for (let current = node; current?.parent; current = current.parent) {
                const parent = current.parent;
                if (parent.type === "pseudo" && [":local", ":global"].includes(parent.value)) {
                  mode = parent.value;
                  break;
                }
                const previous = current.prev();
                if (
                  previous?.type === "pseudo" &&
                  !previous.nodes?.length &&
                  [":local", ":global"].includes(previous.value)
                ) {
                  mode = previous.value;
                  break;
                }
              }
              if (mode === ":global" || node.raws?.value) return;
              define(coordinate(file, rule.source.start.offset + node.sourceIndex + 1, node.value));
            }),
          ).astSync(rule.selector);
        });
      }
    } catch (error) {
      errors[file] = [error.reason ?? error.message, null];
      exports.delete(file);
    }
  }
  function compose(file, owner, [url, offset, , value]) {
    const ownerValues = exports.get(file)?.[owner]?.split(/\s+/);
    if (!ownerValues) return;
    const parsed = /^([\w\s-]+?)(?:\s+from\s+['"]([^'"]+)['"])?$/.exec(value);
    if (!parsed) return;
    const targetFile = parsed[2] ? localRequest(file, parsed[2]) : file;
    if (!targetFile) return;
    for (const word of parsed[1].matchAll(/[\w-]+/g)) {
      const target = anchors.get(keyOf(targetFile, word[0]));
      if (target && ownerValues.includes(scoped(word[0], path.join(root, targetFile)))) {
        const start = offset + word.index;
        emit("css-compose", [url, start, start + word[0].length, word[0]], target);
      }
    }
  }
  for (const [file, owner, span] of compositions) compose(file, owner, span);
  for (const file of entries.filter((name) => name.endsWith(".css") && exports.has(name))) {
    postcss.parse(files[file]).walkDecls(/^composes(-with)?$/, (decl) => {
      const owner = /^\s*\.([\w-]+)\s*$/.exec(decl.parent.selector ?? "")?.[1];
      const offset = decl.source.start.offset + decl.prop.length + decl.raws.between.length;
      if (owner) compose(file, owner, coordinate(file, offset, decl.value));
    });
  }
  const code = Object.keys(files).filter(isCode);
  if (!code.length) return { events, errors, css: output };
  const options = { allowJs: true, jsx: ts.JsxEmit.Preserve, noLib: true, noResolve: true };
  const hosts = new Map(
    code.map((file) => [file, ts.createSourceFile(file, files[file], ts.ScriptTarget.Latest, true)]),
  );
  const compiler = ts.createCompilerHost(options);
  const program = ts.createProgram(code, options, { ...compiler, getSourceFile: (file) => hosts.get(file) });
  const checker = program.getTypeChecker();
  for (const [file, source] of hosts) {
    const imports = new Map();
    function visit(node) {
      if (ts.isImportDeclaration(node) && node.importClause?.name && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = localRequest(file, node.moduleSpecifier.text);
        if (isModule(target || "")) imports.set(checker.getSymbolAtLocation(node.importClause.name), target);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const call = node.initializer;
        if (
          ts.isCallExpression(call) &&
          ts.isIdentifier(call.expression) &&
          call.expression.text === "require" &&
          !checker.getSymbolAtLocation(call.expression) &&
          call.arguments.length === 1 &&
          ts.isStringLiteral(call.arguments[0])
        ) {
          const target = localRequest(file, call.arguments[0].text);
          if (isModule(target || "")) imports.set(checker.getSymbolAtLocation(node.name), target);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    function consumers(node) {
      if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression)
      ) {
        const target = imports.get(checker.getSymbolAtLocation(node.expression));
        const property = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
        if (target && property && (ts.isIdentifier(property) || ts.isStringLiteral(property))) {
          const literal = ts.isStringLiteral(property);
          if (!literal && ts.isElementAccessExpression(node)) return ts.forEachChild(node, consumers);
          const name = property.text;
          const written = property.getText(source);
          const at = coordinate(file, property.getStart(source) + Number(literal), name);
          if ((literal ? written.slice(1, -1) : written) === name) {
            const found = anchors.get(keyOf(target, name));
            const tokens = exports.get(target);
            const state = tokens && !Object.hasOwn(tokens, name) ? "outside" : undefined;
            emit("css-consumer", at, found, state);
          }
        }
      }
      ts.forEachChild(node, consumers);
    }
    consumers(source);
  }
  return { events, errors, css: output };
}

export function unrenameSelectors(css, spelling) {
  const root = postcss.parse(css);
  root.walkRules((rule) => {
    rule.selector = selectors((tree) => {
      tree.walk((node) => {
        if (node.type !== "class" && node.type !== "id") return;
        const sigil = node.type === "class" ? "." : "#";
        const old = spelling.get(sigil + node.value);
        if (old !== undefined) node.value = old;
      });
    }).processSync(rule.selector);
  });
  return root.toString();
}
