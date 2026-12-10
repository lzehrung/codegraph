import path from "node:path";
import { findFirstExistingResolutionCandidate } from "./find-first-existing.js";
import {
  clearPhpComposerResolutionCaches,
  findPhpComposerPath,
  getPhpComposerAutoloadFiles,
  loadPhpComposerConfig,
  phpComposerAncestors,
  phpComposerPrefixApplies,
  resolvePhpPsr0MappedPath,
  resolvePhpPsr4MappedPath,
  type PhpComposerConfig,
} from "./php-composer.js";
export { getPhpComposerImplicitFiles } from "./php-composer.js";
import {
  buildDeclaredContainerIndex,
  getOrCreateProjectSymbolIndex,
  ProjectScanCache,
  type LanguageProjectSymbolIndex,
} from "./project-symbols.js";
import { getImportableLanguageExtensions, getImportableLanguageGlobs } from "../resolution-candidates.js";
import { confineResolvedPath, fileIdentityKey, readUtf8WithoutBom } from "../paths.js";
import { currentProbeCache } from "../fs-probe-cache.js";
import { foldPhpIdentifierCase, PHP_IDENTIFIER_SOURCE } from "../identifiers.js";
import { PHP_PACKAGE_MANIFEST_NAMES, resolveNearestManifestRoot } from "./files.js";
import { ensureParsedContext, type ParsedFileContext } from "../../indexer/parse-context.js";
import { collectLocalsAndExportsFromSource } from "../../indexer/locals-and-exports.js";
import { collectPhpModuleImportNames, phpModuleDeclaresImport } from "../../indexer/php-namespace-symbols.js";
import { getNativeQueryExecution, isNativeRequiredUnavailableError } from "../../native/tree-sitter-native.js";
import { compareStrings } from "../strings.js";
import { phpModuleNamesReader, phpParsedModuleCache } from "./php-module-facts-cache.js";

const PHP_IDENTIFIER_PATTERN = new RegExp(PHP_IDENTIFIER_SOURCE, "uy");

async function resolvePhpPathLikeSpecifier(
  projectRoot: string,
  fromFile: string,
  spec: string,
): Promise<string | null> {
  let base = path.resolve(path.dirname(fromFile), spec);
  if (/^[A-Za-z]:[\\/]/.test(spec)) {
    base = spec;
  } else if (spec.startsWith("/")) {
    base = path.join(projectRoot, spec);
  }
  return await confineResolvedPath(
    projectRoot,
    await findFirstExistingResolutionCandidate(base, getImportableLanguageExtensions("php")),
  );
}

async function resolvePathLikePhpModule(projectRoot: string, spec: string): Promise<string | null> {
  const parts = spec.split(/[/.:]+/).filter(Boolean);
  for (let i = parts.length; i > 0; i--) {
    const sub = parts.slice(0, i);
    const basePath = path.join(projectRoot, ...sub);
    const fileHit = await findFirstExistingResolutionCandidate(basePath, getImportableLanguageExtensions("php"));
    if (fileHit) return await confineResolvedPath(projectRoot, fileHit);
  }
  return null;
}

type PhpSymbolKind = "class" | "function" | "const";

type PhpPackageSymbolIndexEntry = {
  packageName: string;
  symbols: Set<string>;
  kindsBySymbol: Map<string, Set<PhpSymbolKind>>;
};

type PhpSymbolIndexEntry = {
  packageName: string | null;
  symbols: Set<string>;
  kindsBySymbol: Map<string, Set<PhpSymbolKind>>;
  packageEntries: PhpPackageSymbolIndexEntry[];
};

const phpImportResolutionCache = new ProjectScanCache<string | null | Promise<string | null>>();
const phpSymbolIndexCache = new Map<string, PhpSymbolIndexEntry>();
const phpProjectSymbolIndexCache = new ProjectScanCache<Promise<LanguageProjectSymbolIndex>>();

