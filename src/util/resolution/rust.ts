import type { Dirent, Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  isRustItemStartBoundary,
  skipRustAttribute,
  skipRustBalancedDelimiters,
  skipRustCommentOrLiteral,
  skipRustCommentsAndWhitespaceBackward,
  skipRustMacroTokenTree,
  skipRustOuterAttribute,
} from "../../languages/import-statement-parsers.js";
import { currentProbeCache, runWithProbeCache } from "../fs-probe-cache.js";
import { XID_IDENTIFIER_SOURCE } from "../identifiers.js";
import { lruMapGet, lruMapSet } from "../lru-map.js";
import {
  directoryListingPath,
  fileIdentityKey,
  isOutsideRelativePath,
  isPhysicalPathWithinRoot,
  readUtf8WithoutBom,
} from "../paths.js";
import { directoryExists, fileExists } from "../workspace.js";
import {
  rustAddedLibraryImportMatcher,
  rustCrateRootFiles,
  rustOwnLibraryTarget,
  rustPathDependencyLibraryRoot,
  type CargoManifestRead,
} from "./cargo-targets.js";

function isWithinOrEqual(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return !relative || !isOutsideRelativePath(relative);
}

function rustPathIdentity(filePath: string): string {
  return fileIdentityKey(path.resolve(filePath));
}

type RustPathRead = (file: string) => void;

type RustPathMemo = <T>(entries: Map<string, Promise<T>>, key: string, compute: () => Promise<T>) => Promise<T>;

