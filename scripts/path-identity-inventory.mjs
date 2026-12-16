#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const script = fileURLToPath(import.meta.url);
const defaultRoot = path.dirname(path.dirname(script));
const baselineFile = "scripts/path-identity-baseline.json";
const refreshCommand = "node scripts/path-identity-inventory.mjs --write-baseline";
const sharedPaths = "src/util/paths.ts";
const rules = [
  "path-case",
  "absolute-equality",
  "direct-realpath",
  "manual-containment",
  "raw-path-key",
  "by-file-key",
  "parsed-key",
  "graph-node-key",
];
const annotationKinds = ["spelling", "file-key", "physical", "relative"];
const annotationPrefix = "path-identity:";

// Only declarations in the registered owner count, not similarly named functions or variables.
const sharedOperations = new Map([
  ["fileIdentityKey", "identity"],
  ["normalizePath", "normalize"],
  ["normalizeWindowsComparablePath", "normalize"],
  ["resolveFilePathFromRoot", "absolute"],
  ["resolveComparableProjectRoot", "absolute"],
  ["assertFilePathWithinRoot", "absolute"],
  ["toProjectRelativePath", "relative"],
  ["toProjectDisplayPath", "path"],
  ["fileKey", "identity"],
  ["logical", "absolute"],
  ["physical", "absolute"],
  ["resolvePhysicalPath", "absolute"],
  ["relative", "relative"],
]);
const cacheWrappers = new Map([
  ["lruMapGet", "src/util/lru-map.ts"],
  ["lruMapSet", "src/util/lru-map.ts"],
  ["setBoundedSnapshotCache", "src/indexer/build-cache/project-snapshot.ts"],
]);
const mapMethods = new Set(["get", "has", "set", "delete"]);
const collectionMethods = new Set([...mapMethods, "add"]);
const collectionTypes = /^(?:Readonly)?(?:Weak)?(?:Map|Set)(?:Constructor)?$/;
const nodeTypes = /[\\/]@types[\\/]node[\\/](fs(?:[\\/]promises)?|path(?:[\\/](?:posix|win32))?|url|process)\.d\.ts$/;
const libTypes = /[\\/]typescript[\\/]lib[\\/]lib\.[^/\\]+\.d\.ts$/;

const PATH = 1;
const ABSOLUTE = 2;
const RELATIVE = 4;
const KEY = 8;
const EXTENSION = 16;
const BY_FILE = 32;
const PARSED = 64;
const GRAPH = 128;
const GRAPH_NODES = 256;
const ELEMENT = Symbol("iterable element");
const empty = [];

/**
 * Inspect ordinary statically named expressions, not runtime dispatch or arbitrary callers.
 * Paths and receiver contracts are possible origins. A key is certified only if every
 * observed assignment or return produces a key. This is deliberately not a control-flow solver.
 */
function alternatives(left, right) {
  return ((left | right) & ~KEY) | (left & right & KEY);
}

function rawPath(facts) {
  return Boolean(facts & PATH) && !(facts & KEY);
}

function pathName(name) {
  if (typeof name !== "string") return 0;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase();
  if (
    !/\b(?:file(?:s|names?|ids?)?|paths?|roots?|dirs?|director(?:y|ies)|relative|spellings?|realpath)\b/.test(words)
  ) {
    return 0;
  }
  if (/\brelative\b/.test(words)) return PATH | RELATIVE;
  if (/\b(?:absolute|resolved|physical|real|realpath)\b/.test(words)) return PATH | ABSOLUTE;
  return PATH;
}

function unwrap(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isAwaitExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return undefined;
}

function staticName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)) return node.expression.text;
  return undefined;
}

function normalizedTokens(node, source) {
  const tokens = [];
  const visit = (child) => {
    if (child.kind <= ts.SyntaxKind.LastToken) {
      tokens.push(ts.isStringLiteral(child) ? JSON.stringify(child.text) : child.getText(source));
    } else {
      for (const nested of child.getChildren(source)) visit(nested);
    }
  };
  visit(node);
  return tokens;
}

function enclosingSymbol(node, source) {
  const scope = [];
  let variable;
  for (let parent = node.parent; parent && parent !== source; parent = parent.parent) {
    if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) {
      const owner = parent.parent;
      let name = parent.name;
      if (
        !name &&
        (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner) || ts.isPropertyDeclaration(owner))
      ) {
        name = owner.name;
      }
      scope.push(name ? normalizedTokens(name, source).join(" ") : "<anonymous>");
    } else if (!variable && ts.isVariableDeclaration(parent)) {
      variable = parent.name;
    }
  }
  if (scope.length) return scope.reverse().join("::");
  return variable ? normalizedTokens(variable, source).join(" ") : "<module>";
}

