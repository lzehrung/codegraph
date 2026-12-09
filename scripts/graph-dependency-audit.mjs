#!/usr/bin/env node
// Registry audit of what detailed-graph units can read without a dependency key (plan
// docs/plans/2026-11-28-incremental-detailed-graph.md, section 4.2, and the AGENTS.md rule
// "Path, Cache, and Review Safety"). It type-checks the scanned directories with the TypeScript compiler API, lists
// every site of the kinds below, and fails on a site that scripts/graph-dependency-registry.json does not classify, on a
// registry entry whose site is gone, and on a key that names no known key kind or language family.
//
// Site kinds (types are resolved, so aliases, intersections, and import styles do not hide a site):
//   per-index-cache  a `perIndexCache(` call; a Map, WeakMap, Set, or WeakSet whose key type is `ProjectIndex`, one of
//                    its field types, or a Map field's value type; an assignment to, or a mutating call on, anything
//                    reached through a `ProjectIndex` value (`index.cache ??= new Map()`, `index.exportCache.set(...)`)
//   module-state     a module-level variable (or one a returned closure captures) that a function mutates: an
//                    assignment, `++`, `delete`, or a mutating method call on it or on anything reached through it
//   module-scan      iterating `byFile` or `modules` of a `ProjectIndex`, directly or through an alias (`const t =
//                    index.byFile`, `const { byFile } = index`, a `ProjectIndex["byFile"]` parameter): `.values()`,
//                    `.keys()`, `.entries()`, `.forEach()`, `for...of`, spread, `Array.from`, `new Map/Set(...)`,
//                    `Map.prototype.values.call(...)`
//   file-graph       the `graph` field of a `ProjectIndex`, read or destructured through any binding
//   file-system      a call that resolves to a reading function of `node:fs` or `node:fs/promises`, whatever the import
//                    style (`readFile` from `fs/promises`, `fs.promises.readFile`, a renamed import)
// Not seen: state inside class instances reached only through `this`, and disk reads through other modules (child
// processes, native code); those still need a reviewer.
//
//   node scripts/graph-dependency-audit.mjs --check            # npm run graph-deps:check
//   node scripts/graph-dependency-audit.mjs --list             # every site, classified or not
//   node scripts/graph-dependency-audit.mjs --check --files a.ts,b.ts --registry FILE   # tests: scan only these files
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const SCANNED_DIRECTORIES = ["src/indexer", "src/graphs", "src/util/resolution"];

export const SITE_KINDS = ["per-index-cache", "module-state", "module-scan", "file-graph", "file-system"];

/** The keys a registry entry may name; `none` needs a reason that no detailed-graph unit reads the site. */
export const KEY_KINDS = new Set([
  "module",
  "syntax",
  "memo",
  "name",
  "module-scan",
  "file-edge",
  "fs",
  "family",
  "base",
  "none",
]);

/** The source that lists the language families whose units record a language-wide key. */
const FAMILY_SOURCE = "src/graphs/symbol-graph-detailed.ts";
const FAMILY_TABLE = "LANGUAGE_WIDE_KEY_FAMILIES";
/** The family key whose value changes with every module: the all-modules key `perIndexCache` records. */
const ALL_MODULES_FAMILY = "*";

const COLLECTION_CONSTRUCTORS = new Set(["Map", "WeakMap", "Set", "WeakSet"]);
const MUTATING_METHODS = new Set([
  "set",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
]);
const SCAN_METHODS = new Set(["values", "keys", "entries", "forEach"]);
const TABLE_FIELDS = new Set(["byFile", "modules"]);
const ASSIGNMENT_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
]);
/** Functions of `node:fs` and `node:fs/promises` that read the disk. */
const FS_READS = new Set([
  "access",
  "accessSync",
  "createReadStream",
  "exists",
  "existsSync",
  "glob",
  "globSync",
  "lstat",
  "lstatSync",
  "native",
  "open",
  "openSync",
  "opendir",
  "opendirSync",
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "readlink",
  "readlinkSync",
  "realpath",
  "realpathSync",
  "stat",
  "statSync",
  "statfs",
  "statfsSync",
  "watch",
  "watchFile",
]);
const FS_TYPINGS = /[\\/]@types[\\/]node[\\/](?:fs|fs[\\/]promises)\.d\.ts$/;