function phpCandidateDeclaresImport(
  file: string,
  spec: string,
  preferredKind: PhpSymbolKind | undefined,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): boolean | Promise<boolean> {
  // Includes name files, not declarations. Their paths can contain no PHP namespace separator.
  if (!preferredKind && !spec.includes("\\")) return true;
  const fileKey = fileIdentityKey(file);
  const cached = phpParsedModuleCache.get(fileKey);
  if (cached !== undefined && !(cached instanceof Promise)) {
    return !cached || phpModuleDeclaresImport(cached, spec, preferredKind ?? "class");
  }
  let pending = cached;
  if (!pending) {
    pending = (async () => {
      try {
        const indexed = await phpModuleNamesReader.current?.(file);
        if (indexed !== undefined) return indexed;
        const parsed = await ensureParsedContext(file, parsedFiles?.get(fileKey));
        if (parsed.sup.id !== "php") return null;
        const nativeQueries = parsed.nativeQueries ?? getNativeQueryExecution(parsed.source, parsed.sup).results;
        if (!nativeQueries) return null;
        const module = collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
          tree: parsed.tree,
          nativeQueries,
        });
        return collectPhpModuleImportNames(module, parsed);
      } catch (error) {
        if (isNativeRequiredUnavailableError(error)) throw error;
        // Without a readable syntax tree, the path remains the only available evidence.
        return null;
      }
    })();
    phpParsedModuleCache.set(fileKey, pending);
  }
  return pending.then((candidate) => !candidate || phpModuleDeclaresImport(candidate, spec, preferredKind ?? "class"));
}

async function getPhpProjectSymbolIndex(indexRoot: string): Promise<LanguageProjectSymbolIndex> {
  return await getOrCreateProjectSymbolIndex(phpProjectSymbolIndexCache, indexRoot, async () =>
    buildDeclaredContainerIndex(indexRoot, getImportableLanguageGlobs("php"), async (filePath) => {
      const entry = await readPhpSymbolIndex(filePath);
      return entry.packageEntries.map((packageEntry) => ({
        name: foldPhpIdentifierCase(packageEntry.packageName),
        symbols: packageEntry.symbols,
      }));
    }),
  );
}

async function readPhpSymbolIndex(filePath: string): Promise<PhpSymbolIndexEntry> {
  const cached = phpSymbolIndexCache.get(filePath);
  if (cached) return cached;

  const source = await readUtf8WithoutBom(filePath);
  const packageEntries = extractPhpTopLevelPackageEntries(source);
  const primaryEntry = packageEntries[0] ?? {
    packageName: "",
    symbols: new Set<string>(),
    kindsBySymbol: new Map<string, Set<PhpSymbolKind>>(),
  };
  const symbols = new Set<string>();
  const kindsBySymbol = new Map<string, Set<PhpSymbolKind>>();
  const addSymbol = (symbolName: string, symbolKind: PhpSymbolKind): void => {
    symbols.add(symbolName);
    const currentKinds = kindsBySymbol.get(symbolName) ?? new Set();
    currentKinds.add(symbolKind);
    kindsBySymbol.set(symbolName, currentKinds);
  };
  for (const packageEntry of packageEntries) {
    for (const symbolName of packageEntry.symbols) {
      const symbolKinds = packageEntry.kindsBySymbol.get(symbolName);
      if (!symbolKinds) continue;
      for (const symbolKind of symbolKinds) {
        addSymbol(symbolName, symbolKind);
      }
    }
  }

  const entry = {
    packageName: primaryEntry.packageName,
    symbols,
    kindsBySymbol,
    packageEntries,
  };
  phpSymbolIndexCache.set(filePath, entry);
  return entry;
}

type PhpScannerToken =
  | { type: "word"; value: string }
  | { type: "brace_open" | "brace_close" | "paren_open" | "paren_close" }
  | { type: "semicolon" | "comma" | "backslash" | "ampersand" | "equals" };