function relativeFile(root, file) {
  return path.relative(root, file).replaceAll("\\", "/");
}

function compilerOptions(root) {
  const config = path.join(root, "tsconfig.json");
  const host = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, host);
  if (!parsed) throw new Error(`Cannot read ${config}.`);
  return {
    ...parsed.options,
    allowJs: true,
    noEmit: true,
    rootDir: undefined,
    declaration: false,
    declarationMap: false,
  };
}

function aliasTarget(checker, symbol) {
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/** Collect symbol-based writes, including aliases, destructuring and for-of bindings. */
function collectBindings(source, checker) {
  const bindings = new Map();
  function bind(target, value, fields = empty) {
    if (ts.isIdentifier(target)) {
      const symbol = ts.isShorthandPropertyAssignment(target.parent)
        ? checker.getShorthandAssignmentValueSymbol(target.parent)
        : checker.getSymbolAtLocation(target);
      if (!symbol) return;
      const writes = bindings.get(symbol);
      const write = { value, fields };
      if (writes) writes.push(write);
      else bindings.set(symbol, [write]);
    } else if (ts.isObjectBindingPattern(target)) {
      for (const element of target.elements) {
        const name = staticName(element.propertyName ?? element.name);
        if (name !== undefined && !element.dotDotDotToken) bind(element.name, value, [...fields, name]);
      }
    } else if (ts.isArrayBindingPattern(target) || ts.isArrayLiteralExpression(target)) {
      for (const [index, element] of target.elements.entries()) {
        if (ts.isOmittedExpression(element)) continue;
        if (ts.isBindingElement(element)) {
          if (!element.dotDotDotToken) bind(element.name, value, [...fields, index]);
        } else {
          bind(element, value, [...fields, index]);
        }
      }
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
          const name = staticName(property.name);
          if (name !== undefined) {
            bind(ts.isPropertyAssignment(property) ? property.initializer : property.name, value, [...fields, name]);
          }
        }
      }
    }
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      if (node.initializer) bind(node.name, node.initializer);
      else if (ts.isVariableDeclarationList(node.parent) && ts.isForOfStatement(node.parent.parent)) {
        bind(node.name, node.parent.parent.expression, [ELEMENT]);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      bind(unwrap(node.left), node.right);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return bindings;
}

function nodeOperation(symbol, root) {
  const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  if (!declaration) return undefined;
  const filename = declaration.getSourceFile().fileName;
  const domain = nodeTypes.exec(filename)?.[1];
  const name = symbol.getName();
  if (domain?.startsWith("fs")) {
    if (name === "realpath" || name === "realpathSync") return "realpath";
    if (name === "native" && /^(?:realpath|realpathSync)$/.test(declaration.parent.parent.name?.text))
      return "realpath";
  } else if (domain?.startsWith("path")) {
    if (name === "resolve") return "absolute";
    if (name === "relative") return "relative";
    if (name === "extname") return "extension";
    if (name === "basename" || name === "format") return "path";
    if (name === "dirname") return "parent";
    if (name === "join" || name === "normalize") return "normalize";
    if (name === "sep") return "separator";
  } else if (domain === "url" && name === "fileURLToPath") {
    return "absolute";
  } else if (domain === "process" && name === "cwd") {
    return "absolute";
  } else if (
    name === "fromEntries" &&
    libTypes.test(filename) &&
    declaration.parent.name?.text === "ObjectConstructor"
  ) {
    return "record-from-entries";
  }
  if (sharedOperations.has(name) && relativeFile(root, filename) === sharedPaths) return sharedOperations.get(name);
  if (cacheWrappers.has(name) && relativeFile(root, filename) === cacheWrappers.get(name)) return "cache-wrapper";
  return undefined;
}

function stringLike(type) {
  if (type.isUnionOrIntersection()) return type.types.some(stringLike);
  const stringOrUntyped = ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown;
  return Boolean(type.flags & stringOrUntyped);
}

function receiverContract(field, graph) {
  if (field === "byFile") return BY_FILE;
  if (field === "parsed") return PARSED;
  if (field === "graph") return GRAPH;
  if (field === "nodes" && graph) return GRAPH_NODES;
  return 0;
}

function createProvenance(root, source, checker) {
  const bindings = collectBindings(source, checker);
  const maskCache = new Map();
  const operationCache = new Map();
  const returnCache = new Map();
  const resolvingOperations = new Set();
  const resolvingValues = new Set();
  const resolvingProjections = new Set();
  const typeAt = (node) => checker.getNonNullableType(checker.getTypeAtLocation(node));
  const symbolAt = (node) => {
    if (ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)) {
      return checker.getShorthandAssignmentValueSymbol(node.parent);
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      return checker.getPropertyOfType(typeAt(node.expression), node.argumentExpression.text);
    }
    return checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
  };
  const canonical = (symbol) => aliasTarget(checker, symbol);

  function propertyType(type, field, location) {
    if (field === ELEMENT) return checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    const property = checker.getPropertyOfType(type, String(field));
    return property && checker.getTypeOfSymbolAtLocation(property, location);
  }

  function operation(node, fields = empty) {
    node = unwrap(node);
    if (!node) return undefined;
    if (!fields.length && operationCache.has(node)) return operationCache.get(node);
    if (resolvingOperations.has(node)) return undefined;
    resolvingOperations.add(node);
    let symbol = symbolAt(node);
    if (fields.length) {
      let type = typeAt(node);
      for (const field of fields) {
        symbol = type && field !== ELEMENT ? checker.getPropertyOfType(type, String(field)) : undefined;
        type = symbol && checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, node));
      }
    }
    let result = nodeOperation(canonical(symbol), root);
    if (!result && ts.isIdentifier(node)) {
      const writes = bindings.get(symbolAt(node));
      if (writes?.length === 1) result = operation(writes[0].value, [...writes[0].fields, ...fields]);
    }
    if (!result && !fields.length && ts.isCallExpression(node) && memberName(node.expression) === "bind") {
      result = operation(node.expression.expression);
    }
    resolvingOperations.delete(node);
    if (!fields.length) operationCache.set(node, result);
    return result;
  }

  function calledOperation(callee) {
    const target = unwrap(callee);
    const field = memberName(target);
    return field === "call" || field === "apply" ? operation(target.expression) : operation(target);
  }

  function isParentFixedPoint(left, right, comparison) {
    const candidate = unwrap(left);
    const input = unwrap(right);
    if (!ts.isIdentifier(input)) return false;
    const writes = ts.isIdentifier(candidate) && bindings.get(symbolAt(candidate));
    const parent = writes?.length === 1 ? unwrap(writes[0].value) : candidate;
    if (!ts.isCallExpression(parent) || calledOperation(parent.expression) !== "parent") return false;
    const argument = unwrap(parent.arguments[0]);
    const origin = symbolAt(input);
    if (!origin || !argument || !ts.isIdentifier(argument) || symbolAt(argument) !== origin) return false;
    return !bindings.get(origin)?.some(({ value }) => parent.end < value.pos && value.pos < comparison.pos);
  }

  function typeName(declaration) {
    const type = declaration?.type;
    if (!type || !ts.isTypeReferenceNode(type)) return undefined;
    return canonical(checker.getSymbolAtLocation(type.typeName))?.getName();
  }

  function typeFacts(node, field, declaration, type = typeAt(node)) {
    if (!type || !stringLike(type)) return 0;
    const annotation = typeName(declaration) ?? type.aliasSymbol?.getName();
    // Bare spelling names seed evidence, but cannot certify a key.
    // A registered identity operation above is the proof boundary.
    return pathName(annotation) | pathName(field);
  }

  function fallback(node, fields) {
    if (!fields.length) {
      const declaration = symbolAt(node)?.valueDeclaration;
      let name;
      if (declaration && ts.isBindingElement(declaration)) {
        name = staticName(declaration.propertyName ?? declaration.name);
        const parent = declaration.parent.parent;
        const graph = ts.isBindingElement(parent) && staticName(parent.propertyName ?? parent.name) === "graph";
        const contract = receiverContract(name, graph);
        if (contract) return contract;
      } else if ((declaration && ts.isParameter(declaration)) || (ts.isIdentifier(node) && !declaration)) {
        name = node.text;
      }
      if (!name && !declaration?.type) return 0;
      if (name && !pathName(name) && !declaration?.type) return 0;
      return typeFacts(node, name, declaration);
    }
    const last = fields.at(-1);
    const graph = last === "nodes" && (fields.at(-2) === "graph" || (fields.length === 1 && facts(node) & GRAPH));
    const contract = receiverContract(last, graph);
    if (contract) return contract;
    let type = typeAt(node);
    let field;
    let annotation;
    for (const item of fields) {
      if (!type) break;
      if (typeof item === "string") {
        field = item;
        annotation = checker.getPropertyOfType(type, field)?.valueDeclaration;
      } else if (stringLike(type)) {
        return 0; // A character of a path is not a path.
      }
      const next = propertyType(type, item, node);
      type = next && checker.getNonNullableType(next);
    }
    const name = field ?? node.text;
    return typeFacts(node, name, annotation, type);
  }

  function returned(fn, fields) {
    if (!fn?.body || fn.getSourceFile() !== source) return undefined;
    let expressions = returnCache.get(fn);
    if (!expressions) {
      expressions = [];
      if (ts.isBlock(fn.body)) {
        const visit = (node) => {
          if (ts.isReturnStatement(node)) expressions.push(node.expression);
          else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
        };
        ts.forEachChild(fn.body, visit);
      } else {
        expressions.push(fn.body);
      }
      returnCache.set(fn, expressions);
    }
    let result;
    for (const expression of expressions) {
      const observed = facts(expression, fields);
      result = result === undefined ? observed : alternatives(result, observed);
    }
    return result;
  }

  function functionAt(node) {
    node = unwrap(node);
    if (node && ts.isFunctionLike(node)) return node;
    const declaration = node && canonical(symbolAt(node))?.valueDeclaration;
    if (!declaration) return undefined;
    if (ts.isFunctionLike(declaration)) return declaration;
    if (declaration.initializer && ts.isFunctionLike(declaration.initializer)) return declaration.initializer;
    return undefined;
  }

  function callFacts(node, fields) {
    const callee = unwrap(node.expression);
    const api = calledOperation(callee);
    if (!fields.length) {
      if (api === "identity") return KEY;
      if (api === "absolute" || api === "realpath") return PATH | ABSOLUTE;
      if (api === "relative") return PATH | RELATIVE;
      if (api === "normalize" || api === "parent") return PATH | (facts(node.arguments[0]) & (ABSOLUTE | RELATIVE));
      if (api === "path") return PATH;
      if (api === "extension") return EXTENSION;
      const method = memberName(callee);
      if (method && /^(?:replace(?:All)?|slice|substring|trim(?:Start|End)?|toLowerCase|toUpperCase)$/.test(method)) {
        return facts(callee.expression) & (PATH | RELATIVE | EXTENSION);
      }
    } else if (fields[0] === ELEMENT && memberName(callee) === "map") {
      const mapped = returned(functionAt(node.arguments[0]), fields.slice(1));
      if (mapped !== undefined) return mapped;
    }
    const local = returned(functionAt(callee), fields);
    if (local) return local;
    if (fields.length) return fallback(node, fields);
    return typeFacts(node, undefined, functionAt(callee));
  }

  function textFacts(text) {
    if (!text || text === "/" || text === "//" || text === "\\" || text === "\\\\") return 0;
    if (path.posix.isAbsolute(text) || path.win32.isAbsolute(text)) return PATH | ABSOLUTE;
    if (/^\.{1,2}[\\/].+|[\\/][^\\/]+\.[A-Za-z\d]+$/.test(text)) return PATH | RELATIVE;
    return 0;
  }

  function evaluate(node, fields) {
    if (ts.isIdentifier(node)) {
      const writes = bindings.get(symbolAt(node));
      if (writes) {
        let result;
        for (const { value, fields: projection } of writes) {
          const observed = facts(value, projection.length ? [...projection, ...fields] : fields);
          result = result === undefined ? observed : alternatives(result, observed);
        }
        if (result) return result;
      }
    }
    if (ts.isConditionalExpression(node)) {
      return alternatives(facts(node.whenTrue, fields), facts(node.whenFalse, fields));
    }
    if (ts.isBinaryExpression(node)) {
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.QuestionQuestionToken:
          return alternatives(facts(node.left, fields), facts(node.right, fields));
        case ts.SyntaxKind.PlusToken:
          if (!fields.length && (operation(node.right) === "separator" || /^[\\/]$/.test(node.right.text))) {
            return facts(node.left) & (PATH | ABSOLUTE | RELATIVE);
          }
          break;
      }
    }
    if (ts.isCallExpression(node)) return callFacts(node, fields);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      let field = memberName(node);
      if (field === undefined) {
        field = ELEMENT;
        if (ts.isNumericLiteral(node.argumentExpression)) field = Number(node.argumentExpression.text);
      }
      return facts(node.expression, [field, ...fields]);
    }
    if (fields.length && ts.isObjectLiteralExpression(node)) {
      const [field, ...rest] = fields;
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property) && staticName(property.name) === field) {
          return facts(property.initializer, rest);
        }
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === field) {
          return facts(property.name, rest);
        }
      }
    }
    if (fields.length && ts.isArrayLiteralExpression(node)) {
      const [index, ...rest] = fields;
      if (typeof index === "number") return facts(node.elements[index], rest);
      if (index === ELEMENT) {
        let result;
        for (const element of node.elements) {
          const observed = ts.isSpreadElement(element) ? facts(element.expression, fields) : facts(element, rest);
          result = result === undefined ? observed : alternatives(result, observed);
        }
        return result ?? 0;
      }
    }
    if (!fields.length && ts.isStringLiteralLike(node)) return textFacts(node.text);
    if (!fields.length && ts.isTemplateExpression(node)) {
      const [first] = node.templateSpans;
      if (!node.head.text && node.templateSpans.length === 1 && /^[/\\]*$/.test(first.literal.text)) {
        return facts(first.expression) & (PATH | ABSOLUTE | RELATIVE);
      }
      if (node.head.text) return textFacts(node.head.text);
    }
    return fallback(node, fields);
  }

  function facts(node, fields = empty) {
    node = unwrap(node);
    if (!node) return 0;
    if (!fields.length && maskCache.has(node)) return maskCache.get(node);
    // Bound recursive assignments like `next = next.parent`, including growing projections.
    const resolving = fields.length ? resolvingProjections : resolvingValues;
    if (resolving.has(node)) return 0;
    resolving.add(node);
    const result = evaluate(node, fields);
    resolving.delete(node);
    if (!fields.length) maskCache.set(node, result);
    return result;
  }

  function isCollection(node, constructor = false) {
    const inspect = (type) => {
      if (type.isUnionOrIntersection()) return type.types.some(inspect);
      const symbol = type.getSymbol();
      const name = symbol?.getName();
      const declaration = symbol?.declarations?.[0];
      if (name && declaration && collectionTypes.test(name) && libTypes.test(declaration.getSourceFile().fileName)) {
        return name.endsWith("SetConstructor") ? "set" : "map";
      }
      if (constructor) return undefined;
      const has = (method) => checker.getPropertyOfType(type, method);
      if ((has("get") && has("set")) || (has("has") && has("add"))) return "map";
      if (/(?:Cache|Memo)/.test(name ?? type.aliasSymbol?.getName() ?? "") && (has("get") || has("has"))) return "map";
      return undefined;
    };
    return inspect(typeAt(node));
  }

  return {
    facts,
    calledOperation,
    isCollection,
    isParentFixedPoint,
    hasSensitivity: (node) => node && checker.getPropertyOfType(typeAt(node), "sensitivity"),
    isRecord: (node) => checker.getIndexTypeOfType(typeAt(node), ts.IndexKind.String),
  };
}