function sourceFiles(root, directory) {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return [];
  const files = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && full.endsWith(".ts") && !full.endsWith(".d.ts") && !entry.name.includes(".generated."))
        files.push(full);
    }
  };
  visit(absolute);
  return files.sort();
}

function compilerOptions(root) {
  const configPath = path.join(root, "tsconfig.json");
  const host = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, host);
  if (!parsed) throw new Error(`cannot read ${configPath}`);
  return { ...parsed.options, noEmit: true, rootDir: undefined, declaration: false, declarationMap: false };
}

function unwrap(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function nearestFunction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) return current;
  }
  return undefined;
}

function isModuleLevel(declaration) {
  const statement = declaration.parent?.parent;
  return Boolean(statement && ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent));
}

/** A closure that leaves its function: the returned expression, or an arrow function's expression body. */
function escapesFrom(inner, outer) {
  if (ts.isArrowFunction(outer) && outer.body === inner) return true;
  const parent = inner.parent;
  return Boolean(parent && ts.isReturnStatement(parent) && nearestFunction(parent) === outer);
}

/**
 * A variable that may hold state: a `let`/`var`, an object or array literal, or an instance of a class.
 * A `RegExp` is not state: it keeps only its scan position (`lastIndex`) between calls.
 */
function isStateInitializer(declaration) {
  const list = declaration.parent;
  if (ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) === 0) return true;
  const initializer = declaration.initializer && unwrap(declaration.initializer);
  if (!initializer) return false;
  if (ts.isObjectLiteralExpression(initializer) || ts.isArrayLiteralExpression(initializer)) return true;
  return (
    ts.isNewExpression(initializer) &&
    !(ts.isIdentifier(initializer.expression) && initializer.expression.text === "RegExp")
  );
}

/** The identifier at the root of a property or element access chain, if any. */
function rootIdentifier(node) {
  let current = unwrap(node);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrap(current.expression);
  }
  return ts.isIdentifier(current) ? current : undefined;
}

function readFamilies(root) {
  const file = path.join(root, FAMILY_SOURCE);
  if (!fs.existsSync(file)) return undefined;
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  let families;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === FAMILY_TABLE &&
      node.initializer
    ) {
      const literal = unwrap(node.initializer);
      if (ts.isObjectLiteralExpression(literal)) {
        families = new Set(
          literal.properties.filter((property) => property.name).map((property) => property.name.getText(source)),
        );
      }
    }
    if (!families) ts.forEachChild(node, visit);
  };
  visit(source);
  return families;
}

/**
 * Every site in the scanned directories of `root` (or only `options.files`, root-relative): its file (root-relative,
 * forward slashes), kind, source line (trimmed), and line number.
 */