async function findNearestCargoRoot(fromFile: string, projectRoot: string): Promise<string | null> {
  const root = path.resolve(projectRoot);
  let dir = path.dirname(path.resolve(fromFile));
  while (isWithinOrEqual(dir, root)) {
    if (await fileExists(path.join(dir, "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function normalizeRustModuleSpecifier(spec: string): string {
  const compact = spec.replace(/\s+/g, "");
  const braceIndex = compact.indexOf("{");
  const withoutGroup = braceIndex >= 0 ? compact.slice(0, braceIndex).replace(/::$/, "") : compact;
  return withoutGroup.endsWith("::*") ? withoutGroup.slice(0, -"::*".length) : withoutGroup;
}

export function isRustRelativeSpecifier(specifier: string): boolean {
  return (
    isRustSuperSpecifier(specifier) ||
    specifier === "crate" ||
    specifier.startsWith("crate::") ||
    specifier === "self" ||
    specifier.startsWith("self::")
  );
}

/** The edge spelling for a named Rust import whose module path omits its member. */
export function rustMemberImportEdgeRaw(from: string, imported: string): string | undefined {
  return isRustRelativeSpecifier(from) ? `${from}::${imported}` : undefined;
}

async function conventionalRustCrateFile(directory: string, read?: RustPathRead): Promise<string | undefined> {
  for (const name of ["lib.rs", "main.rs", "mod.rs"]) {
    const candidate = path.resolve(directory, name);
    read?.(candidate);
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

function rustModuleFileCandidates(moduleDir: string): readonly [string, string] {
  return [`${moduleDir}.rs`, path.join(moduleDir, "mod.rs")];
}

function crateSourceRoot(cargoRoot: string | null, projectRoot: string): string {
  const root = cargoRoot ?? projectRoot;
  return path.join(root, "src");
}

function parentRustModuleDir(fromFile: string): string {
  const currentDir = path.dirname(fromFile);
  if (path.basename(fromFile) === "mod.rs") {
    return path.dirname(currentDir);
  }
  return currentDir;
}

/** Undefined is missing; null means Rust rejects the two coexisting module filenames. */
async function resolveRustModuleFile(
  moduleDir: string,
  signatures?: Map<string, string>,
  read?: RustPathRead,
): Promise<string | null | undefined> {
  const [flat, nested] = rustModuleFileCandidates(moduleDir);
  const parent = path.dirname(moduleDir);
  const probes = currentProbeCache();
  const flatKind = await probes?.listedKind(flat, signatures !== undefined);
  const directoryKind = await probes?.listedKind(moduleDir, signatures !== undefined);
  // A listing proves the absence of all missing conventional paths directly under this parent.
  const listedAbsence =
    directoryKind === null ||
    directoryKind === "file" ||
    directoryKind === "other" ||
    flatKind === null ||
    flatKind === "directory" ||
    flatKind === "other";
  if (listedAbsence) {
    read?.(parent);
    if (signatures && !signatures.has(parent)) await recordPathStat(parent, signatures);
  }
  const exists = async (candidate: string): Promise<boolean> => {
    read?.(candidate);
    return signatures ? !!(await recordPathStat(candidate, signatures))?.isFile() : fileExists(candidate);
  };
  const hasFlat = flatKind === undefined || flatKind === "file" ? await exists(flat) : false;
  // A link or an unlistable directory needs an exact probe. Keep its own signature, since
  // the target of a link can appear without changing the directory containing the link.
  let hasDirectory = directoryKind === "directory";
  if (directoryKind === undefined) {
    read?.(moduleDir);
    hasDirectory = signatures
      ? !!(await recordPathStat(moduleDir, signatures))?.isDirectory()
      : await directoryExists(moduleDir);
  }
  const hasNested = hasDirectory && (await exists(nested));
  if (hasFlat && hasNested) return null;
  if (hasFlat) return flat;
  if (hasNested) return nested;
  return undefined;
}

function resolveRustModuleParts(baseDir: string, parts: readonly string[]): Promise<string | null | undefined> {
  if (!parts.length) return conventionalRustCrateFile(baseDir);
  return resolveRustModuleFile(path.resolve(baseDir, ...parts));
}

type RustSpecifierPathMatcher = (file: string) => ((specifier: string, unresolved: boolean) => boolean) | undefined;

/** Parent imports name no file stem. Recheck any conventional file on the path of the climb. */
export function rustChangedSpecifierMatcher(
  root: string,
  files: readonly string[],
  manifests: readonly CargoManifestRead[],
  editedDeclarations: readonly string[],
): Promise<RustSpecifierPathMatcher> | undefined {
  const libraries = rustAddedLibraryImportMatcher(root, files, manifests);
  let changed: Set<string> | undefined;
  for (const file of files) {
    if (path.extname(file).toLowerCase() === ".rs") (changed ??= new Set()).add(rustPathIdentity(file));
  }
  if (!changed && !editedDeclarations.length) return libraries;
  const changedPaths = changed;
  const rootKey = rustPathIdentity(root);
  const manifestRoots = editedDeclarations.length
    ? new Set(manifests.map(({ path: file }) => rustPathIdentity(path.dirname(path.resolve(root, file)))))
    : undefined;
  const crateOf = (file: string): string => {
    for (let dir = path.dirname(file); isWithinOrEqual(dir, root); dir = path.dirname(dir)) {
      const key = rustPathIdentity(dir);
      if (key === rootKey || manifestRoots?.has(key)) return key;
    }
    return rootKey;
  };
  const editedCrates = manifestRoots ? new Set(editedDeclarations.map(crateOf)) : undefined;
  return Promise.resolve(libraries).then((matchLibrary) => (file) => {
    const library = matchLibrary?.(file);
    const declarationsEdited = editedCrates?.has(crateOf(file));
    return (specifier, unresolved) => {
      if (declarationsEdited && isRustRelativeSpecifier(specifier)) return true;
      const levels = rustSuperDepth(specifier);
      if (!levels || !changedPaths) return !!library?.(specifier, unresolved);
      let directory = parentRustModuleDir(file);
      for (let level = 0; level < levels; level += 1) {
        const [flat, nested] = rustModuleFileCandidates(directory);
        if (
          changedPaths.has(rustPathIdentity(flat)) ||
          changedPaths.has(rustPathIdentity(nested)) ||
          changedPaths.has(rustPathIdentity(path.join(directory, "lib.rs"))) ||
          changedPaths.has(rustPathIdentity(path.join(directory, "main.rs")))
        )
          return true;
        const parent = path.dirname(directory);
        if (parent === directory || rustPathIdentity(directory) === rootKey) break;
        directory = parent;
      }
      return !!library?.(specifier, unresolved);
    };
  });
}

export function isRustSuperSpecifier(specifier: string): boolean {
  return specifier === "super" || specifier.startsWith("super::");
}

/** Count the leading `super` components, not a module name that starts with those letters. */
function rustSuperDepth(specifier: string): number {
  let offset = 0;
  while (specifier.startsWith("super::", offset)) offset += "super::".length;
  return (
    offset / "super::".length + Number(specifier.length === offset + "super".length && specifier.endsWith("super"))
  );
}

const RUST_PATH_ATTRIBUTE_PATTERN = /#\s*\[\s*path\s*=\s*(?:r(#*)"([\s\S]*?)"\1|"([^"]*)")\s*\]/gu;
const RUST_CFG_TEST_ATTRIBUTE_PATTERN = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const RUST_VISIBILITY_PATTERN = /^(?:pub(?:\s*\([^)]*\))?\s+)/;
const RUST_MOD_NAME_PATTERN = new RegExp(String.raw`^mod\s+(?:r#)?(${XID_IDENTIFIER_SOURCE})`, "u");
const MAX_RUST_PATH_ATTRIBUTE_CACHE_ENTRIES = 256;
const MAX_RUST_MODULE_TREE_CACHE_ENTRIES = 256;
const MAX_RUST_MODULE_TREE_FILES = 4096;
const MAX_RUST_MODULE_TREE_DEPTH = 32;
const MISSING_PATH_SIGNATURE = "missing";

type RustDeclaredModule = {
  name: string;
  pathValue: string | undefined;
};

type RustModuleScope = {
  pathAttributes: Map<string, string>;
  inlineModules: Map<string, RustModuleScope>;
  declaredModules: RustDeclaredModule[];
  inlineLocation?: { start: number; end: number; directory: string };
};

type AttributedModuleParent = {
  parentFile: string;
  parentModuleDir: string;
};

type PathAttributeParentResult =
  | { status: "resolved"; parent: AttributedModuleParent }
  | { status: "ambiguous" }
  | { status: "unresolved" };

type RustModuleTree = {
  signatures: Map<string, string>;
  truncated: boolean;
  reachable: Set<string>;
  crateRoots: Map<string, string | null>;
  libraryRoot: string | undefined;
  owners: Map<string, AttributedModuleParent[]>;
  validatedIn: number | undefined;
};

type RustPathAttributeCacheEntry = {
  signature: string;
  attributes: RustModuleScope;
};

const EMPTY_RUST_MODULE_SCOPE: RustModuleScope = {
  pathAttributes: new Map(),
  inlineModules: new Map(),
  declaredModules: [],
};

const rustPathAttributeCache = new Map<string, RustPathAttributeCacheEntry>();
const rustPathAttributeInflight = new Map<string, Promise<RustModuleScope>>();
const rustModuleTreeCache = new Map<string, RustModuleTree>();
const rustModuleTreeInflight = new Map<string, Promise<RustModuleTree>>();

function createRustModuleScope(): RustModuleScope {
  return { pathAttributes: new Map(), inlineModules: new Map(), declaredModules: [] };
}

function pathAttributeFromAttributeBlock(attributes: string): string | undefined {
  let last: string | undefined;
  RUST_PATH_ATTRIBUTE_PATTERN.lastIndex = 0;
  for (const match of attributes.matchAll(RUST_PATH_ATTRIBUTE_PATTERN)) {
    last = match[2] ?? match[3];
  }
  return last;
}

export function takeTrailingRustAttributes(source: string, statementIndex: number): string {
  let index = skipRustCommentsAndWhitespaceBackward(source, statementIndex);
  const chunks: string[] = [];
  while (index > 0) {
    if (source[index - 1] !== "]") break;
    const attrStart = rustOuterAttributeStartEndingAt(source, index);
    if (attrStart === null) break;
    chunks.unshift(source.slice(attrStart, index));
    index = skipRustCommentsAndWhitespaceBackward(source, attrStart);
  }
  return chunks.join("\n");
}

export function rustItemKeywordIndex(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index]!)) {
      index += 1;
      continue;
    }
    const skipped = skipRustCommentOrLiteral(source, index);
    if (skipped) {
      index = skipped.end;
      continue;
    }
    const attrEnd = skipRustOuterAttribute(source, index);
    if (attrEnd !== null) {
      index = attrEnd;
      continue;
    }
    break;
  }
  return index;
}

export function rustLeadingAttributesIncludeCfgTest(source: string, statementIndex: number): boolean {
  const keywordIndex = rustItemKeywordIndex(source, statementIndex);
  return RUST_CFG_TEST_ATTRIBUTE_PATTERN.test(takeTrailingRustAttributes(source, keywordIndex));
}

function enclosingInlineModulePath(scope: RustModuleScope, index: number): string[] {
  for (const [name, child] of scope.inlineModules) {
    const location = child.inlineLocation;
    if (!location || index < location.start || index >= location.end) continue;
    return [name, ...enclosingInlineModulePath(child, index)];
  }
  return [];
}

export function rustEnclosingInlineModulePath(source: string, statementStartIndex: number): string[] {
  return enclosingInlineModulePath(extractRustModPathAttributeScopes(source), statementStartIndex);
}

function findPathAttributedModulePath(
  scope: RustModuleScope,
  moduleName: string,
  prefix: readonly string[],
): string[] | undefined {
  if (scope.pathAttributes.has(moduleName)) return [...prefix, moduleName];
  for (const [childName, child] of scope.inlineModules) {
    const hit = findPathAttributedModulePath(child, moduleName, [...prefix, childName]);
    if (hit) return hit;
  }
  return undefined;
}

export function rustGraphModuleSpecifier(source: string, moduleName: string, statementStartIndex?: number): string {
  if (statementStartIndex !== undefined) {
    const pathAttribute = extractRustModPathAttribute(source, moduleName, statementStartIndex);
    if (!pathAttribute) return moduleName;
    const prefix = rustEnclosingInlineModulePath(source, statementStartIndex);
    return prefix.length ? `${prefix.join("::")}::${moduleName}` : moduleName;
  }
  const found = findPathAttributedModulePath(extractRustModPathAttributeScopes(source), moduleName, []);
  return found?.join("::") ?? moduleName;
}

function rustOuterAttributeStartEndingAt(source: string, end: number): number | null {
  for (let start = end - 2; start >= 0; start -= 1) {
    if (source[start] !== "#") continue;
    if (skipRustOuterAttribute(source, start) === end) return start;
  }
  return null;
}

function collectLeadingRustOuterAttributes(source: string, start: number): string {
  let cursor = start;
  const chunks: string[] = [];
  while (cursor < source.length) {
    if (/\s/.test(source[cursor]!)) {
      cursor += 1;
      continue;
    }
    const skipped = skipRustCommentOrLiteral(source, cursor);
    if (skipped) {
      cursor = skipped.end;
      continue;
    }
    const attrEnd = skipRustOuterAttribute(source, cursor);
    if (attrEnd === null) break;
    chunks.push(source.slice(cursor, attrEnd));
    cursor = attrEnd;
  }
  return chunks.join("\n");
}

function skipRustTrivia(source: string, index: number, end: number): number {
  let cursor = index;
  while (cursor < end) {
    if (/\s/.test(source[cursor]!)) {
      cursor += 1;
      continue;
    }
    const skipped = skipRustCommentOrLiteral(source, cursor);
    if (skipped) {
      cursor = skipped.end < end ? skipped.end : end;
      continue;
    }
    break;
  }
  return cursor;
}

function extractRustModPathAttributeScopes(source: string): RustModuleScope {
  const root = createRustModuleScope();
  scanRustModuleScope(source, 0, source.length, root);
  return root;
}

/** A test module keeps its position, for the `super` paths written in it, but declares no indexed file. */
function scanRustModuleScope(
  source: string,
  start: number,
  end: number,
  scope: RustModuleScope,
  inTests = false,
): void {
  let index = start;
  while (index < end) {
    const skipped = skipRustCommentOrLiteral(source, index) ?? skipRustMacroTokenTree(source, index);
    if (skipped) {
      index = skipped.end < end ? skipped.end : end;
      continue;
    }
    if (/\s/.test(source[index]!)) {
      index += 1;
      continue;
    }
    const attrEnd = skipRustAttribute(source, index);
    if (attrEnd !== null) {
      index = attrEnd < end ? attrEnd : end;
      continue;
    }

    if (!isRustItemStartBoundary(source, index)) {
      index += 1;
      continue;
    }

    const visMatch = source.slice(index, end).match(RUST_VISIBILITY_PATTERN);
    const afterVis = visMatch ? index + visMatch[0].length : index;
    const modMatch = source.slice(afterVis, end).match(RUST_MOD_NAME_PATTERN);
    if (modMatch?.[1]) {
      const moduleName = modMatch[1];
      const headerEnd = afterVis + modMatch[0].length;
      const attrs = takeTrailingRustAttributes(source, index);
      const testOnly = inTests || RUST_CFG_TEST_ATTRIBUTE_PATTERN.test(attrs);
      const pathValue = pathAttributeFromAttributeBlock(attrs);
      const cursor = skipRustTrivia(source, headerEnd, end);
      if (source[cursor] === ";") {
        if (!testOnly && pathValue && !scope.pathAttributes.has(moduleName)) {
          scope.pathAttributes.set(moduleName, pathValue);
        }
        if (!testOnly) {
          scope.declaredModules.push({ name: moduleName, pathValue });
        }
        index = cursor + 1;
        continue;
      }
      if (source[cursor] === "{") {
        const bodyEnd = skipRustBalancedDelimiters(source, cursor + 1, "}");
        const boundedEnd = bodyEnd < end ? bodyEnd : end;
        let child = scope.inlineModules.get(moduleName);
        if (!child) {
          child = createRustModuleScope();
          scope.inlineModules.set(moduleName, child);
        }
        const bodyExclusiveEnd = boundedEnd > cursor + 1 ? boundedEnd - 1 : boundedEnd;
        child.inlineLocation = { start: cursor + 1, end: bodyExclusiveEnd, directory: pathValue ?? moduleName };
        const body = source.slice(cursor + 1, bodyExclusiveEnd);
        if (body.includes("mod")) scanRustModuleScope(source, cursor + 1, bodyExclusiveEnd, child, testOnly);
        index = boundedEnd;
        continue;
      }
      index = headerEnd;
      continue;
    }

    if (source[index] === "{") {
      const skippedBlock = skipRustBalancedDelimiters(source, index + 1, "}");
      index = skippedBlock < end ? skippedBlock : end;
      continue;
    }
    index += 1;
  }
}

export function extractRustModPathAttribute(
  source: string,
  moduleName?: string,
  statementStartIndex?: number,
): string | undefined {
  if (statementStartIndex !== undefined) {
    const leadingWhitespace = source.slice(statementStartIndex).search(/\S/);
    const index = statementStartIndex + Math.max(0, leadingWhitespace);
    if (source[index] === "#") {
      return pathAttributeFromAttributeBlock(collectLeadingRustOuterAttributes(source, index));
    }
    return pathAttributeFromAttributeBlock(takeTrailingRustAttributes(source, index));
  }
  if (!moduleName) return undefined;
  return extractRustModPathAttributeScopes(source).pathAttributes.get(moduleName);
}

async function isExistingAttributedPathInsideProject(
  projectRoot: string,
  attributedPath: string,
  knownStat?: Awaited<ReturnType<typeof fsp.stat>> | null,
): Promise<boolean> {
  if (knownStat !== undefined) {
    if (knownStat === null || !knownStat.isFile()) return false;
  } else {
    try {
      const stat = await fsp.stat(attributedPath);
      if (!stat.isFile()) return false;
    } catch {
      return false;
    }
  }
  return await isPhysicalPathWithinRoot(projectRoot, attributedPath);
}

function rustPathAttributeSignature(stat: { size: number; mtimeMs: number }): string {
  return `${stat.size}:${stat.mtimeMs}`;
}

function rustTreePathSignature(stat: Stats): string {
  const content = rustPathAttributeSignature(stat);
  // Entry changes (including case-only renames) update the directory, not its other children.
  return stat.isDirectory() ? `dir:${content}:${stat.ctimeMs}:${stat.ino}` : content;
}

async function currentPathSignature(target: string): Promise<string> {
  try {
    const stat = await fsp.stat(target);
    return rustTreePathSignature(stat);
  } catch {
    return MISSING_PATH_SIGNATURE;
  }
}

async function recordPathStat(target: string, signatures: Map<string, string>): Promise<Stats | null> {
  const resolved = path.resolve(target);
  try {
    const stat = await fsp.stat(resolved);
    signatures.set(resolved, rustTreePathSignature(stat));
    return stat;
  } catch {
    signatures.set(resolved, MISSING_PATH_SIGNATURE);
    return null;
  }
}

async function loadRustPathAttributeScope(file: string, knownSignature?: string): Promise<RustModuleScope> {
  const resolved = path.resolve(file);
  let signature = knownSignature;
  if (!signature) {
    try {
      const stat = await fsp.stat(resolved);
      if (!stat.isFile()) return EMPTY_RUST_MODULE_SCOPE;
      signature = rustPathAttributeSignature(stat);
    } catch {
      return EMPTY_RUST_MODULE_SCOPE;
    }
  }

  const cached = lruMapGet(rustPathAttributeCache, resolved);
  if (cached && cached.signature === signature) return cached.attributes;

  const inflightKey = `${resolved}::${signature}`;
  const inflight = rustPathAttributeInflight.get(inflightKey);
  if (inflight) return await inflight;

  const pending = (async (): Promise<RustModuleScope> => {
    try {
      const source = await readUtf8WithoutBom(resolved);
      const attributes = extractRustModPathAttributeScopes(source);
      lruMapSet(rustPathAttributeCache, resolved, { signature, attributes }, MAX_RUST_PATH_ATTRIBUTE_CACHE_ENTRIES);
      return attributes;
    } catch {
      return EMPTY_RUST_MODULE_SCOPE;
    } finally {
      rustPathAttributeInflight.delete(inflightKey);
    }
  })();
  rustPathAttributeInflight.set(inflightKey, pending);
  return await pending;
}

function rustChildModuleDir(parentFile: string): string {
  const dir = path.dirname(parentFile);
  const stem = path.basename(parentFile, ".rs");
  if (stem === "mod" || stem === "lib" || stem === "main") return dir;
  return path.join(dir, stem);
}

async function resolveDeclaredConventionalModule(
  projectRoot: string,
  currentModuleDir: string,
  name: string,
  signatures: Map<string, string>,
): Promise<string | null> {
  const target = await resolveRustModuleFile(path.resolve(currentModuleDir, name), signatures);
  return target && (await isPhysicalPathWithinRoot(projectRoot, target)) ? target : null;
}

function addAttributedOwner(
  ownerSets: Map<string, Map<string, AttributedModuleParent>>,
  target: string,
  owner: AttributedModuleParent,
): void {
  const targetKey = rustPathIdentity(target);
  let set = ownerSets.get(targetKey);
  if (!set) {
    set = new Map();
    ownerSets.set(targetKey, set);
  }
  const parentFile = path.resolve(owner.parentFile);
  const parentModuleDir = path.resolve(owner.parentModuleDir);
  set.set(`${rustPathIdentity(parentFile)}\0${rustPathIdentity(parentModuleDir)}`, {
    parentFile,
    parentModuleDir,
  });
}

async function rustModuleTreeSignaturesMatch(tree: RustModuleTree): Promise<boolean> {
  const entries = [...tree.signatures];
  const actual = await Promise.all(entries.map(([filePath]) => currentPathSignature(filePath)));
  for (let i = 0; i < entries.length; i += 1) {
    if (actual[i] !== entries[i]?.[1]) return false;
  }
  return true;
}

async function buildRustModuleTree(cargoRoot: string, projectRoot: string): Promise<RustModuleTree> {
  const signatures = new Map<string, string>();
  const reachable = new Set<string>();
  const owningRoots = new Map<string, string | null>();
  const visitedRootFiles = new Set<string>();
  const ownerSets = new Map<string, Map<string, AttributedModuleParent>>();
  let truncated = false;

  await recordPathStat(path.join(cargoRoot, "Cargo.toml"), signatures);
  const crateRoots = await rustCrateRootFiles(cargoRoot, projectRoot, (file) => recordPathStat(file, signatures));

  const walkFile = async (file: string, depth: number, crateRoot: string): Promise<void> => {
    if (truncated) return;
    if (depth > MAX_RUST_MODULE_TREE_DEPTH) {
      truncated = true;
      return;
    }
    const resolved = path.resolve(file);
    const identity = rustPathIdentity(resolved);
    const rootIdentity = rustPathIdentity(crateRoot);
    const visitKey = `${identity}\0${rootIdentity}`;
    if (visitedRootFiles.has(visitKey)) return;
    if (visitedRootFiles.size >= MAX_RUST_MODULE_TREE_FILES) {
      truncated = true;
      return;
    }
    visitedRootFiles.add(visitKey);
    reachable.add(identity);
    if (owningRoots.has(identity) && owningRoots.get(identity) !== crateRoot) {
      owningRoots.set(identity, null);
    } else {
      owningRoots.set(identity, crateRoot);
    }
    const scope = await loadRustPathAttributeScope(resolved, signatures.get(resolved));
    const moduleDir = identity === rootIdentity ? path.dirname(resolved) : rustChildModuleDir(resolved);
    await walkScope(scope, resolved, moduleDir, path.dirname(resolved), depth, crateRoot);
  };

  const walkScope = async (
    scope: RustModuleScope,
    currentFile: string,
    currentModuleDir: string,
    attributeDirectory: string,
    depth: number,
    crateRoot: string,
  ): Promise<void> => {
    if (truncated) return;
    if (depth > MAX_RUST_MODULE_TREE_DEPTH) {
      truncated = true;
      return;
    }
    for (const { name, pathValue } of scope.declaredModules) {
      if (truncated) return;
      if (pathValue !== undefined) {
        const target = path.resolve(attributeDirectory, pathValue);
        const stat = await recordPathStat(target, signatures);
        if (await isExistingAttributedPathInsideProject(projectRoot, target, stat)) {
          addAttributedOwner(ownerSets, target, { parentFile: currentFile, parentModuleDir: currentModuleDir });
          await walkFile(target, depth + 1, crateRoot);
        }
        continue;
      }
      const target = await resolveDeclaredConventionalModule(projectRoot, currentModuleDir, name, signatures);
      if (target) await walkFile(target, depth + 1, crateRoot);
    }
    for (const [name, child] of scope.inlineModules) {
      if (truncated) return;
      const nextDir = path.resolve(currentModuleDir, child.inlineLocation?.directory ?? name);
      await walkScope(child, currentFile, nextDir, nextDir, depth + 1, crateRoot);
    }
  };

  for (const crateRoot of crateRoots.roots) await walkFile(crateRoot, 0, crateRoot);

  const owners = new Map<string, AttributedModuleParent[]>();
  for (const [target, set] of ownerSets) {
    owners.set(target, [...set.values()]);
  }
  return {
    signatures,
    truncated,
    reachable,
    crateRoots: owningRoots,
    libraryRoot: crateRoots.libraryRoot,
    owners,
    validatedIn: undefined,
  };
}

async function getRustModuleTree(cargoRoot: string, projectRoot: string): Promise<RustModuleTree> {
  const resolvedCargoRoot = path.resolve(cargoRoot);
  const resolvedProjectRoot = path.resolve(projectRoot);
  const key = `${rustPathIdentity(resolvedCargoRoot)}\0${rustPathIdentity(resolvedProjectRoot)}`;
  const cached = lruMapGet(rustModuleTreeCache, key);
  // An operation shares a probe snapshot, but a subsequent build must observe edits immediately.
  const generation = currentProbeCache()?.id;
  if (cached && generation !== undefined && cached.validatedIn === generation) return cached;
  const pendingKey = `${key}\0${generation ?? ""}`;
  const inflight = rustModuleTreeInflight.get(pendingKey);
  if (inflight) return await inflight;

  const pending = (async (): Promise<RustModuleTree> => {
    try {
      if (cached && (await rustModuleTreeSignaturesMatch(cached))) {
        cached.validatedIn = generation;
        return cached;
      }
      const tree = await runWithProbeCache(() => buildRustModuleTree(resolvedCargoRoot, resolvedProjectRoot));
      tree.validatedIn = generation;
      lruMapSet(rustModuleTreeCache, key, tree, MAX_RUST_MODULE_TREE_CACHE_ENTRIES);
      return tree;
    } finally {
      rustModuleTreeInflight.delete(pendingKey);
    }
  })();
  rustModuleTreeInflight.set(pendingKey, pending);
  return await pending;
}

async function rustSourceFilesIn(dir: string, read?: RustPathRead): Promise<string[]> {
  read?.(dir);
  let entries: Dirent[] = [];
  try {
    entries = await fsp.readdir(directoryListingPath(dir), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".rs")) continue;
    if (entry.isDirectory()) continue;
    const abs = path.resolve(dir, entry.name);
    if (entry.isFile()) {
      files.push(abs);
      continue;
    }
    read?.(abs);
    try {
      const st = await fsp.stat(abs);
      if (st.isFile()) files.push(abs);
    } catch {
      // Dangling or unreadable symlink: not a source file.
    }
  }
  // `readdir` order is filesystem-dependent; sort by file name so the declaring-file
  // candidate order is identical on every platform.
  return files.sort((a, b) => {
    const aName = path.basename(a);
    const bName = path.basename(b);
    if (aName < bName) return -1;
    if (aName > bName) return 1;
    return 0;
  });
}

