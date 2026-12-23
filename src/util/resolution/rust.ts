import type { Dirent } from "node:fs";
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
import { runWithProbeCache } from "../fs-probe-cache.js";
import { XID_IDENTIFIER_SOURCE } from "../identifiers.js";
import { lruMapGet, lruMapSet } from "../lru-map.js";
import {
  directoryListingPath,
  fileIdentityKey,
  isOutsideRelativePath,
  isPhysicalPathWithinRoot,
  readUtf8WithoutBom,
} from "../paths.js";
import { fileExists } from "../workspace.js";
import {
  rustCrateRootFiles,
  rustLibraryRootFile,
  rustOwnLibraryTarget,
  rustPathDependencyLibraryRoot,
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

/** The edge spelling for a named Rust import whose module path omits its member. */
export function rustMemberImportEdgeRaw(from: string, imported: string): string | undefined {
  const separator = from.indexOf("::");
  const root = separator < 0 ? from : from.slice(0, separator);
  if (root === "crate" || root === "self" || root === "super") return `${from}::${imported}`;
  return undefined;
}

async function firstExistingFile(candidates: string[], read?: RustPathRead): Promise<string | null> {
  for (const candidate of candidates) {
    read?.(candidate);
    if (await fileExists(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function rustModuleCandidates(baseDir: string, parts: readonly string[]): string[] {
  if (!parts.length) {
    return [path.join(baseDir, "lib.rs"), path.join(baseDir, "main.rs"), path.join(baseDir, "mod.rs")];
  }
  const modulePath = path.join(baseDir, ...parts);
  return [`${modulePath}.rs`, path.join(modulePath, "mod.rs")];
}

function crateSourceRoot(cargoRoot: string | null, projectRoot: string): string {
  const root = cargoRoot ?? projectRoot;
  return path.join(root, "src");
}

function parentRustModuleDir(fromFile: string, currentDir: string): string {
  if (path.basename(fromFile) === "mod.rs") {
    return path.dirname(currentDir);
  }
  return currentDir;
}

async function resolveRustModuleParts(
  baseDir: string,
  parts: readonly string[],
  read?: RustPathRead,
): Promise<string | null> {
  return firstExistingFile(rustModuleCandidates(baseDir, parts), read);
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
/**
 * A cached module tree is re-checked against its recorded stat signatures at most once per
 * interval. Every reachable file and every probed path contributes a signature, so validating on
 * each lookup would cost one stat per crate file per resolved `super` specifier. The window bounds
 * that to one sweep per interval; a source edit is therefore observed within the interval rather
 * than on the next lookup.
 */
const RUST_MODULE_TREE_REVALIDATE_INTERVAL_MS = 100;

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

type RustSuperModuleContext =
  | { status: "resolved"; parentFile: string | null; parentModuleDir: string }
  | { status: "ambiguous" };

type DeclaringFileForHead = { status: "resolved"; file: string | null } | { status: "ambiguous" };

type RustModuleTree = {
  signatures: Map<string, string>;
  truncated: boolean;
  reachable: Set<string>;
  crateRoots: Map<string, string | null>;
  libraryRoot: string | undefined;
  owners: Map<string, AttributedModuleParent[]>;
  validatedAt: number;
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

function scanRustModuleScope(source: string, start: number, end: number, scope: RustModuleScope): void {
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
      const testOnly = RUST_CFG_TEST_ATTRIBUTE_PATTERN.test(attrs);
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
        if (!testOnly) {
          let child = scope.inlineModules.get(moduleName);
          if (!child) {
            child = createRustModuleScope();
            scope.inlineModules.set(moduleName, child);
          }
          const bodyExclusiveEnd = boundedEnd > cursor + 1 ? boundedEnd - 1 : boundedEnd;
          child.inlineLocation = { start: cursor + 1, end: bodyExclusiveEnd, directory: pathValue ?? moduleName };
          scanRustModuleScope(source, cursor + 1, bodyExclusiveEnd, child);
        }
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

async function currentPathSignature(target: string): Promise<string> {
  try {
    const stat = await fsp.stat(target);
    return rustPathAttributeSignature(stat);
  } catch {
    return MISSING_PATH_SIGNATURE;
  }
}

async function recordPathStat(
  target: string,
  signatures: Map<string, string>,
): Promise<Awaited<ReturnType<typeof fsp.stat>> | null> {
  const resolved = path.resolve(target);
  try {
    const stat = await fsp.stat(resolved);
    signatures.set(resolved, rustPathAttributeSignature(stat));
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
  for (const relative of ["src", path.join("src", "bin"), "tests", "examples", "benches"]) {
    await recordPathStat(path.join(cargoRoot, relative), signatures);
  }

  const crateRoots = await rustCrateRootFiles(cargoRoot, projectRoot);
  for (const candidate of crateRoots.probed) {
    await recordPathStat(candidate, signatures);
  }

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
      for (const target of rustModuleCandidates(currentModuleDir, [name])) {
        const stat = await recordPathStat(target, signatures);
        if (!stat?.isFile()) continue;
        if (await isPhysicalPathWithinRoot(projectRoot, target)) await walkFile(target, depth + 1, crateRoot);
        break;
      }
    }
    for (const [name, child] of scope.inlineModules) {
      if (truncated) return;
      const nextDir = path.resolve(currentModuleDir, child.inlineLocation?.directory ?? name);
      await walkScope(child, currentFile, nextDir, nextDir, depth + 1, crateRoot);
    }
  };

  for (const crateRoot of crateRoots.roots) {
    if (await isExistingAttributedPathInsideProject(projectRoot, crateRoot)) await walkFile(crateRoot, 0, crateRoot);
  }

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
    validatedAt: Date.now(),
  };
}

async function getRustModuleTree(cargoRoot: string, projectRoot: string, revalidate = false): Promise<RustModuleTree> {
  const resolvedCargoRoot = path.resolve(cargoRoot);
  const resolvedProjectRoot = path.resolve(projectRoot);
  const key = `${rustPathIdentity(resolvedCargoRoot)}\0${rustPathIdentity(resolvedProjectRoot)}`;
  const cached = lruMapGet(rustModuleTreeCache, key);
  if (!revalidate && cached && Date.now() - cached.validatedAt < RUST_MODULE_TREE_REVALIDATE_INTERVAL_MS) {
    return cached;
  }
  const inflight = rustModuleTreeInflight.get(key);
  if (inflight) return await inflight;

  const pending = (async (): Promise<RustModuleTree> => {
    try {
      const existing = lruMapGet(rustModuleTreeCache, key);
      if (existing) {
        if (!revalidate && Date.now() - existing.validatedAt < RUST_MODULE_TREE_REVALIDATE_INTERVAL_MS) {
          return existing;
        }
        if (await rustModuleTreeSignaturesMatch(existing)) {
          existing.validatedAt = Date.now();
          return existing;
        }
      }
      const tree = await buildRustModuleTree(resolvedCargoRoot, resolvedProjectRoot);
      lruMapSet(rustModuleTreeCache, key, tree, MAX_RUST_MODULE_TREE_CACHE_ENTRIES);
      return tree;
    } finally {
      rustModuleTreeInflight.delete(key);
    }
  })();
  rustModuleTreeInflight.set(key, pending);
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
  cargoRoot: string | null,
  moduleTree?: RustModuleTree,
  list?: (dir: string) => Promise<string[]>,
  read?: RustPathRead,
): Promise<PathAttributeParentResult> {
  if (cargoRoot) {
    const tree = moduleTree ?? (await getRustModuleTree(cargoRoot, projectRoot));
    if (!tree.truncated) {
      const fromKey = rustPathIdentity(fromFile);
      const owners = tree.owners.get(fromKey) ?? [];
      if (owners.length === 1) {
        const owner = owners[0];
        if (owner) return { status: "resolved", parent: owner };
      }
      if (owners.length > 1) return { status: "ambiguous" };
      if (tree.reachable.has(fromKey)) return { status: "unresolved" };
    }
  }
  const candidates = await rustDeclaringFileCandidates(fromFile, sourceRoot, list);
  for (const candidate of candidates) {
    const found = await findAttributedDeclarationParent(projectRoot, candidate, fromFile, read);
    if (found) return { status: "resolved", parent: found };
  }
  return { status: "unresolved" };
}

async function rustSuperModuleContext(
  projectRoot: string,
  fromFile: string,
  sourceRoot: string,
  cargoRoot: string | null,
  moduleTree?: RustModuleTree,
  list?: (dir: string) => Promise<string[]>,
  read?: RustPathRead,
): Promise<RustSuperModuleContext> {
  const attributed = await findPathAttributeParent(
    projectRoot,
    fromFile,
    sourceRoot,
    cargoRoot,
    moduleTree,
    list,
    read,
  );
  if (attributed.status === "ambiguous") return { status: "ambiguous" };
  if (attributed.status === "resolved") {
    return {
      status: "resolved",
      parentFile: attributed.parent.parentFile,
      parentModuleDir: attributed.parent.parentModuleDir,
    };
  }
  const currentDir = path.dirname(fromFile);
  const parentModuleDir = parentRustModuleDir(fromFile, currentDir);
  if (cargoRoot) {
    const tree = moduleTree ?? (await getRustModuleTree(cargoRoot, projectRoot));
    if (tree.truncated) return { status: "ambiguous" };
    const owningRoot = tree.crateRoots.get(rustPathIdentity(fromFile));
    if (owningRoot === null) return { status: "ambiguous" };
    if (owningRoot && rustPathIdentity(owningRoot) === rustPathIdentity(fromFile)) {
      return { status: "ambiguous" };
    }
    if (owningRoot && rustPathIdentity(path.dirname(owningRoot)) === rustPathIdentity(parentModuleDir)) {
      return { status: "resolved", parentFile: owningRoot, parentModuleDir };
    }
  }
  return {
    status: "resolved",
    parentFile: await resolveRustModuleParts(parentModuleDir, [], read),
    parentModuleDir,
  };
}

async function declaringFileForSpecifierHead(
  projectRoot: string,
  fromFile: string,
  sourceRoot: string,
  cargoRoot: string | null,
  head: string,
  crateRootFile?: string | null,
): Promise<DeclaringFileForHead> {
  if (head === "*") return { status: "resolved", file: null };
  if (head === "crate") {
    return { status: "resolved", file: crateRootFile ?? (await resolveRustModuleParts(sourceRoot, [])) };
  }
  if (head === "self") {
    return { status: "resolved", file: path.resolve(fromFile) };
  }
  if (head === "super") {
    const context = await rustSuperModuleContext(projectRoot, fromFile, sourceRoot, cargoRoot);
    if (context.status === "ambiguous") return { status: "ambiguous" };
    return { status: "resolved", file: context.parentFile };
  }
  return { status: "resolved", file: path.resolve(fromFile) };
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
  crateRootFile?: string | null,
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
  if (libraryRootFile) {
    startFile = libraryRootFile;
  } else if (head === "super") {
    const context = await rustSuperModuleContext(projectRoot, fromFile, sourceRoot, cargoRoot);
    if (context.status === "ambiguous") return null;
    startFile = context.parentFile;
    startModuleDir = context.parentModuleDir;
  } else {
    const declaring = await declaringFileForSpecifierHead(
      projectRoot,
      fromFile,
      sourceRoot,
      cargoRoot,
      head,
      crateRootFile,
    );
    if (declaring.status === "ambiguous") return null;
    startFile = declaring.file;
  }
  if (!startFile) return undefined;

  let childParts: readonly string[] = parts;
  if (libraryRootFile || head === "crate" || head === "self" || head === "super") {
    childParts = parts.slice(1);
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
    if (!conventional) {
      if (usedAttribute) return null;
      return undefined;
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

export type RustModuleBaseResolver = (file: string, head: "crate" | "super") => Promise<string | null>;

/** Resolve a bare `crate` or external `super`, without reading the starting module's own scope. */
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
  const crateBases = new Map<string, Promise<string | null>>();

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
  return async (file, head) => {
    const dir = path.dirname(path.resolve(file));
    const cargoRoot = isWithinOrEqual(dir, root) ? await nearestCargoRoot(dir) : null;
    const sourceRoot = crateSourceRoot(cargoRoot, root);
    const tree = cargoRoot
      ? await memo(trees, fileIdentityKey(cargoRoot), async () => {
          const tree = await runWithProbeCache(() => getRustModuleTree(cargoRoot, root, true));
          for (const file of tree.signatures.keys()) read(file);
          return tree;
        })
      : undefined;
    if (head === "super") {
      const context = await rustSuperModuleContext(root, file, sourceRoot, cargoRoot, tree, list, read);
      return context.status === "resolved" ? context.parentFile : null;
    }
    if (tree?.truncated) return null;
    const own = tree?.crateRoots.get(rustPathIdentity(file));
    if (own !== undefined) return own;
    return (
      tree?.libraryRoot ??
      memo(crateBases, fileIdentityKey(sourceRoot), () => resolveRustModuleParts(sourceRoot, [], read))
    );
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
  let crateRootFile: string | null = null;
  if (cargoRoot && head === "crate") {
    const tree = await getRustModuleTree(cargoRoot, projectRoot);
    if (tree.truncated) return null;
    const owningRoot = tree.crateRoots.get(rustPathIdentity(fromFile));
    if (owningRoot === null) return null;
    crateRootFile = owningRoot ?? (await rustLibraryRootFile(cargoRoot, projectRoot)) ?? null;
  }
  const walked = await resolveAttributedRustModulePath(
    projectRoot,
    fromFile,
    parts,
    sourceRoot,
    cargoRoot,
    undefined,
    crateRootFile,
  );
  if (walked !== undefined) return walked;

  const currentDir = path.dirname(fromFile);

  if (head === "crate") {
    if (crateRootFile) return null;
    return resolveRustModuleParts(sourceRoot, tail);
  }
  if (head === "self") {
    if (!tail.length) return path.resolve(fromFile);
    return resolveRustModuleParts(currentDir, tail);
  }
  if (head === "super") {
    const context = await rustSuperModuleContext(projectRoot, fromFile, sourceRoot, cargoRoot);
    if (context.status === "ambiguous") return null;
    if (!tail.length) return context.parentFile;
    return resolveRustModuleParts(context.parentModuleDir, tail);
  }

  const siblingModule = await resolveRustModuleParts(currentDir, parts);
  if (siblingModule) {
    return siblingModule;
  }
  const sourceRootModule = await resolveRustModuleParts(sourceRoot, parts);
  if (sourceRootModule) {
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