// Exact, bounded exceptions for operations whose semantics are not file identity.
// Each tuple is rule, symbol, and normalized expression.
const allowlistedSites = new Map([
  // Configured multi-part extensions select a parser, never a file.
  ["src/languages.ts", [["path-case", "mappedSupportForFile", "filename . toLowerCase ( )"]]],
  // Query terms use case-insensitive search, returning the original uniquely matched spelling.
  [
    "src/agent/explore.ts",
    [
      ["path-case", "extractFileMentions", "path . basename ( relative ) . toLowerCase ( )"],
      ["path-case", "resolveExactFileTarget", "path . basename ( relative ) . toLowerCase ( )"],
    ],
  ],
  // These sites classify a basename, suffix, or path segment without using the fold as a key.
  [
    "src/agent/file-view.ts",
    [["path-case", "classifySensitiveFile", "path . basename ( filePath ) . toLowerCase ( )"]],
  ],
  ["src/agent/search.ts", [["path-case", "isDocumentationFile", "relFile . toLowerCase ( )"]]],
  ["src/agent/query-index/content.ts", [["path-case", "detectQueryIndexSurface", "relativePath . toLowerCase ( )"]]],
  ["src/graphs/cycles.ts", [["path-case", "isDocumentOnlyCycleFile", "file . toLowerCase ( )"]]],
  ["src/graphs/specifiers.ts", [["path-case", "isHtmlLikeLanguage", "filePath . toLowerCase ( )"]]],
  ["src/indexer/build-cache/json-candidates.ts", [["path-case", "candidateSignature", "file . toLowerCase ( )"]]],
  ["src/indexer/workspace-symbols.ts", [["path-case", "fileSurfaceRank", "file . toLowerCase ( )"]]],
  [
    "src/sql/classify-sql-file.ts",
    [
      ["path-case", "hasPathSegment", String.raw`filePath . replace ( /\\/g , "/" ) . toLowerCase ( )`],
      ["path-case", "classifySqlFile", String.raw`filePath . replace ( /\\/g , "/" ) . toLowerCase ( )`],
    ],
  ],
  [
    "src/util/project-files.ts",
    [
      ["path-case", "couldBeDirectorySymlink", "basename . toLowerCase ( )"],
      ["path-case", "isProjectMetadataDirectoryName", "basename . toLowerCase ( )"],
    ],
  ],
  [
    "src/util/resolution-candidates.ts",
    [["path-case", "fileHasImportableLanguageExtension", "filePath . toLowerCase ( )"]],
  ],
  // Prefer a manifest with the same stem as its parent for deterministic ranking.
  ["src/util/resolution/files.ts", [["path-case", "sortManifestMatches", "path . basename ( dir ) . toLowerCase ( )"]]],
]);