export function collectSites(root, options = {}) {
  const scanned = options.files
    ? options.files.map((file) => path.resolve(root, file))
    : SCANNED_DIRECTORIES.flatMap((directory) => sourceFiles(root, directory));
  const program = ts.createProgram({ rootNames: scanned, options: compilerOptions(root) });
  const checker = program.getTypeChecker();

  const indexTypes = new Set();
  let indexAlias;
  const typesTs = program.getSourceFile(path.join(root, "src/indexer/types.ts").replace(/\\/g, "/"));
  if (typesTs) {
    for (const statement of typesTs.statements) {
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === "ProjectIndex") {
        indexAlias = checker.getTypeAtLocation(statement.name);
      }
    }
  }
  /** Field types of `ProjectIndex` and the value types of its Map fields: a collection keyed by one is per index. */
  const fieldTypes = new Set();
  if (indexAlias) {
    for (const property of checker.getPropertiesOfType(indexAlias)) {
      const type = checker.getNonNullableType(checker.getTypeOfSymbol(property));
      if (!(type.flags & ts.TypeFlags.Object)) continue;
      fieldTypes.add(type);
      if (type.getSymbol()?.name === "Map") {
        const value = checker.getTypeArguments(type)[1];
        if (value && value.flags & ts.TypeFlags.Object) fieldTypes.add(value);
      }
    }
  }

  const isIndexType = (type) => {
    if (!type) return false;
    if (indexTypes.has(type)) return true;
    if (type.isUnionOrIntersection()) return type.types.some(isIndexType);
    if (!(type.flags & ts.TypeFlags.Object)) return false;
    const shaped =
      type === indexAlias ||
      type.aliasSymbol?.name === "ProjectIndex" ||
      ["byFile", "modules", "exportCache"].every((name) => checker.getPropertyOfType(type, name));
    if (shaped) indexTypes.add(type);
    return shaped;
  };
  const isIndexValue = (node) => isIndexType(checker.getTypeAtLocation(node));

  /** A `ProjectIndex` key anywhere; a field-type key (a module, a scope, the file graph) outside any function. */
  const isIndexKey = (type, persistent) => {
    if (!type) return false;
    if (type.isUnion()) return type.types.some((member) => isIndexKey(member, persistent));
    return isIndexType(type) || (persistent && fieldTypes.has(type));
  };

  /** Whether `node` reaches a `ProjectIndex` through its receiver chain (`index.a.b`), the root included. */
  const reachesIndex = (node) => {
    let current = unwrap(node);
    for (;;) {
      if (isIndexValue(current)) return true;
      if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
        current = unwrap(current.expression);
      } else {
        return false;
      }
    }
  };

  const sites = [];
  const scannedPaths = new Set(scanned.map((file) => path.resolve(file)));
  for (const sourceFile of program.getSourceFiles()) {
    if (!scannedPaths.has(path.resolve(sourceFile.fileName))) continue;
    const lines = sourceFile.text.split(/\r?\n/);
    const relative = path.relative(root, sourceFile.fileName).replace(/\\/g, "/");
    const seen = new Set();
    const report = (node, kind) => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
      const id = `${kind}\0${line}`;
      if (seen.has(id)) return;
      seen.add(id);
      sites.push({ file: relative, kind, site: lines[line].trim(), line: line + 1 });
    };

    // Aliases of a module table: variables initialized from one, `{ byFile }` destructuring, typed parameters.
    const tableSymbols = new Set();
    const isTable = (node) => {
      const expression = unwrap(node);
      if (ts.isPropertyAccessExpression(expression) && TABLE_FIELDS.has(expression.name.text)) {
        return isIndexValue(expression.expression);
      }
      if (ts.isIdentifier(expression)) {
        const symbol = checker.getSymbolAtLocation(expression);
        return Boolean(symbol && tableSymbols.has(symbol));
      }
      return false;
    };
    const collectAliases = (node) => {
      let symbolNode;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isTable(node.initializer)
      ) {
        symbolNode = node.name;
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
        const field = node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : node.name.text;
        const declaration = node.parent.parent;
        const source = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
        if (TABLE_FIELDS.has(field) && source && isIndexValue(source)) symbolNode = node.name;
      } else if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type) {
        if (/^ProjectIndex\s*\[\s*["'](?:byFile|modules)["']\s*\]$/.test(node.type.getText(sourceFile))) {
          symbolNode = node.name;
        }
      }
      if (symbolNode) {
        const symbol = checker.getSymbolAtLocation(symbolNode);
        if (symbol && !tableSymbols.has(symbol)) {
          tableSymbols.add(symbol);
          aliasesAdded = true;
        }
      }
      ts.forEachChild(node, collectAliases);
    };
    let aliasesAdded = true;
    for (let pass = 0; aliasesAdded && pass < 4; pass += 1) {
      aliasesAdded = false;
      collectAliases(sourceFile);
    }

    // State candidates: module-level variables, and function-scoped ones a closure may capture.
    const stateDeclarations = new Map();
    const mutations = [];
    const noteMutation = (target, node, collection = false) => {
      const identifier = rootIdentifier(target);
      if (identifier) mutations.push({ identifier, node });
      // A write into a field of something reached through an index (`index.cache = ...`), or a mutating call on a
      // collection reached through one (`index.exportCache.set(...)`); storing an index elsewhere is not one.
      const written = unwrap(target);
      if (collection) {
        if (!ts.isIdentifier(written) && reachesIndex(written)) report(node, "per-index-cache");
      } else if (ts.isPropertyAccessExpression(written) || ts.isElementAccessExpression(written)) {
        if (reachesIndex(written.expression)) report(node, "per-index-cache");
      }
    };

    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isStateInitializer(node)) {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol) stateDeclarations.set(symbol, node);
      } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
        noteMutation(node.left, node);
      } else if (
        (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        noteMutation(node.operand, node);
      } else if (ts.isDeleteExpression(node)) {
        noteMutation(node.expression, node);
      } else if (ts.isCallExpression(node)) {
        visitCall(node);
      } else if (ts.isNewExpression(node)) {
        visitNew(node);
      } else if (ts.isForOfStatement(node) && isTable(node.expression)) {
        report(node, "module-scan");
      } else if (ts.isSpreadElement(node) && isTable(node.expression)) {
        report(node, "module-scan");
      } else if (ts.isPropertyAccessExpression(node) && node.name.text === "graph" && isIndexValue(node.expression)) {
        report(node, "file-graph");
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
        const field = node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : node.name.text;
        const declaration = node.parent.parent;
        const source = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
        if (field === "graph" && source && isIndexValue(source)) report(node, "file-graph");
      }
      ts.forEachChild(node, visit);
    };

    const visitCall = (node) => {
      const callee = unwrap(node.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (!name) return;
      if (name === "perIndexCache") report(node, "per-index-cache");
      if (ts.isPropertyAccessExpression(callee)) {
        if (MUTATING_METHODS.has(name)) noteMutation(callee.expression, node, true);
        if (SCAN_METHODS.has(name) && isTable(callee.expression)) report(node, "module-scan");
        const target = unwrap(callee.expression);
        if (
          (name === "call" || name === "apply") &&
          ts.isPropertyAccessExpression(target) &&
          SCAN_METHODS.has(target.name.text) &&
          node.arguments[0] &&
          isTable(node.arguments[0])
        ) {
          report(node, "module-scan");
        }
        if (
          (name === "from" || name === "fromEntries") &&
          ts.isIdentifier(target) &&
          (target.text === "Array" || target.text === "Object") &&
          node.arguments[0] &&
          isTable(node.arguments[0])
        ) {
          report(node, "module-scan");
        }
      }
      if (FS_READS.has(name)) {
        let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const declared = symbol?.declarations?.some((declaration) =>
          FS_TYPINGS.test(declaration.getSourceFile().fileName),
        );
        if (declared) report(node, "file-system");
      }
    };

    const visitNew = (node) => {
      const constructor = unwrap(node.expression);
      if (!ts.isIdentifier(constructor) || !COLLECTION_CONSTRUCTORS.has(constructor.text)) return;
      if (node.arguments?.[0] && isTable(node.arguments[0])) report(node, "module-scan");
      const candidates = [checker.getTypeAtLocation(node)];
      const parent = node.parent;
      if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)) {
        candidates.push(checker.getTypeAtLocation(parent.name));
      } else if (ts.isBinaryExpression(parent) && parent.right === node) {
        candidates.push(checker.getTypeAtLocation(parent.left));
      }
      for (const candidate of candidates) {
        const type = checker.getNonNullableType(candidate);
        const reference = type.isUnion() ? type.types.find((member) => member.getSymbol()) : type;
        const key = reference ? checker.getTypeArguments(reference)[0] : undefined;
        if (isIndexKey(key, !nearestFunction(node))) {
          report(node, "per-index-cache");
          return;
        }
      }
    };

    visit(sourceFile);

    // A per-index collection declared at module level is reported once, as a per-index cache.
    const reportState = (declaration) => {
      const line = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line;
      if (!seen.has(`per-index-cache\0${line}`)) report(declaration, "module-state");
    };
    for (const { identifier, node } of mutations) {
      const symbol = checker.getSymbolAtLocation(identifier);
      const declaration = symbol && stateDeclarations.get(symbol);
      if (!declaration) continue;
      const mutator = nearestFunction(node);
      if (!mutator) continue;
      if (isModuleLevel(declaration)) {
        reportState(declaration);
        continue;
      }
      const owner = nearestFunction(declaration);
      if (!owner || owner === mutator) continue;
      for (let inner = mutator; inner && inner !== owner; inner = nearestFunction(inner)) {
        if (nearestFunction(inner) === owner && escapesFrom(inner, owner)) {
          reportState(declaration);
          break;
        }
      }
    }
  }
  return sites.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
}