function extractPhpTopLevelPackageEntries(source: string): PhpPackageSymbolIndexEntry[] {
  const packageEntries = new Map<string, PhpPackageSymbolIndexEntry>();
  const getPackageEntry = (packageName: string): PhpPackageSymbolIndexEntry => {
    const existing = packageEntries.get(packageName);
    if (existing) return existing;
    const entry: PhpPackageSymbolIndexEntry = {
      packageName,
      symbols: new Set<string>(),
      kindsBySymbol: new Map<string, Set<PhpSymbolKind>>(),
    };
    packageEntries.set(packageName, entry);
    return entry;
  };
  const addSymbol = (packageName: string, symbolName: string, symbolKind: PhpSymbolKind): void => {
    const entry = getPackageEntry(packageName);
    entry.symbols.add(symbolName);
    const symbolKinds = entry.kindsBySymbol.get(symbolName) ?? new Set();
    symbolKinds.add(symbolKind);
    entry.kindsBySymbol.set(symbolName, symbolKinds);
  };
  const tokens = tokenizePhpSource(source);
  let braceDepth = 0;
  const namespaceBlockDepths: Array<{ packageName: string; depth: number }> = [];
  const classLikeDepths: number[] = [];
  const functionLikeDepths: number[] = [];
  let activeNamespace = "";
  let pendingBlock: { type: "class" | "function" } | null = null;

  const inDeclarationBody = (): boolean => !!(classLikeDepths.length || functionLikeDepths.length);
  const currentNamespace = (): string =>
    namespaceBlockDepths[namespaceBlockDepths.length - 1]?.packageName ?? activeNamespace;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;

    if (token.type === "brace_open") {
      braceDepth += 1;
      if (pendingBlock?.type === "class") {
        classLikeDepths.push(braceDepth);
      } else if (pendingBlock?.type === "function") {
        functionLikeDepths.push(braceDepth);
      }
      pendingBlock = null;
      continue;
    }

    if (token.type === "brace_close") {
      if (classLikeDepths[classLikeDepths.length - 1] === braceDepth) {
        classLikeDepths.pop();
      }
      if (functionLikeDepths[functionLikeDepths.length - 1] === braceDepth) {
        functionLikeDepths.pop();
      }
      if (namespaceBlockDepths[namespaceBlockDepths.length - 1]?.depth === braceDepth) {
        namespaceBlockDepths.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
      pendingBlock = null;
      continue;
    }

    if (token.type === "semicolon") {
      pendingBlock = null;
      continue;
    }

    if (token.type !== "word") {
      continue;
    }

    if (token.value === "namespace" && !inDeclarationBody()) {
      let packageName = "";
      let lookahead = index + 1;
      while (lookahead < tokens.length) {
        const nextToken = tokens[lookahead];
        if (!nextToken) break;
        if (nextToken.type === "word") {
          packageName += nextToken.value;
          lookahead += 1;
          continue;
        }
        if (nextToken.type === "backslash") {
          packageName += "\\";
          lookahead += 1;
          continue;
        }
        if (nextToken.type === "brace_open") {
          braceDepth += 1;
          namespaceBlockDepths.push({ packageName, depth: braceDepth });
          index = lookahead;
          break;
        }
        if (nextToken.type === "semicolon") {
          activeNamespace = packageName;
          index = lookahead;
          break;
        }
        lookahead += 1;
      }
      continue;
    }

    if (
      (token.value === "class" || token.value === "interface" || token.value === "trait" || token.value === "enum") &&
      !inDeclarationBody()
    ) {
      let lookahead = index + 1;
      let symbolName: string | null = null;
      while (lookahead < tokens.length) {
        const nextToken = tokens[lookahead];
        if (!nextToken) break;
        if (nextToken.type === "word") {
          symbolName = nextToken.value;
          break;
        }
        if (nextToken.type === "brace_open" || nextToken.type === "semicolon") {
          break;
        }
        lookahead += 1;
      }
      if (symbolName) {
        addSymbol(currentNamespace(), symbolName, "class");
      }
      pendingBlock = { type: "class" };
      continue;
    }

    if (token.value === "function" && !inDeclarationBody()) {
      let lookahead = index + 1;
      if (tokens[lookahead]?.type === "ampersand") {
        lookahead += 1;
      }
      const nextToken = tokens[lookahead];
      if (nextToken?.type === "word") {
        addSymbol(currentNamespace(), nextToken.value, "function");
      }
      pendingBlock = { type: "function" };
      continue;
    }

    if (token.value === "const" && !inDeclarationBody()) {
      let lookahead = index + 1;
      let expectingName = true;
      while (lookahead < tokens.length) {
        const nextToken = tokens[lookahead];
        if (!nextToken || nextToken.type === "semicolon") {
          index = lookahead;
          break;
        }
        if (nextToken.type === "comma") {
          expectingName = true;
          lookahead += 1;
          continue;
        }
        if (nextToken.type === "equals") {
          expectingName = false;
          lookahead += 1;
          continue;
        }
        if (nextToken.type === "word" && expectingName) {
          addSymbol(currentNamespace(), nextToken.value, "const");
          expectingName = false;
          lookahead += 1;
          continue;
        }
        lookahead += 1;
      }
    }
  }

  if (packageEntries.size === 0) {
    packageEntries.set("", {
      packageName: "",
      symbols: new Set<string>(),
      kindsBySymbol: new Map<string, Set<PhpSymbolKind>>(),
    });
  }

  return Array.from(packageEntries.values()).sort((left, right) => compareStrings(left.packageName, right.packageName));
}