/** @typedef {{file: string, rule: string, symbol: string, fingerprint: string, expression: string, count: number}} Entry */
/** @typedef {Omit<Entry, "count"> & {line: number, column: number}} Site */

function declaredIdentities(source, file) {
  const text = source.text;
  if (!text.includes(annotationPrefix)) return undefined;
  const declarations = new Map();
  const seen = new Set();
  const collect = (comment) => {
    if (comment.kind !== ts.SyntaxKind.SingleLineCommentTrivia || seen.has(comment.pos)) return;
    seen.add(comment.pos);
    const content = text.slice(comment.pos + 2, comment.end).trim();
    if (!content.startsWith(annotationPrefix)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(comment.pos);
    const location = `${file}:${line + 1}:${character + 1}`;
    if (text.slice(comment.pos - character, comment.pos).trim()) {
      throw new Error(`${location}: Path identity annotations must be on their own line.`);
    }
    const body = content.slice(annotationPrefix.length).trim();
    const kind = /^\S+/.exec(body)?.[0] ?? "";
    if (!annotationKinds.includes(kind)) {
      throw new Error(`${location}: Unknown path identity kind ${JSON.stringify(kind)}.`);
    }
    if (!/^\s+--\s+\S/.test(body.slice(kind.length))) {
      throw new Error(`${location}: Path identity annotations require a nonempty reason after --.`);
    }
    declarations.set(line + 1, { kind, location, matches: 0 });
  };
  // Read trivia at parsed token boundaries so annotation-like text in strings,
  // templates and block comments cannot suppress a finding.
  const visit = (node) => {
    if (node.kind <= ts.SyntaxKind.LastToken) {
      for (const comment of ts.getLeadingCommentRanges(text, node.pos) ?? empty) collect(comment);
      for (const comment of ts.getTrailingCommentRanges(text, node.end) ?? empty) collect(comment);
    }
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  return declarations;
}

function scanSource(root, source, checker, file, sites, realpathNames, annotations) {
  const { facts, calledOperation, isCollection, isParentFixedPoint, hasSensitivity, isRecord } = createProvenance(
    root,
    source,
    checker,
  );
  const inIndexer = file.startsWith("src/indexer/");
  const allowed = allowlistedSites.get(file);
  const exemptions = allowed && new Set(allowed.map(([rule, symbol, text]) => `${rule}\0${symbol}\0${text}`));
  const declarations = declaredIdentities(source, file);
  const report = (node, rule) => {
    const symbol = enclosingSymbol(node, source);
    const tokens = normalizedTokens(node, source);
    const text = tokens.join(" ");
    if (exemptions?.delete(`${rule}\0${symbol}\0${text}`)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    const declaration = declarations?.get(line);
    if (declaration) {
      declaration.matches += 1;
      return;
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([file, rule, symbol, tokens]))
      .digest("hex");
    sites.push({
      file,
      rule,
      symbol,
      fingerprint,
      expression: text.slice(0, 160),
      line: line + 1,
      column: character + 1,
    });
  };
  const containment = (receiver, prefix) => {
    if (!(facts(receiver) & (PATH | KEY))) return false;
    if (facts(prefix) & (PATH | KEY)) return true;
    const text = unwrap(prefix)?.text;
    return Boolean(facts(receiver) & RELATIVE) && (text === ".." || text === "../" || text === "..\\");
  };
  const rawKey = (call, callee, method, key) => {
    if (!key || !collectionMethods.has(method)) return;
    if (mapMethods.has(method)) {
      const receiver = facts(callee.expression);
      if (receiver & (BY_FILE | PARSED | GRAPH_NODES)) {
        if (!(facts(key) & KEY)) {
          if (receiver & BY_FILE) report(call, "by-file-key");
          if (receiver & PARSED) report(call, "parsed-key");
          if (receiver & GRAPH_NODES) report(call, "graph-node-key");
        }
        return;
      }
    }
    if (inIndexer && rawPath(facts(key)) && isCollection(callee.expression)) report(call, "raw-path-key");
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const method = memberName(callee);
      const [argument, key, options] = node.arguments;
      if ((!method || realpathNames.has(method)) && calledOperation(callee) === "realpath") {
        report(node, "direct-realpath");
      }
      if (
        method === "toLowerCase" ||
        method === "toUpperCase" ||
        (method === "localeCompare" && hasSensitivity(options))
      ) {
        const receiver = facts(callee.expression);
        // node:path.extname returns an extension for classification, not a spelling or key.
        if (receiver & (PATH | KEY)) report(node, "path-case");
      } else if (method === "startsWith" && containment(callee.expression, argument)) {
        report(node, "manual-containment");
      }
      if (method) rawKey(node, callee, method, argument);
      if (inIndexer) {
        if (rawPath(facts(key)) && calledOperation(callee) === "cache-wrapper") report(node, "raw-path-key");
        if (
          method === "fromEntries" &&
          rawPath(facts(argument, [ELEMENT, 0])) &&
          calledOperation(callee) === "record-from-entries"
        )
          report(node, "raw-path-key");
      }
    } else if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (
        operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        operator === ts.SyntaxKind.ExclamationEqualsEqualsToken
      ) {
        if (facts(node.right) & ABSOLUTE && facts(node.left) & ABSOLUTE) {
          // Comparing a path to its own lexical parent only detects the end of a walk.
          const fixedPoint =
            isParentFixedPoint(node.left, node.right, node) || isParentFixedPoint(node.right, node.left, node);
          if (!fixedPoint) report(node, "absolute-equality");
        }
      }
    } else if (inIndexer && ts.isNewExpression(node) && node.arguments?.[0]) {
      const collection = isCollection(node.expression, true);
      if (collection) {
        const projection = collection === "set" ? [ELEMENT] : [ELEMENT, 0];
        if (rawPath(facts(node.arguments[0], projection))) report(node, "raw-path-key");
      }
    } else if (inIndexer && ts.isElementAccessExpression(node)) {
      if (rawPath(facts(node.argumentExpression)) && isRecord(node.expression)) report(node, "raw-path-key");
    } else if (inIndexer && ts.isComputedPropertyName(node) && ts.isObjectLiteralElementLike(node.parent)) {
      if (rawPath(facts(node.expression))) report(node, "raw-path-key");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const { kind, location, matches } of declarations?.values() ?? empty) {
    if (!matches) throw new Error(`${location}: Stale path identity annotation: no flagged site on the next line.`);
    if (matches > 1) throw new Error(`${location}: Put each flagged path identity site on its own line.`);
    annotations[kind] += 1;
  }
}

/** @param {string} root @returns {{sites: Site[], annotations: Record<string, number>}} */
export function collectSites(root) {
  const scanned = ts.sys.readDirectory(
    path.join(root, "src"),
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    ["viewer/vendor"], // Third-party browser bundles.
  );
  const program = ts.createProgram({ rootNames: scanned, options: compilerOptions(root) });
  const checker = program.getTypeChecker();
  // Namespace re-exports can rename a builtin method. Collect their names once so
  // the disk rule does not resolve every method call in the repository.
  const realpathNames = new Set(["realpath", "realpathSync", "native", "call", "apply"]);
  for (const file of scanned) {
    const source = program.getSourceFile(file);
    for (const statement of source?.statements ?? empty) {
      if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause))
        continue;
      for (const { name } of statement.exportClause.elements) {
        const target = aliasTarget(checker, checker.getSymbolAtLocation(name));
        if (nodeOperation(target, root) === "realpath") realpathNames.add(name.text);
      }
    }
  }
  const sites = [];
  const annotations = Object.fromEntries(annotationKinds.map((kind) => [kind, 0]));
  for (const file of scanned) {
    const relative = relativeFile(root, file);
    // This module implements the policy rather than consuming it. Keep it in the
    // TypeScript program to resolve imported helpers, but never audit its internals.
    if (relative === sharedPaths) continue;
    const source = program.getSourceFile(file);
    if (source && !source.isDeclarationFile)
      scanSource(root, source, checker, relative, sites, realpathNames, annotations);
  }
  return { sites, annotations };
}

