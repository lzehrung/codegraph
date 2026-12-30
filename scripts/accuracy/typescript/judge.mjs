// The TypeScript compiler as the judge: one program over an explicit file list
// and explicit options, read from memory. Nothing is emitted, no plugin or
// project script runs, and no node_modules are visible.
import path from "node:path";
import ts from "typescript";
import { compiled } from "./components.mjs";

export const SOURCE_FILE = /\.(?:[cm]?tsx?|[cm]?jsx?|vue|svelte)$/i;
const VIRTUAL_ROOT = "/codegraph-truth";
const BASE_OPTIONS = {
  target: "es2022",
  module: "esnext",
  moduleResolution: "bundler",
  lib: ["es2022", "dom", "dom.iterable"],
  types: [],
  allowJs: true,
  checkJs: false,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  jsx: "preserve",
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
};
const COMMONJS_GLOBALS = new Set(["require", "module", "exports"]);
const COMPILER_GLOBALS = new Set(["undefined", "arguments", "globalThis"]);

const slashed = (file) => file.replaceAll("\\", "/");

function parseOptions(compilerOptions, root) {
  const { options, errors } = ts.convertCompilerOptionsFromJson({ ...BASE_OPTIONS, ...compilerOptions }, root);
  if (errors.length) throw new Error(`Invalid compiler options: ${errors.map((e) => e.messageText).join("; ")}`);
  return options;
}

function directoriesOf(files) {
  const directories = new Set();
  for (const file of files) {
    for (let dir = path.posix.dirname(file); !directories.has(dir); dir = path.posix.dirname(dir)) {
      directories.add(dir);
      if (dir === "/") break;
    }
  }
  return directories;
}

function isAssignmentPattern(literal) {
  let node = literal;
  while (node.parent) {
    const parent = node.parent;
    if (ts.isBinaryExpression(parent))
      return parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    if (ts.isForOfStatement(parent)) return parent.initializer === node;
    const nested =
      ts.isPropertyAssignment(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isSpreadAssignment(parent) ||
      ts.isSpreadElement(parent);
    if (!nested) return false;
    node = parent;
  }
  return false;
}

function isLiteralMember(node) {
  const parent = node.parent;
  if (parent.name !== node || !parent.parent || !ts.isObjectLiteralExpression(parent.parent)) return false;
  return (
    ts.isPropertyAssignment(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent)
  );
}

function isJsxTag(node) {
  const parent = node.parent;
  const opening =
    ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent);
  return opening && parent.tagName === node;
}

function isMemberName(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  return ts.isQualifiedName(parent) && parent.right === node;
}

function isTypePosition(node) {
  let current = node;
  while (ts.isQualifiedName(current.parent) || ts.isPropertyAccessExpression(current.parent)) current = current.parent;
  const parent = current.parent;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isImportTypeNode(parent)) return true;
  if (!ts.isExpressionWithTypeArguments(parent) || !ts.isHeritageClause(parent.parent)) return false;
  const clause = parent.parent;
  return clause.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(clause.parent);
}

// `require`, `module`, `exports` and `module.exports` unless the file declares
// its own name.
function isCommonJsGlobal(node, symbol) {
  const parent = node.parent;
  if (isMemberName(node)) {
    if (node.text !== "exports" || !ts.isPropertyAccessExpression(parent)) return false;
    return ts.isIdentifier(parent.expression) && parent.expression.text === "module";
  }
  const declarations = symbol?.declarations ?? [];
  return !declarations.some((d) => ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d) || ts.isParameter(d));
}