function tokenizePhpSource(source: string): PhpScannerToken[] {
  const tokens: PhpScannerToken[] = [];

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? "";
    const next = source[index + 1] ?? "";

    if (/\s/.test(ch)) continue;

    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length - 1 && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1;
      }
      index += 1;
      continue;
    }
    if (ch === "#" && next === "[") {
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        const current = source[index] ?? "";
        const afterCurrent = source[index + 1] ?? "";
        if (current === "'" || current === '"') {
          const quote = current;
          index += 1;
          while (index < source.length) {
            if (source[index] === "\\") {
              index += 2;
              continue;
            }
            if (source[index] === quote) break;
            index += 1;
          }
          index += 1;
          continue;
        }
        if (current === "/" && afterCurrent === "*") {
          index += 2;
          while (index < source.length - 1 && !(source[index] === "*" && source[index + 1] === "/")) {
            index += 1;
          }
          index += 2;
          continue;
        }
        if (current === "[" || current === "(" || current === "{") {
          depth += 1;
          index += 1;
          continue;
        }
        if (current === "]" || current === ")" || current === "}") {
          depth -= 1;
          index += 1;
          continue;
        }
        index += 1;
      }
      index -= 1;
      continue;
    }
    if (ch === "#") {
      index += 1;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source[index] === quote) break;
        index += 1;
      }
      continue;
    }

    PHP_IDENTIFIER_PATTERN.lastIndex = index;
    const identifierMatch = PHP_IDENTIFIER_PATTERN.exec(source);
    if (identifierMatch) {
      const end = PHP_IDENTIFIER_PATTERN.lastIndex;
      tokens.push({ type: "word", value: source.slice(index, end) });
      index = end - 1;
      continue;
    }

    if (ch === "{") {
      tokens.push({ type: "brace_open" });
      continue;
    }
    if (ch === "}") {
      tokens.push({ type: "brace_close" });
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "paren_open" });
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "paren_close" });
      continue;
    }
    if (ch === ";") {
      tokens.push({ type: "semicolon" });
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      continue;
    }
    if (ch === "\\") {
      tokens.push({ type: "backslash" });
      continue;
    }
    if (ch === "&") {
      tokens.push({ type: "ampersand" });
      continue;
    }
    if (ch === "=") {
      tokens.push({ type: "equals" });
    }
  }

  return tokens;
}