/** @param {Site[]} sites @returns {{schemaVersion: number, sites: Entry[]}} */
export function baselineFor(sites) {
  const entries = new Map();
  for (const { line: _line, column: _column, ...site } of sites) {
    const existing = entries.get(site.fingerprint);
    if (existing) existing.count += 1;
    else entries.set(site.fingerprint, { ...site, count: 1 });
  }
  const sorted = [...entries.values()].sort((left, right) => {
    const a = `${left.file}:${left.rule}:${left.fingerprint}`;
    const b = `${right.file}:${right.rule}:${right.fingerprint}`;
    return a < b ? -1 : Number(a > b);
  });
  return { schemaVersion: 1, sites: sorted };
}

function readBaseline(text, label) {
  const data = JSON.parse(text);
  if (data?.schemaVersion !== 1 || !Array.isArray(data.sites))
    throw new Error(`Invalid path identity baseline: ${label}.`);
  const seen = new Set();
  for (const entry of data.sites) {
    const valid =
      typeof entry?.file === "string" &&
      typeof entry.symbol === "string" &&
      typeof entry.expression === "string" &&
      rules.includes(entry.rule) &&
      typeof entry.fingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(entry.fingerprint) &&
      Number.isSafeInteger(entry.count) &&
      entry.count >= 1;
    if (!valid || seen.has(entry.fingerprint)) throw new Error(`Invalid or duplicate baseline entry: ${label}.`);
    seen.add(entry.fingerprint);
  }
  return data;
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
}