function siteId(entry) {
  return `${entry.file}\0${entry.kind}\0${entry.site}`;
}

/**
 * Problems with `registry` for `sites`: unclassified sites, stale entries, malformed keys, and `family:<f>` keys whose
 * family records no language-wide key (`families`, when known).
 */
export function auditSites(sites, registry, families) {
  const problems = [];
  const expected = new Map();
  for (const entry of registry.sites ?? []) {
    const id = siteId(entry);
    if (expected.has(id)) problems.push(`duplicate registry entry: ${entry.file}: ${entry.site}`);
    expected.set(id, { entry, count: entry.count ?? 1, seen: 0 });
    const [keyKind, familyList = ""] = String(entry.key ?? "").split(":");
    // `family:*` is the all-modules key; `family:a,b` is the asking file's family, one of a and b.
    const unknownFamilies = familyList
      .split(",")
      .filter((family) => family !== ALL_MODULES_FAMILY && families && !families.has(family));
    if (!KEY_KINDS.has(keyKind)) {
      problems.push(
        `registry entry without a known key kind (${[...KEY_KINDS].join(", ")}): ${entry.file}: ${entry.site}`,
      );
    } else if (keyKind === "family" && unknownFamilies.length) {
      problems.push(
        `registry entry names family "${unknownFamilies.join(",")}", which is not in ${FAMILY_TABLE} ` +
          `(${[...(families ?? [])].join(", ")}) or "${ALL_MODULES_FAMILY}": ${entry.file}: ${entry.site}`,
      );
    }
    if (!SITE_KINDS.includes(entry.kind)) problems.push(`registry entry with an unknown site kind: ${entry.kind}`);
    if (!entry.reason) problems.push(`registry entry without a reason: ${entry.file}: ${entry.site}`);
  }
  for (const site of sites) {
    const known = expected.get(siteId(site));
    if (!known) {
      problems.push(
        `unregistered ${site.kind} site: ${site.file}:${site.line}: ${site.site}\n` +
          "  Register its dependency key in scripts/graph-dependency-registry.json (see AGENTS.md).",
      );
      continue;
    }
    known.seen += 1;
  }
  for (const { entry, count, seen } of expected.values()) {
    if (!seen) problems.push(`stale registry entry (no such site): ${entry.file}: ${entry.site}`);
    else if (seen !== count) {
      problems.push(`registry count ${count} differs from ${seen} sites: ${entry.file}: ${entry.site}`);
    }
  }
  return problems;
}