async function resolvePhpSymbolImportPath(
  projectRoot: string,
  normalizedSpec: string,
  preferredKind?: "class" | "function" | "const",
  allowedFiles?: Set<string>,
  indexRoot?: string,
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<string | null> {
  const projectIndex = await getPhpProjectSymbolIndex(indexRoot ?? projectRoot);
  const packageCandidateFiles = (packageName: string): string[] =>
    projectIndex.filesByPackage.get(foldPhpIdentifierCase(packageName)) ?? [];
  const symbolCandidateFiles = (packageName: string, symbolName: string): string[] => {
    const filesBySymbol = projectIndex.filesByPackageSymbol.get(foldPhpIdentifierCase(packageName));
    if (!filesBySymbol) return [];
    if (preferredKind === "const" || !preferredKind) {
      return filesBySymbol.get(symbolName) ?? [];
    }

    const foldedName = foldPhpIdentifierCase(symbolName);
    const candidates = new Set<string>();
    for (const [candidateName, files] of filesBySymbol) {
      if (foldPhpIdentifierCase(candidateName) !== foldedName) continue;
      for (const file of files) candidates.add(file);
    }
    return [...candidates];
  };
  const pickCandidate = async (candidates: string[], symbolName?: string): Promise<string | null> => {
    for (const candidate of candidates) {
      const resolvedCandidate = await confineResolvedPath(projectRoot, candidate);
      if (!resolvedCandidate) continue;
      if (allowedFiles && !allowedFiles.has(resolvedCandidate) && !allowedFiles.has(path.resolve(candidate))) {
        continue;
      }
      const proof = phpCandidateDeclaresImport(resolvedCandidate, normalizedSpec, preferredKind, parsedFiles);
      const matchesDeclaration = typeof proof === "boolean" ? proof : await proof;
      if (!matchesDeclaration) continue;
      if (!symbolName || !preferredKind) {
        return resolvedCandidate;
      }
      const entry = await readPhpSymbolIndex(resolvedCandidate);
      let hasPreferredKind = entry.kindsBySymbol.get(symbolName)?.has(preferredKind) ?? false;
      if (!hasPreferredKind && preferredKind !== "const") {
        const foldedName = foldPhpIdentifierCase(symbolName);
        for (const [candidateName, candidateKinds] of entry.kindsBySymbol) {
          if (foldPhpIdentifierCase(candidateName) === foldedName && candidateKinds.has(preferredKind)) {
            hasPreferredKind = true;
            break;
          }
        }
      }
      if (hasPreferredKind) {
        return resolvedCandidate;
      }
    }
    return null;
  };

  const exactNamespaceFiles = packageCandidateFiles(normalizedSpec);
  if (exactNamespaceFiles.length) {
    const exactNamespaceHit = await pickCandidate(exactNamespaceFiles);
    if (exactNamespaceHit) return exactNamespaceHit;
  }

  const parts = normalizedSpec.split("\\").filter(Boolean);
  if (parts.length === 1) {
    const globalFiles = symbolCandidateFiles("", parts[0]!);
    return globalFiles.length ? await pickCandidate(globalFiles, parts[0]) : null;
  }

  if (parts.length < 2) {
    return null;
  }

  const importedName = parts[parts.length - 1]!;
  const packageName = parts.slice(0, -1).join("\\");
  const symbolFiles = symbolCandidateFiles(packageName, importedName);
  if (symbolFiles.length) {
    const symbolHit = await pickCandidate(symbolFiles, importedName);
    if (symbolHit) return symbolHit;
  }

  const packageFiles = packageCandidateFiles(packageName);
  return packageFiles.length ? await pickCandidate(packageFiles, importedName) : null;
}

/**
 * The file that a composer.json's PSR-4, then PSR-0, mapping gives the class `spec`, once that file declares it. A
 * monorepo's root manifest answers through this alone for the names a package's own composer.json leaves out: its
 * classmap and `files` entries are not searched for them here, so an import resolves without a scan of the project.
 */
async function resolvePhpComposerMappedClass(
  projectRoot: string,
  composerConfig: PhpComposerConfig,
  normalizedSpec: string,
  preferredKind: PhpSymbolKind | undefined,
  parsedFiles: ReadonlyMap<string, ParsedFileContext> | undefined,
): Promise<string | null> {
  if (preferredKind && preferredKind !== "class") return null;
  // A name outside every PSR-4 and PSR-0 prefix of the manifest probes no path.
  if (!phpComposerPrefixApplies(composerConfig, normalizedSpec)) return null;
  const psr4Resolved = await confineResolvedPath(
    projectRoot,
    await resolvePhpPsr4MappedPath(normalizedSpec, composerConfig.psr4),
  );
  if (psr4Resolved) {
    const proof = phpCandidateDeclaresImport(psr4Resolved, normalizedSpec, preferredKind, parsedFiles);
    const matchesDeclaration = typeof proof === "boolean" ? proof : await proof;
    if (matchesDeclaration) return psr4Resolved;
  }
  const psr0Resolved = await confineResolvedPath(
    projectRoot,
    await resolvePhpPsr0MappedPath(normalizedSpec, composerConfig.psr0),
  );
  if (psr0Resolved) {
    const proof = phpCandidateDeclaresImport(psr0Resolved, normalizedSpec, preferredKind, parsedFiles);
    const matchesDeclaration = typeof proof === "boolean" ? proof : await proof;
    if (matchesDeclaration) return psr0Resolved;
  }
  return null;
}

export async function resolvePhpImportPath(
  projectRoot: string,
  fromFile: string,
  spec: string,
  preferredKind?: "class" | "function" | "const",
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>,
): Promise<string | null> {
  const cacheKey = `${projectRoot}::${fromFile}::${spec}::${preferredKind ?? "any"}`;
  const cached = phpImportResolutionCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const spelling = spec.trim();
  const isPathLike = spelling.startsWith(".") || spelling.startsWith("/") || /^[A-Za-z]:[\\/]/.test(spelling);
  if (isPathLike) {
    const fileResolved = await resolvePhpPathLikeSpecifier(projectRoot, fromFile, spelling);
    phpImportResolutionCache.set(cacheKey, fileResolved);
    return fileResolved;
  }

  // Namespace uses and `use` declarations name the same symbol with or without a leading backslash.
  const normalizedSpec = spelling.replace(/^\\+/, "");
  // Named results are scoped by manifest. Within a build, find that manifest
  // once per importing directory, even for lookups that start together.
  const composerCacheKey = currentProbeCache() ? `composer::${projectRoot}::${path.dirname(fromFile)}` : undefined;
  let composer = composerCacheKey ? phpImportResolutionCache.get(composerCacheKey) : undefined;
  if (composerCacheKey && composer === undefined) {
    const pending = findPhpComposerPath(projectRoot, fromFile).then(
      (resolved) => {
        if (phpImportResolutionCache.get(composerCacheKey) === pending) {
          phpImportResolutionCache.set(composerCacheKey, resolved);
        }
        return resolved;
      },
      (error) => {
        if (phpImportResolutionCache.get(composerCacheKey) === pending) {
          phpImportResolutionCache.delete(composerCacheKey);
        }
        throw error;
      },
    );
    phpImportResolutionCache.set(composerCacheKey, pending);
    composer = pending;
  }
  if (composer === undefined) composer = findPhpComposerPath(projectRoot, fromFile);
  const composerPath = composer instanceof Promise ? await composer : composer;
  const indexRoot = composerPath
    ? path.dirname(path.resolve(composerPath))
    : await resolveNearestManifestRoot(projectRoot, fromFile, PHP_PACKAGE_MANIFEST_NAMES);
  // Named imports depend on their manifest scope, not on which file in that scope imports them.
  const scopedCacheKey = `named::${projectRoot}::${indexRoot}::${normalizedSpec}::${preferredKind ?? "any"}`;
  const scoped = phpImportResolutionCache.get(scopedCacheKey);
  if (scoped !== undefined) {
    phpImportResolutionCache.set(cacheKey, scoped);
    return scoped;
  }
  const rememberResolution = (resolved: string | null): string | null => {
    phpImportResolutionCache.set(cacheKey, resolved);
    phpImportResolutionCache.set(scopedCacheKey, resolved);
    return resolved;
  };
  if (composerPath) {
    const composerConfig = await loadPhpComposerConfig(composerPath);
    if (composerConfig) {
      const mapped = await resolvePhpComposerMappedClass(
        projectRoot,
        composerConfig,
        normalizedSpec,
        preferredKind,
        parsedFiles,
      );
      if (mapped) return rememberResolution(mapped);

      const autoloadFiles = await getPhpComposerAutoloadFiles(composerPath, composerConfig);
      const symbolResolved = await resolvePhpSymbolImportPath(
        projectRoot,
        normalizedSpec,
        preferredKind,
        autoloadFiles,
        indexRoot,
        parsedFiles,
      );
      if (symbolResolved) {
        return rememberResolution(symbolResolved);
      }

      // The nearest composer.json does not reach the name; a manifest above it may map it.
      for (const ancestor of await phpComposerAncestors(projectRoot, composerPath)) {
        const ancestorMapped = await resolvePhpComposerMappedClass(
          projectRoot,
          ancestor.config,
          normalizedSpec,
          preferredKind,
          parsedFiles,
        );
        if (ancestorMapped) return rememberResolution(ancestorMapped);
      }
      return rememberResolution(null);
    }
  }

  const symbolResolved = await resolvePhpSymbolImportPath(
    projectRoot,
    normalizedSpec,
    preferredKind,
    undefined,
    indexRoot,
    parsedFiles,
  );
  if (symbolResolved) {
    return rememberResolution(symbolResolved);
  }

  const pathLikeCandidate = await confineResolvedPath(
    projectRoot,
    await resolvePathLikePhpModule(projectRoot, normalizedSpec.replace(/\\/g, "/")),
  );
  let pathLikeResolved: string | null = null;
  if (pathLikeCandidate) {
    const proof = phpCandidateDeclaresImport(pathLikeCandidate, normalizedSpec, preferredKind, parsedFiles);
    const matchesDeclaration = typeof proof === "boolean" ? proof : await proof;
    if (matchesDeclaration) pathLikeResolved = pathLikeCandidate;
  }
  return rememberResolution(pathLikeResolved);
}

export function clearPhpResolutionCaches(): void {
  phpImportResolutionCache.clear();
  phpSymbolIndexCache.clear();
  phpProjectSymbolIndexCache.clear();
  phpParsedModuleCache.clear();
  phpModuleNamesReader.current = undefined;
  clearPhpComposerResolutionCaches();
}