function readBaseBaseline(root, baseRef) {
  const ref = `refs/remotes/origin/${baseRef}`;
  const base = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (git(root, ["ls-tree", base, "--", baselineFile])) {
    return readBaseline(git(root, ["show", `${base}:${baselineFile}`]), ref);
  }
  // The first PR can introduce the guard, but cannot introduce src/ changes with it.
  const changed = git(root, ["diff", "--name-only", "--no-ext-diff", base, "--", "src"]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "--", "src"]);
  if (changed || untracked)
    throw new Error(`Cannot introduce a path identity baseline with src/ changes against ${ref}.`);
  return undefined;
}

function excess(entries, approved) {
  const counts = new Map(approved.map((entry) => [entry.fingerprint, entry.count]));
  return entries.filter((entry) => entry.count > (counts.get(entry.fingerprint) ?? 0));
}

function describe(entry, location = entry.file) {
  return `${location} [${entry.rule}] ${entry.symbol}: ${entry.expression}`;
}

/** @param {string} root @param {Site[]} sites @param {{write?: boolean, bootstrap?: boolean, baseRef?: string}} [options] */
export function checkBaseline(root, sites, { write = false, bootstrap = false, baseRef } = {}) {
  const file = path.join(root, baselineFile);
  if (bootstrap) {
    if (!write) throw new Error("--bootstrap requires --write-baseline.");
    const ref = baseRef || "main";
    if (readBaseBaseline(root, ref)) {
      throw new Error(`Cannot bootstrap: origin/${ref} already has a path identity baseline.`);
    }
    fs.writeFileSync(file, JSON.stringify(baselineFor(sites), null, 2) + "\n");
    return;
  }
  if (!fs.existsSync(file)) throw new Error(`Missing ${baselineFile}; regeneration cannot create a baseline.`);
  const baseline = readBaseline(fs.readFileSync(file, "utf8"), baselineFile);
  if (baseRef) {
    const base = readBaseBaseline(root, baseRef);
    if (base) {
      const additions = excess(baseline.sites, base.sites);
      if (additions.length) {
        throw new Error(
          `Path identity baseline exceeds origin/${baseRef}:\n${additions.map((site) => describe(site)).join("\n")}`,
        );
      }
    }
  }
  const current = baselineFor(sites);
  const additions = excess(current.sites, baseline.sites);
  if (additions.length) {
    const added = new Set(additions.map((site) => site.fingerprint));
    const locations = sites.filter((site) => added.has(site.fingerprint));
    const details = locations.map((site) => describe(site, `${site.file}:${site.line}:${site.column}`));
    throw new Error(
      `New path identity sites:\n${details.join("\n")}\nUse the shared path API or declare the intended identity; do not baseline new sites.`,
    );
  }
  const stale = excess(baseline.sites, current.sites);
  if (stale.length && !write) {
    throw new Error(
      `Stale path identity baseline entries:\n${stale.map((site) => describe(site)).join("\n")}\nRun: ${refreshCommand}`,
    );
  }
  if (stale.length) fs.writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
}