async function rustDeclaringFileCandidates(
  fromFile: string,
  sourceRoot: string,
  list: (dir: string) => Promise<string[]> = rustSourceFilesIn,
): Promise<string[]> {
  const files: string[] = [];
  const seen = new Set<string>();
  const root = path.resolve(sourceRoot);
  const resolvedFrom = path.resolve(fromFile);
  let dir = path.dirname(resolvedFrom);
  for (let depth = 0; depth < 16; depth += 1) {
    for (const abs of await list(dir)) {
      if (abs === resolvedFrom || seen.has(abs)) continue;
      seen.add(abs);
      files.push(abs);
    }
    if (path.resolve(dir) === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (!isWithinOrEqual(parent, root) && path.resolve(dir) !== root) {
      if (!seen.has(root)) {
        for (const abs of await list(root)) {
          if (abs === resolvedFrom || seen.has(abs)) continue;
          seen.add(abs);
          files.push(abs);
        }
      }
      break;
    }
    dir = parent;
  }
  return files;
}

async function findAttributedDeclarationParent(
  projectRoot: string,
  declaringFile: string,
  targetFile: string,
  read?: RustPathRead,
): Promise<AttributedModuleParent | null> {
  const resolvedTarget = path.resolve(targetFile);
  const walk = async (
    scope: RustModuleScope,
    currentFile: string,
    currentModuleDir: string,
    attributeDirectory: string,
  ): Promise<AttributedModuleParent | null> => {
    for (const pathValue of scope.pathAttributes.values()) {
      const attributedPath = path.resolve(attributeDirectory, pathValue);
      if (path.resolve(attributedPath) !== resolvedTarget) continue;
      read?.(attributedPath);
      if (!(await isExistingAttributedPathInsideProject(projectRoot, attributedPath))) continue;
      return { parentFile: currentFile, parentModuleDir: currentModuleDir };
    }
    for (const [name, child] of scope.inlineModules) {
      const nextDir = path.resolve(currentModuleDir, child.inlineLocation?.directory ?? name);
      const hit = await walk(child, currentFile, nextDir, nextDir);
      if (hit) return hit;
    }
    return null;
  };
  read?.(declaringFile);
  const scope = await loadRustPathAttributeScope(declaringFile);
  return walk(scope, path.resolve(declaringFile), rustChildModuleDir(declaringFile), path.dirname(declaringFile));
}

async function findPathAttributeParent(
  projectRoot: string,
  fromFile: string,
  sourceRoot: string,
  tree: RustModuleTree | undefined,
  list?: (dir: string) => Promise<string[]>,
  read?: RustPathRead,
): Promise<PathAttributeParentResult> {
  if (tree && !tree.truncated) {
    const fromKey = rustPathIdentity(fromFile);
    const owners = tree.owners.get(fromKey);
    if (owners?.length === 1) return { status: "resolved", parent: owners[0]! };
    if (owners && owners.length > 1) return { status: "ambiguous" };
    if (tree.reachable.has(fromKey)) return { status: "unresolved" };
  }
  const candidates = await rustDeclaringFileCandidates(fromFile, sourceRoot, list);
  for (const candidate of candidates) {
    const found = await findAttributedDeclarationParent(projectRoot, candidate, fromFile, read);
    if (found) return { status: "resolved", parent: found };
  }
  return { status: "unresolved" };
}

async function rustFileParent(
  projectRoot: string,
  fromFile: string,
  sourceRoot: string,
  tree: RustModuleTree | undefined,
  list?: (dir: string) => Promise<string[]>,
  read?: RustPathRead,
): Promise<AttributedModuleParent | null> {
  const attributed = await findPathAttributeParent(projectRoot, fromFile, sourceRoot, tree, list, read);
  if (attributed.status === "ambiguous") return null;
  if (attributed.status === "resolved") {
    return attributed.parent;
  }
  const parentModuleDir = parentRustModuleDir(fromFile);
  if (tree) {
    if (tree.truncated) return null;
    const owningRoot = tree.crateRoots.get(rustPathIdentity(fromFile));
    if (owningRoot === null) return null;
    if (owningRoot && rustPathIdentity(owningRoot) === rustPathIdentity(fromFile)) return null;
    if (owningRoot && rustPathIdentity(path.dirname(owningRoot)) === rustPathIdentity(parentModuleDir)) {
      return { parentFile: owningRoot, parentModuleDir };
    }
  }
  if (!isWithinOrEqual(parentModuleDir, projectRoot)) return null;
  const parentKey = rustPathIdentity(parentModuleDir);
  const atRoot = parentKey === rustPathIdentity(sourceRoot) || parentKey === rustPathIdentity(projectRoot);
  const filename = path.basename(fromFile);
  if (atRoot && (filename === "lib.rs" || filename === "main.rs")) return null;
  const parentFile = atRoot
    ? await conventionalRustCrateFile(parentModuleDir, read)
    : await resolveRustModuleFile(parentModuleDir, undefined, read);
  return parentFile && rustPathIdentity(parentFile) !== rustPathIdentity(fromFile)
    ? { parentFile, parentModuleDir }
    : null;
}

async function rustCrateModuleBase(
  file: string,
  tree: RustModuleTree | undefined,
  fallback: () => Promise<string | undefined>,
): Promise<string | null | undefined> {
  if (tree?.truncated) return null;
  const owner = tree?.crateRoots.get(rustPathIdentity(file));
  if (owner !== undefined) return owner;
  return tree?.libraryRoot ?? fallback();
}

async function rustSuperModuleContext(
  projectRoot: string,
  fromFile: string,
  sourceRoot: string,
  tree: RustModuleTree | undefined,
  levels: number,
  list?: (dir: string) => Promise<string[]>,
  read?: RustPathRead,
): Promise<AttributedModuleParent | null> {
  let parent: AttributedModuleParent | null = null;
  for (let level = 0; level < levels; level += 1) {
    parent = await rustFileParent(projectRoot, fromFile, sourceRoot, tree, list, read);
    if (!parent) return null;
    if (
      level + 1 < levels &&
      rustPathIdentity(parent.parentModuleDir) !== rustPathIdentity(rustChildModuleDir(parent.parentFile))
    ) {
      return null;
    }
    fromFile = parent.parentFile;
  }
  return parent;
}

function rustScopeAtDirectory(scope: RustModuleScope, fromDir: string, toDir: string): RustModuleScope {
  const relative = path.relative(fromDir, toDir);
  if (!relative || isOutsideRelativePath(relative)) return scope;
  let current = scope;
  for (const part of relative.split(/[\\/]/).filter(Boolean)) {
    const child = current.inlineModules.get(part);
    if (!child) return current;
    current = child;
  }
  return current;
}

async function resolveAttributedRustModulePath(
  projectRoot: string,
  fromFile: string,
  parts: readonly string[],
  sourceRoot: string,
  cargoRoot: string | null,
  libraryRootFile?: string,
  crateRootFile?: string,
  statementStartIndex?: number,
): Promise<string | null | undefined> {
  const head = parts[0];
  if (!head) return undefined;

  // `crate`/`self`/`super` and a verified library root start from a proven file; any file
  // reached from one of them is a real answer even without a `#[path]` attribute. Other
  // heads start from an unproven guess, so only an attribute earns a defined result there;
  // otherwise conventional import resolution decides.
  const provenStart = head === "crate" || head === "self" || head === "super" || !!libraryRootFile;

  let startFile: string | null;
  let startModuleDir: string | undefined;
  let leadingParts = 1;
  if (libraryRootFile) {
    startFile = libraryRootFile;
  } else if (head === "super") {
    while (parts[leadingParts] === "super") leadingParts += 1;
    let levels = leadingParts;
    if (statementStartIndex !== undefined) {
      const scope = await loadRustPathAttributeScope(fromFile);
      levels -= enclosingInlineModulePath(scope, statementStartIndex).length;
    }
    // The file-level export table cannot distinguish names in an inline parent.
    if (levels < 0) return null;
    const tree = levels && cargoRoot ? await getRustModuleTree(cargoRoot, projectRoot) : undefined;
    const context = levels
      ? await rustSuperModuleContext(projectRoot, fromFile, sourceRoot, tree, levels)
      : { parentFile: path.resolve(fromFile), parentModuleDir: rustChildModuleDir(fromFile) };
    if (!context) return null;
    if (!parts[leadingParts]) return context.parentFile;
    startFile = context.parentFile;
    startModuleDir = context.parentModuleDir;
  } else if (head === "crate") {
    startFile = crateRootFile ?? null;
  } else {
    startFile = head === "*" ? null : path.resolve(fromFile);
  }
  if (!startFile) return head === "super" ? null : undefined;

  let childParts: readonly string[] = parts;
  if (libraryRootFile || head === "crate" || head === "self" || head === "super") {
    childParts = parts.slice(leadingParts);
  }
  let currentFile = startFile;
  let currentScope = await loadRustPathAttributeScope(currentFile);
  const rootFile = libraryRootFile ?? (head === "crate" ? crateRootFile : null);
  const rootModuleDir = rootFile ? path.dirname(rootFile) : undefined;
  let currentModuleDir = rootModuleDir ?? startModuleDir ?? rustChildModuleDir(currentFile);
  if (startModuleDir) {
    currentScope = rustScopeAtDirectory(currentScope, rustChildModuleDir(currentFile), startModuleDir);
  }
  let attributeDirectory = path.dirname(currentFile);
  if (startModuleDir) attributeDirectory = startModuleDir;
  let usedAttribute = false;

  for (let i = 0; i < childParts.length; i += 1) {
    const child = childParts[i];
    if (!child || child === "*") {
      if (provenStart || usedAttribute) return currentFile;
      return undefined;
    }
    const pathValue = currentScope.pathAttributes.get(child);
    if (pathValue) {
      const attributedPath = path.resolve(attributeDirectory, pathValue);
      if (!(await isExistingAttributedPathInsideProject(projectRoot, attributedPath))) {
        return null;
      }
      currentFile = path.resolve(attributedPath);
      currentScope = await loadRustPathAttributeScope(currentFile);
      currentModuleDir = rustChildModuleDir(currentFile);
      attributeDirectory = path.dirname(currentFile);
      usedAttribute = true;
      continue;
    }
    const inline = currentScope.inlineModules.get(child);
    if (inline) {
      currentScope = inline;
      currentModuleDir = path.resolve(currentModuleDir, inline.inlineLocation?.directory ?? child);
      attributeDirectory = currentModuleDir;
      continue;
    }
    if (libraryRootFile && !currentScope.declaredModules.some((mod) => mod.name === child)) {
      return i === childParts.length - 1 ? currentFile : null;
    }
    const conventional = await resolveRustModuleParts(currentModuleDir, [child]);
    if (conventional === null) return null;
    if (!conventional) {
      if (usedAttribute) return null;
      return head === "super" ? null : undefined;
    }
    currentFile = conventional;
    currentScope = await loadRustPathAttributeScope(currentFile);
    currentModuleDir = rustChildModuleDir(currentFile);
    attributeDirectory = path.dirname(currentFile);
  }

  if (provenStart || usedAttribute) return currentFile;
  return undefined;
}

function inlineAttributeDirectory(scope: RustModuleScope, index: number, moduleDir: string): string | undefined {
  for (const child of scope.inlineModules.values()) {
    const location = child.inlineLocation;
    if (!location || index < location.start || index >= location.end) continue;
    const directory = path.resolve(moduleDir, location.directory);
    return inlineAttributeDirectory(child, index, directory) ?? directory;
  }
  return undefined;
}

export type RustModuleBaseResolver = (file: string, head: "crate" | "super", levels?: number) => Promise<string | null>;

/** Resolve the file that a crate path or a climb out of an external module starts from. */
export function createRustModuleBaseResolver(
  projectRoot: string,
  memo: RustPathMemo,
  read: RustPathRead,
): RustModuleBaseResolver {
  const root = path.resolve(projectRoot);
  const rootKey = fileIdentityKey(root);
  const cargoRoots = new Map<string, Promise<string | null>>();
  const trees = new Map<string, Promise<RustModuleTree>>();
  const sourceFiles = new Map<string, Promise<string[]>>();
  const crateBases = new Map<string, Promise<string | undefined>>();

  function nearestCargoRoot(dir: string): Promise<string | null> {
    return memo(cargoRoots, fileIdentityKey(dir), async () => {
      const manifest = path.join(dir, "Cargo.toml");
      read(manifest);
      if (await fileExists(manifest)) return dir;
      if (fileIdentityKey(dir) === rootKey) return null;
      return nearestCargoRoot(path.dirname(dir));
    });
  }

  const list = (dir: string) => memo(sourceFiles, fileIdentityKey(dir), () => rustSourceFilesIn(dir, read));
  return async (file, head, levels = 1) => {
    const dir = path.dirname(path.resolve(file));
    const cargoRoot = isWithinOrEqual(dir, root) ? await nearestCargoRoot(dir) : null;
    const sourceRoot = crateSourceRoot(cargoRoot, root);
    const tree = cargoRoot
      ? await memo(trees, fileIdentityKey(cargoRoot), async () => {
          const tree = await runWithProbeCache(() => getRustModuleTree(cargoRoot, root));
          for (const file of tree.signatures.keys()) read(file);
          return tree;
        })
      : undefined;
    if (head === "super") {
      return (await rustSuperModuleContext(root, file, sourceRoot, tree, levels, list, read))?.parentFile ?? null;
    }
    const base = await rustCrateModuleBase(file, tree, () =>
      memo(crateBases, fileIdentityKey(sourceRoot), () => conventionalRustCrateFile(sourceRoot, read)),
    );
    return base ?? null;
  };
}

export async function resolveRustImportPath(
  projectRoot: string,
  fromFile: string,
  spec: string,
  pathAttribute?: string,
  statementStartIndex?: number,
): Promise<string | null> {
  const normalized = normalizeRustModuleSpecifier(spec);
  if (!normalized) return null;

  const parts = normalized.split("::").filter(Boolean);
  if (!parts.length) return null;

  if (pathAttribute) {
    let attributeDirectory = path.dirname(fromFile);
    if (statementStartIndex !== undefined) {
      const scope = await loadRustPathAttributeScope(fromFile);
      attributeDirectory =
        inlineAttributeDirectory(scope, statementStartIndex, rustChildModuleDir(fromFile)) ?? attributeDirectory;
    }
    const attributedPath = path.resolve(attributeDirectory, pathAttribute);
    if (await isExistingAttributedPathInsideProject(projectRoot, attributedPath)) {
      return path.resolve(attributedPath);
    }
    return null;
  }

  const cargoRoot = await findNearestCargoRoot(fromFile, projectRoot);
  const sourceRoot = crateSourceRoot(cargoRoot, projectRoot);
  const head = parts[0];
  const tail = parts.slice(1);
  const tree = cargoRoot && head === "crate" ? await getRustModuleTree(cargoRoot, projectRoot) : undefined;
  const crateRootFile =
    head === "crate"
      ? await rustCrateModuleBase(fromFile, tree, () => conventionalRustCrateFile(sourceRoot))
      : undefined;
  if (crateRootFile === null) return null;
  const walked = await resolveAttributedRustModulePath(
    projectRoot,
    fromFile,
    parts,
    sourceRoot,
    cargoRoot,
    undefined,
    crateRootFile,
    statementStartIndex,
  );
  if (walked !== undefined) return walked;

  const currentDir = path.dirname(fromFile);

  if (head === "crate") {
    if (crateRootFile) return null;
    return (await resolveRustModuleParts(sourceRoot, tail)) ?? null;
  }
  if (head === "self") {
    if (!tail.length) return path.resolve(fromFile);
    return (await resolveRustModuleParts(currentDir, tail)) ?? null;
  }

  const siblingModule = await resolveRustModuleParts(currentDir, parts);
  if (siblingModule !== undefined) {
    return siblingModule;
  }
  const sourceRootModule = await resolveRustModuleParts(sourceRoot, parts);
  if (sourceRootModule !== undefined) {
    return sourceRootModule;
  }

  if (cargoRoot && head) {
    // Only a binary target can name this package's existing library as an external crate.
    const libraryRoot = await rustOwnLibraryTarget(cargoRoot, projectRoot, fromFile, head);
    if (libraryRoot) {
      const resolved = await resolveAttributedRustModulePath(
        projectRoot,
        fromFile,
        parts,
        sourceRoot,
        cargoRoot,
        libraryRoot,
      );
      return resolved ?? null;
    }
    // A workspace path dependency (`[dependencies] head = { path = "../head" }`) names its
    // own crate root, not a submodule of the current crate.
    const dependencyLibraryRoot = await rustPathDependencyLibraryRoot(cargoRoot, projectRoot, head);
    if (dependencyLibraryRoot) {
      const resolved = await resolveAttributedRustModulePath(
        projectRoot,
        fromFile,
        parts,
        sourceRoot,
        cargoRoot,
        dependencyLibraryRoot,
      );
      return resolved ?? null;
    }
  }
  return null;
}