function parseArguments(argv) {
  const options = { mode: "check", root: undefined, registry: undefined, files: undefined };
  for (let position = 0; position < argv.length; position += 1) {
    const argument = argv[position];
    if (argument === "--check") options.mode = "check";
    else if (argument === "--list") options.mode = "list";
    else if (argument === "--root") options.root = argv[++position];
    else if (argument === "--registry") options.registry = argv[++position];
    else if (argument === "--files") options.files = argv[++position].split(",");
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function main() {
  const started = performance.now();
  const options = parseArguments(process.argv.slice(2));
  const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = path.resolve(options.root ?? scriptRoot);
  const registryPath = path.resolve(options.registry ?? path.join(root, "scripts", "graph-dependency-registry.json"));
  const sites = collectSites(root, { files: options.files });
  if (options.mode === "list") {
    for (const site of sites) console.log(`${site.kind}\t${site.file}:${site.line}\t${site.site}`);
    return;
  }
  const registry = fs.existsSync(registryPath) ? JSON.parse(fs.readFileSync(registryPath, "utf8")) : { sites: [] };
  const problems = auditSites(sites, registry, readFamilies(root));
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    console.error(`graph dependency audit: ${problems.length} problem(s) in ${sites.length} sites (${seconds} s).`);
    process.exitCode = 1;
    return;
  }
  console.log(`graph dependency audit: ${sites.length} sites, every one registered (${seconds} s).`);
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) main();