function identifiersOf(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      // A `this` parameter and the `const` of `as const` are keywords.
      const assertion = node.text === "const" && ts.isTypeReferenceNode(node.parent);
      if (node.text !== "this" && !assertion) found.push(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * Builds the program for one project. `texts` maps project-relative paths to
 * file text, including package.json and imported JSON.
 */
export function createJudge(id, compilerOptions, texts, registry = ts.createDocumentRegistry()) {
  const root = `${VIRTUAL_ROOT}/${id}`;
  const options = parseOptions(compilerOptions, root);
  const libDir = `${slashed(path.dirname(ts.getDefaultLibFilePath(options)))}/`;
  const virtual = new Map();
  // The name of each file for the compiler, and the file behind each name.
  const hosted = new Map();
  const own = new Map();
  const wholes = new Map();
  function put(file, source) {
    const { name, text, wholeAt } = compiled(file, source);
    virtual.set(`${root}/${name}`, text);
    hosted.set(file, `${root}/${name}`);
    own.set(`${root}/${name}`, file);
    wholes.set(file, wholeAt);
  }
  for (const [file, text] of texts) put(file, text);
  const versions = new Map();
  const directories = directoriesOf(virtual.keys());
  const sources = [...texts.keys()].filter((file) => SOURCE_FILE.test(file)).sort();
  const read = (file) => virtual.get(file) ?? (file.startsWith(libDir) ? ts.sys.readFile(file) : undefined);
  const host = {
    getScriptFileNames: () => sources.map((file) => hosted.get(file)),
    getScriptVersion: (file) => String(versions.get(file) ?? 0),
    getScriptSnapshot: (file) => {
      const text = read(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCompilationSettings: () => options,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
    fileExists: (file) => virtual.has(file) || (file.startsWith(libDir) && ts.sys.fileExists(file)),
    readFile: read,
    // Resolving `.` or `..` probes a directory with a trailing separator.
    directoryExists: (directory) =>
      directories.has(path.posix.normalize(directory).replace(/\/$/, "")) ||
      `${slashed(directory)}/`.startsWith(libDir),
    getDirectories: () => [],
    realpath: (file) => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const service = ts.createLanguageService(host, registry);
  let program;
  let checker;
  const current = () => {
    if (!program) {
      program = service.getProgram();
      checker = program.getTypeChecker();
    }
    return { program, checker };
  };

  const relative = (fileName) => own.get(fileName);
  const sourceFile = (file) => current().program.getSourceFile(hosted.get(file));
  function position(file, offset) {
    const point = sourceFile(file).getLineAndCharacterOfPosition(offset);
    return [file, point.line + 1, point.character + 1];
  }
  const offsetAt = (file, line, column) => sourceFile(file).getPositionOfLineAndCharacter(line - 1, column - 1);
  const isLib = (declaration) => slashed(declaration.getSourceFile().fileName).startsWith(libDir);
  const isProject = (declaration) => relative(declaration.getSourceFile().fileName) !== undefined;

  // The positions a go-to-definition answer may land on for one declaration.
  function anchorsOf(declaration) {
    const source = declaration.getSourceFile();
    const file = relative(source.fileName);
    const at = (node) => position(file, node.getStart(source));
    if (ts.isSourceFile(declaration) || declaration.getStart(source) >= wholes.get(file)) return [[file, 1, 1]];
    const name = ts.getNameOfDeclaration(declaration);
    if (name) {
      const key = ts.isComputedPropertyName(name) ? name.expression : name;
      const anchors = key === name ? [at(name)] : [at(name), at(key)];
      // For a quoted key TypeScript starts the declaration at the quote but its references at the first character.
      if (ts.isStringLiteralLike(key) && key.text && SOURCE_FILE.test(file)) {
        if (
          ts.isObjectLiteralElementLike(declaration) ||
          ts.isClassElement(declaration) ||
          ts.isTypeElement(declaration)
        ) {
          anchors.push(position(file, key.getStart(source) + 1));
        }
      }
      return anchors;
    }
    // Anonymous declarations: any of the tokens that introduce them.
    const anchors = [at(declaration)];
    if (ts.isExportAssignment(declaration)) anchors.push(at(declaration.expression));
    for (const child of declaration.getChildren(source)) {
      const keyword =
        child.kind === ts.SyntaxKind.ConstructorKeyword ||
        child.kind === ts.SyntaxKind.FunctionKeyword ||
        child.kind === ts.SyntaxKind.ClassKeyword;
      if (keyword) anchors.push(at(child));
      if (child.kind === ts.SyntaxKind.SyntaxList) {
        for (const modifier of child.getChildren(source)) {
          if (modifier.kind === ts.SyntaxKind.DefaultKeyword) anchors.push(at(modifier));
        }
      }
    }
    return anchors;
  }

  function anchorsOfAll(declarations) {
    const seen = new Map();
    for (const declaration of declarations) {
      if (!isProject(declaration)) continue;
      for (const anchor of anchorsOf(declaration)) seen.set(anchor.join(":"), anchor);
    }
    return [...seen.values()];
  }

  // Follows an alias symbol to the declaration, keeping the bindings it passed.
  function resolveAlias(symbol) {
    const { checker: types } = current();
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return { target: symbol, bindings: [] };
    const bindings = [];
    const seen = new Set();
    let step = symbol;
    while (step && step.flags & ts.SymbolFlags.Alias && !seen.has(step)) {
      seen.add(step);
      bindings.push(...(step.declarations ?? []));
      step = types.getImmediateAliasedSymbol(step);
    }
    return { target: types.getAliasedSymbol(symbol), bindings };
  }

  const unknown = (role, reason) => ({ role, targets: [], alternates: [], reason, unknown: true });
  const builtin = (role) => ({ role, targets: [], alternates: [], reason: "builtin" });
  const self = (node) => [position(relative(node.getSourceFile().fileName), node.getStart())];

  // Verdict for a symbol the compiler resolved (after aliases).
  function judgeSymbol(role, symbol, node) {
    const { target, bindings } = resolveAlias(symbol);
    const declarations = target?.declarations;
    const alternates = anchorsOfAll(bindings);
    if (!declarations?.length) {
      if (bindings.length) return { ...unknown(role, "missing-module"), alternates };
      if (COMPILER_GLOBALS.has(target?.name)) return builtin(role);
      return unknown(role, "synthetic-symbol");
    }
    const project = declarations.filter(isProject);
    const inLib = declarations.some(isLib);
    if (!project.length) return inLib ? builtin(role) : unknown(role, "outside-project");
    const targets = anchorsOfAll(project);
    alternates.push(...forwardedAnchors(project));
    const declares = node && project.some((d) => d === node.parent && ts.getNameOfDeclaration(d) === node);
    const index = target.name === "__index";
    const verdict = {
      role: index ? "index" : role,
      targets,
      alternates,
      imported: bindings.length > 0,
      declares: Boolean(declares),
      // Augmented builtins and index signatures also allow a refusal.
      refusalOk: inLib || index,
    };
    return project.some(untypedRequire) ? untyped(verdict) : verdict;
  }

  const untyped = (verdict) => ({ ...verdict, reason: "untyped-require", unknown: true, declares: false });

  // Without Node types the compiler sees no module behind `require` in a
  // TypeScript file: what it binds is untyped there, though not at run time.
  function untypedRequire(declaration) {
    let node = declaration;
    while (ts.isBindingElement(node) || ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
      node = node.parent;
    }
    if (!ts.isVariableDeclaration(node) || /\.[cm]?jsx?$/i.test(node.getSourceFile().fileName)) return false;
    let call = node.initializer;
    while (call && ts.isPropertyAccessExpression(call)) call = call.expression;
    if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
    return call.expression.text === "require" && !current().checker.getSymbolAtLocation(call.expression);
  }

  function propertyOfType(type, name) {
    const types = type?.isUnion() ? type.types : [type];
    return types.flatMap((part) => part?.getProperty(name)?.declarations ?? []);
  }

  function contextualDeclarations(literal, name) {
    const contextual = current().checker.getContextualType(literal);
    return contextual ? propertyOfType(contextual, name) : [];
  }

  // `{ value }`, `exports.name = value` and `exports.name = function value`
  // declare a property that forwards a value; answering the value's own
  // declaration is also accepted.
  function forwardedValue(declaration) {
    const { checker: types } = current();
    if (ts.isShorthandPropertyAssignment(declaration)) return types.getShorthandAssignmentValueSymbol(declaration);
    const assignment = ts.isPropertyAccessExpression(declaration) ? declaration.parent : declaration;
    if (!ts.isBinaryExpression(assignment)) return undefined;
    const value = assignment.right;
    if (ts.isIdentifier(value)) return types.getSymbolAtLocation(value);
    const named = (ts.isFunctionExpression(value) || ts.isClassExpression(value)) && value.name;
    return named ? types.getSymbolAtLocation(value.name) : undefined;
  }

  function forwardedAnchors(declarations) {
    const values = declarations.map(forwardedValue).filter(Boolean);
    return anchorsOfAll(values.flatMap((value) => resolveAlias(value).target?.declarations ?? []));
  }

  function judgeShorthand(node, parent) {
    const { checker: types } = current();
    const { target, bindings } = resolveAlias(types.getShorthandAssignmentValueSymbol(parent));
    const values = target?.declarations ?? [];
    const literal = parent.parent;
    const property = isAssignmentPattern(literal)
      ? (types.getPropertySymbolOfDestructuringAssignment(node)?.declarations ?? [])
      : contextualDeclarations(literal, node.text);
    const declarations = [...values, ...property.filter((d) => d !== parent)];
    const alternates = [...anchorsOfAll(bindings), ...self(node)];
    if (!declarations.some(isProject)) {
      if (declarations.some(isLib)) return { ...builtin("shorthand"), alternates };
      return { ...unknown("shorthand", bindings.length ? "missing-module" : "unresolved"), alternates };
    }
    return { role: "shorthand", targets: anchorsOfAll(declarations), alternates, refusalOk: values.some(isLib) };
  }

  function judgeBinding(node, parent) {
    const { checker: types } = current();
    const pattern = parent.parent;
    // CommonJS `const { a } = require("./m")` binds an alias.
    const symbol = parent.name === node ? types.getSymbolAtLocation(node) : undefined;
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) return judgeAliasDeclaration(node);
    if (parent.propertyName === node) {
      const declarations = propertyOfType(types.getTypeAtLocation(pattern), node.text);
      if (!declarations.length) return unknown("key", "no-member");
      if (!declarations.some(isProject)) return declarations.some(isLib) ? builtin("key") : unknown("key", "outside");
      return { role: "key", targets: anchorsOfAll(declarations), alternates: forwardedAnchors(declarations) };
    }
    const shorthand = !parent.propertyName && !parent.dotDotDotToken;
    const property = shorthand ? propertyOfType(types.getTypeAtLocation(pattern), node.text) : [];
    const verdict = {
      role: shorthand ? "binding" : "decl",
      targets: anchorsOfAll([parent, ...property]),
      alternates: forwardedAnchors(property),
      declares: true,
    };
    return untypedRequire(parent) ? untyped(verdict) : verdict;
  }

  function judgeLiteralMember(node) {
    const { checker: types } = current();
    const member = node.parent;
    const literal = member.parent;
    const name = ts.isComputedPropertyName(node) ? undefined : node.text;
    const contextual = isAssignmentPattern(literal)
      ? (types.getPropertySymbolOfDestructuringAssignment(node)?.declarations ?? [])
      : contextualDeclarations(literal, name);
    const others = contextual.filter((d) => d !== member);
    if (others.some(isProject)) return { role: "key", targets: anchorsOfAll(others), alternates: self(node) };
    // A key that only implements a builtin member still declares a property.
    const refusalOk = others.some(isLib);
    return { role: "decl", targets: self(node), alternates: [], declares: !refusalOk, refusalOk };
  }

  function judgeJsxAttribute(node) {
    const { checker: types } = current();
    const attributes = node.parent.parent;
    const contextual = types.getContextualType(attributes);
    const declarations = contextual ? propertyOfType(contextual, node.text) : [];
    if (!declarations.length) return unknown("key", "no-props-type");
    if (!declarations.some(isProject)) return declarations.some(isLib) ? builtin("key") : unknown("key", "outside");
    return { role: "key", targets: anchorsOfAll(declarations), alternates: [] };
  }

  function judgeSpecifier(node, parent) {
    const { checker: types } = current();
    if (ts.isImportSpecifier(parent)) {
      const binding = resolveAlias(types.getSymbolAtLocation(parent.name));
      const verdict = judgeSymbol("import", binding.target, null);
      if (verdict.unknown && !binding.target?.declarations?.length) verdict.reason = "missing-module";
      if (parent.propertyName === node) return { ...verdict, role: "import-name", declares: false, alternates: [] };
      if (!parent.propertyName) return { ...verdict, alternates: self(node) };
      // `a as b` declares b and refers to a.
      const targets = [...self(node), ...verdict.targets];
      return { role: "alias", targets, alternates: [], declares: true, refusalOk: verdict.unknown };
    }
    const exported = parent.name === node;
    if (!exported || !parent.propertyName) {
      const verdict = judgeSymbol("export", types.getExportSpecifierLocalTargetSymbol(parent), null);
      return { ...verdict, declares: false, alternates: [...verdict.alternates, ...(exported ? self(node) : [])] };
    }
    const verdict = judgeSymbol("export", types.getSymbolAtLocation(node), null);
    const targets = [...self(node), ...verdict.targets];
    return { role: "alias", targets, alternates: [], declares: true, refusalOk: verdict.unknown };
  }

  function judgeAliasDeclaration(node) {
    const { checker: types } = current();
    const { target, bindings } = resolveAlias(types.getSymbolAtLocation(node));
    const declarations = target?.declarations ?? [];
    const moduleLike = declarations.some(ts.isSourceFile);
    const originals = anchorsOfAll(declarations);
    const verdict = {
      role: moduleLike ? "namespace-alias" : "alias",
      targets: [...self(node), ...originals],
      alternates: anchorsOfAll(bindings),
      declares: true,
      refusalOk: !originals.length,
    };
    // A require the compiler cannot resolve may bind anything at run time.
    const required = ts.isVariableDeclaration(node.parent) || ts.isBindingElement(node.parent);
    return required && !originals.length ? untyped(verdict) : verdict;
  }

  function judgeReference(node) {
    const { checker: types } = current();
    let symbol = types.getSymbolAtLocation(node);
    const parent = node.parent;
    const role = isMemberName(node) ? "member" : isTypePosition(node) ? "type" : "use";
    const source = node.getSourceFile();
    const script = /\.[cm]?jsx?$/i.test(source.fileName);
    // `require`, `module` and `exports` in a script are the runtime's own names.
    if (script && COMMONJS_GLOBALS.has(node.text) && isCommonJsGlobal(node, symbol)) return builtin("use");
    if (!symbol) {
      if (!isMemberName(node)) return unknown(role, "unresolved");
      const receiver = ts.isPropertyAccessExpression(parent) ? parent.expression : parent.left;
      const type = types.getTypeAtLocation(receiver);
      if (type.flags & ts.TypeFlags.Any) return unknown(role, "any-receiver");
      return unknown(role, type.flags & ts.TypeFlags.Unknown ? "unknown-receiver" : "no-member");
    }
    const declarationName = symbol.declarations?.some((d) => ts.getNameOfDeclaration(d) === node && d === parent);
    // `const x = require("./m")` in a script declares an alias.
    if (declarationName && symbol.flags & ts.SymbolFlags.Alias) return judgeAliasDeclaration(node);
    return judgeSymbol(declarationName ? "decl" : role, symbol, node);
  }

  function labelTarget(node) {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isLabeledStatement(parent) && parent.label.text === node.text) return parent.label;
    }
    return undefined;
  }

  /** The compiler's verdict for one identifier node. */
  function verdict(node) {
    current();
    const parent = node.parent;
    if (ts.isLabeledStatement(parent) && parent.label === node) {
      return { role: "label", targets: self(node), alternates: [], declares: true };
    }
    if ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) {
      const label = labelTarget(node);
      return label ? { role: "label-use", targets: self(label), alternates: [] } : unknown("label-use", "unresolved");
    }
    if (ts.isMetaProperty(parent)) return builtin("keyword");
    // A tuple element label names nothing the compiler can resolve.
    if (ts.isNamedTupleMember(parent) && parent.name === node) return unknown("tuple-label", "tuple-label");
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return judgeShorthand(node, parent);
    if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)) {
      if (parent.name === node || parent.propertyName === node) return judgeBinding(node, parent);
    }
    if (isLiteralMember(node)) return judgeLiteralMember(node);
    if (ts.isJsxAttribute(parent) && parent.name === node) return judgeJsxAttribute(node);
    if (isJsxTag(node) && /^[a-z]/.test(node.text)) {
      const symbol = current().checker.getSymbolAtLocation(node);
      return symbol ? judgeSymbol("jsx-intrinsic", symbol, null) : unknown("jsx-intrinsic", "no-props-type");
    }
    if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return judgeSpecifier(node, parent);
    const importName =
      (ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent)) &&
      parent.name === node;
    if (importName || ts.isNamespaceExport(parent)) return judgeAliasDeclaration(node);
    return judgeReference(node);
  }

  // The innermost node at an offset; comment positions land on a container.
  function nodeAt(source, offset) {
    let node = source;
    for (;;) {
      const next = ts.forEachChild(node, (child) =>
        child.getStart(source) <= offset && offset < child.end ? child : undefined,
      );
      if (!next) return node;
      node = next;
    }
  }

  function location(fileName, offset) {
    const file = relative(fileName);
    if (file === undefined) return undefined;
    const source = sourceFile(file);
    const node = nodeAt(source, offset);
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.getStart(source) === offset) {
      return { file, offset, kind: "identifier" };
    }
    return ts.isStringLiteralLike(node) ? { file, offset, kind: "string" } : { file, offset, kind: "comment" };
  }

  /** Every reference the language service lists, without comment mentions. */
  function references(file, offset) {
    const found = new Map();
    for (const group of service.findReferences(hosted.get(file), offset) ?? []) {
      for (const entry of group.references) {
        const at = location(entry.fileName, entry.textSpan.start);
        if (at && at.kind !== "comment") found.set(`${at.file}:${at.offset}`, at);
      }
    }
    return [...found.values()];
  }

  /**
   * The language service rename. `keepNames` keeps import and export names with
   * `x as y` forms; without it the rename runs through re-exports.
   */
  function rename(file, offset, keepNames = true) {
    const fileName = hosted.get(file);
    const info = service.getRenameInfo(fileName, offset, {});
    if (!info.canRename) return { refused: info.localizedErrorMessage };
    const preferences = { providePrefixAndSuffixTextForRename: keepNames };
    const locations = new Map();
    let external = false;
    let entries;
    try {
      entries = service.findRenameLocations(fileName, offset, false, false, preferences) ?? [];
    } catch {
      // The service itself fails on some imports that lead nowhere.
      return { failed: true };
    }
    for (const entry of entries) {
      const at = location(entry.fileName, entry.textSpan.start);
      if (!at) external = true;
      else if (at.kind !== "comment") {
        locations.set(`${at.file}:${at.offset}`, {
          ...at,
          prefix: entry.prefixText ?? "",
          suffix: entry.suffixText ?? "",
        });
      }
    }
    return { locations: [...locations.values()], external };
  }

  // A member of a class or interface whose base the compiler cannot see may
  // have to keep its name.
  function unseenBase(declaration, seen = new Set()) {
    const { checker: types } = current();
    if (seen.has(declaration)) return false;
    seen.add(declaration);
    for (const clause of declaration.heritageClauses ?? []) {
      for (const base of clause.types) {
        const type = types.getTypeAtLocation(base);
        if (type.flags & ts.TypeFlags.Any) return true;
        const parts = type.isIntersection() ? type.types : [type];
        for (const part of parts) {
          for (const d of part.symbol?.declarations ?? []) {
            if ((ts.isClassLike(d) || ts.isInterfaceDeclaration(d)) && unseenBase(d, seen)) return true;
          }
        }
      }
    }
    return false;
  }

  function hasUnseenBase(node) {
    let declaration = node.parent;
    if (ts.isParameter(declaration)) declaration = declaration.parent;
    const container = declaration.parent;
    if (!container || !(ts.isClassLike(container) || ts.isInterfaceDeclaration(container))) return false;
    return unseenBase(container);
  }

  function diagnostics(files) {
    const { program: view } = current();
    const found = [];
    for (const file of files) {
      const source = sourceFile(file);
      for (const diagnostic of [...view.getSyntacticDiagnostics(source), ...view.getSemanticDiagnostics(source)]) {
        if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
        const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
        const start = diagnostic.start ?? 0;
        found.push({ file, start, code: diagnostic.code, message });
      }
    }
    return found;
  }

  return {
    root,
    sources,
    texts,
    registry,
    compilerOptions,
    sourceFile,
    position,
    offsetAt,
    identifiers: (file) => identifiersOf(sourceFile(file)),
    /** The components that an import can only take as a whole. */
    wholes: () => sources.filter((file) => wholes.get(file) !== undefined),
    brokenFiles: () => sources.filter((file) => service.getSyntacticDiagnostics(hosted.get(file)).length),
    diagnostics,
    starExports(file) {
      const { checker: types } = current();
      const sources = [];
      for (const statement of sourceFile(file).statements) {
        if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) continue;
        const target = types.getSymbolAtLocation(statement.moduleSpecifier);
        if (!target) continue;
        const names = types.getExportsOfModule(target).filter((symbol) => symbol.name !== "default");
        sources.push(
          names.map((symbol) => ({
            name: symbol.name,
            anchors: anchorsOfAll(resolveAlias(symbol).target?.declarations ?? []),
          })),
        );
      }
      return sources;
    },
    nodeAt: (file, offset) => nodeAt(sourceFile(file), offset),
    verdict,
    references,
    rename,
    hasUnseenBase,
    update(file, text) {
      put(file, text);
      const fileName = hosted.get(file);
      versions.set(fileName, (versions.get(fileName) ?? 0) + 1);
      program = undefined;
    },
    dispose: () => service.dispose(),
  };
}