function main() {
  const started = performance.now();
  const [mode = "--check", ...rest] = process.argv.slice(2);
  const write = mode === "--write-baseline";
  const bootstrap = write && rest.length === 1 && rest[0] === "--bootstrap";
  if ((rest.length && !bootstrap) || !["--check", "--list", "--write-baseline"].includes(mode)) {
    throw new Error("Usage: node scripts/path-identity-inventory.mjs [--check|--list|--write-baseline [--bootstrap]]");
  }
  const { sites, annotations } = collectSites(defaultRoot);
  if (mode === "--list") {
    for (const site of sites) console.log(describe(site, `${site.file}:${site.line}:${site.column}`));
    return;
  }
  checkBaseline(defaultRoot, sites, { write, bootstrap, baseRef: process.env.GITHUB_BASE_REF });
  const counts = new Map(rules.map((rule) => [rule, 0]));
  for (const site of sites) counts.set(site.rule, counts.get(site.rule) + 1);
  const summary = [...counts].map(([rule, count]) => `${rule}=${count}`).join(", ");
  const declarations = Object.entries(annotations)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(", ");
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  const action = bootstrap ? "Bootstrapped path identity baseline" : "Path identity baseline matches";
  console.log(`${action}: ${sites.length} sites (${seconds} s).\n${summary}\nDeclared identities: ${declarations}`);
}

if (path.resolve(process.argv[1] ?? "") === script) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
