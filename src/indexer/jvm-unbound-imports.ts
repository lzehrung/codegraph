import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { FileId } from "../types.js";
import { bloomFilterMayContainName } from "../util/bloom-filter.js";
import { normalizeKotlinIdentifier, normalizeKotlinQualifiedName } from "../util/identifiers.js";
import { fileIdentityKey } from "../util/paths.js";
import { isJvmLanguage, type JvmLanguageId } from "../util/syntax-tree.js";
import { UNPLACED_NAME_REASON } from "./ambiguous-resolution.js";
import { isJvmPackageSymbolVisible } from "./declaration-visibility.js";
import { IMPORT_RESOLUTION_ROWS } from "./import-resolution-tables.js";
import { definitionIdentityKey } from "./reference-context.js";
import type { OccurrenceScanResults } from "./name-resolution-types.js";
import type { ImportBinding, ModuleIndex, ProjectIndex, SymbolDef } from "./types.js";

/** One file's top-level declaration of a package-qualified name. */
type Declarer = {
  file: FileId;
  languageId: JvmLanguageId;
  /** Whether the declaration is a type, the only kind a `type`-importing language can import from the other language. */
  isType: boolean;
};

type DeclarerTable = {
  byFile: ProjectIndex["byFile"];
  size: number;
  languageExtensions: ProjectIndex["languageExtensions"];
  names: ReadonlyMap<string, readonly Declarer[]>;
};

/**
 * The declarers of each package-qualified top-level name, from the package and names every Java and Kotlin module stores
 * (`jvmFacts`). The import lookup reads the same facts, so a name it leaves unresolved because several files declare it
 * has several declarers here. Built once per index from its modules, and rebuilt when the module table changes.
 */
const declarerTables = new WeakMap<ProjectIndex, DeclarerTable>();

function declarerKey(packageName: string, name: string): string {
  return `${packageName}\0${name}`;
}

function jvmLanguageOf(index: ProjectIndex, file: FileId): JvmLanguageId | undefined {
  const languageId = supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id;
  return isJvmLanguage(languageId) ? languageId : undefined;
}

function buildDeclarerTable(index: ProjectIndex): DeclarerTable {
  const names = new Map<string, Declarer[]>();
  for (const moduleEntry of index.byFile.values()) {
    const facts = moduleEntry.jvmFacts;
    if (!facts?.symbols.length) continue;
    const languageId = jvmLanguageOf(index, moduleEntry.file);
    if (!languageId) continue;
    const packageName = normalizeKotlinQualifiedName(facts.packageName ?? "");
    // A language whose files list `javaTypes` declares non-types too; every other JVM declaration is a type.
    const types = new Set((facts.javaTypes ?? facts.symbols).map(normalizeKotlinIdentifier));
    for (const symbol of new Set(facts.symbols.map(normalizeKotlinIdentifier))) {
      const key = declarerKey(packageName, symbol);
      const declarer = { file: moduleEntry.file, languageId, isType: types.has(symbol) };
      const declarers = names.get(key);
      if (declarers) declarers.push(declarer);
      else names.set(key, [declarer]);
    }
  }
  return { byFile: index.byFile, size: index.byFile.size, languageExtensions: index.languageExtensions, names };
}

function declarerTableFor(index: ProjectIndex): DeclarerTable {
  const cached = declarerTables.get(index);
  if (
    cached &&
    cached.byFile === index.byFile &&
    cached.size === index.byFile.size &&
    cached.languageExtensions === index.languageExtensions
  ) {
    return cached;
  }
  const table = buildDeclarerTable(index);
  declarerTables.set(index, table);
  return table;
}

/**
 * How many files an import in `importer`'s language can find for the name: its own language's declarations, and the
 * other JVM language's when this language's import names any declaration (Kotlin) or the declaration is a type (Java).
 * Two or more leave the import unresolved.
 */
function declarersVisibleTo(declarers: readonly Declarer[], importer: JvmLanguageId): number {
  const syntax = IMPORT_RESOLUTION_ROWS[importer]!.packageSyntax!;
  let count = 0;
  for (const declarer of declarers) {
    if (declarer.languageId === importer) count += 1;
    else if (
      declarer.languageId === syntax.peerLanguageId &&
      (syntax.importKind === "declaration" || declarer.isType)
    ) {
      count += 1;
    }
  }
  return count;
}

/** Whether `importer` has an import of exactly `qualifiedName` that the import lookup bound to no file. */
function hasUnboundNamedImportOf(importer: ModuleIndex, qualifiedName: string): boolean {
  return importer.imports.some(
    (binding) =>
      binding.kind === "named" &&
      typeof binding.resolved !== "string" &&
      normalizeKotlinQualifiedName(binding.from) === qualifiedName,
  );
}

/** Whether `user` imports every top-level name of `packageName` (`import lib.*`), a static or nested-type wildcard aside. */
function importsPackageOnDemand(user: ModuleIndex, packageName: string): boolean {
  return user.imports.some(
    (binding) =>
      binding.kind === "star" &&
      !binding.jvmStaticWildcardName &&
      normalizeKotlinQualifiedName(binding.from) === packageName,
  );
}

/** Whether the Bloom filter the index holds for `file` admits that the file spells `name`; no file is read. */
function mayNameDeclaration(index: ProjectIndex, file: FileId, name: string): boolean {
  const support = supportForFileWithoutHeaderSample(file, index.languageExtensions);
  return bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(file)), support, [name]);
}

/**
 * Whether a file of the package may use the name through a lookup that binds no declaration. The reference scan read the
 * file in full when it has an entry: the file may when an occurrence of the name resolved to nothing, and may not when
 * every one bound (a receiver or an argument count told the declarations apart) or the file has none. A file the scan did
 * not read in full may when its Bloom filter admits the name.
 */
function mayUseNameUnbound(
  index: ProjectIndex,
  file: FileId,
  key: string,
  name: string,
  occurrences: OccurrenceScanResults,
): boolean {
  const scanned = occurrences.get(key);
  if (scanned) return scanned === "unresolved";
  return mayNameDeclaration(index, file, name);
}

/**
 * Whether an import binds the definition's name in `file` to another declaration, so a use of the name that no lookup step
 * placed (`reason`) is that import's. Java and Kotlin let an explicit single-type import shadow the names of the file's own
 * package, whether or not the index holds what the import names (`import java.io.IOException`, an alias spelled as the
 * name). An import of the definition's own qualified name does not (`hasUnboundNamedImportOf` counts it), and neither does
 * one the index resolved: a use the lookup left unplaced then may fall through to the package (an overload no argument
 * count fits, a type position the imported name does not fill).
 */
export function jvmUseBoundByOtherImport(
  index: ProjectIndex,
  file: FileId,
  definition: SymbolDef,
  reason: string | undefined,
): boolean {
  if (reason !== UNPLACED_NAME_REASON) return false;
  const facts = index.byFile.get(fileIdentityKey(definition.file))?.jvmFacts;
  const imports = index.byFile.get(fileIdentityKey(file))?.imports;
  if (!facts || !imports) return false;
  const name = normalizeKotlinIdentifier(definition.localName);
  const packageName = normalizeKotlinQualifiedName(facts.packageName ?? "");
  const qualifiedName = packageName ? `${packageName}.${name}` : name;
  // An explicit import of this name that the index holds nothing for, naming another declaration.
  const bindsOtherDeclaration = (binding: ImportBinding): boolean => {
    if (binding.kind !== "named" || typeof binding.resolved === "string") return false;
    if (normalizeKotlinIdentifier(binding.local) !== name) return false;
    return normalizeKotlinQualifiedName(binding.from) !== qualifiedName;
  };
  return imports.some(bindsOtherDeclaration);
}

/**
 * The files among `candidateFiles` that may name `definition` although two or more files declare its name in its package,
 * so nothing proves their uses are not the other declarer's:
 * - a file with an import of the definition's own qualified name that the import lookup binds to nothing (`import lib.greet`
 *   beside two `fun greet`, or `import lib.G` beside two `class G`);
 * - a file of the same package, other than the declarers, or a file importing the whole package (`import lib.*`), with a
 *   use that resolved to no declaration. Both name the declaration without an import of it, and goto finds a bare name
 *   that several files of the package declare for none of them, though it binds a use by its receiver or its argument
 *   count. A file whose uses all bound, or that has none, stays out (`occurrences` holds what the scan found); one the scan
 *   did not read in full counts when its Bloom filter admits the name.
 * Each such file makes the references partial with `unresolved_import`. A name with one declarer binds, an import of
 * another package's name never spells this one, and a declaration no other file can name (a member, a private or internal
 * declaration, a Java type another package cannot see) is never listed. Declarers are counted across the project: Maven
 * and Gradle module boundaries are not read. A same-package file in another directory is no candidate; its unit is
 * already partial.
 */
export function jvmFilesWithUnboundImportOf(
  index: ProjectIndex,
  definition: SymbolDef,
  candidateFiles: readonly FileId[],
  _equivalentDefinitions: readonly SymbolDef[],
  occurrences: OccurrenceScanResults,
): readonly FileId[] {
  if (definition.isMember || definition.typeParameter) return [];
  const definitionKey = fileIdentityKey(definition.file);
  const definitionModule = index.byFile.get(definitionKey);
  const facts = definitionModule?.jvmFacts;
  const definitionLanguage = jvmLanguageOf(index, definition.file);
  if (!definitionModule || !facts || !definitionLanguage) return [];
  const identity = definitionIdentityKey(definition);
  const importable = definitionModule.exports.some(
    (entry) => entry.type === "local" && definitionIdentityKey(entry.target) === identity,
  );
  if (!importable) return [];

  const packageName = normalizeKotlinQualifiedName(facts.packageName ?? "");
  const name = normalizeKotlinIdentifier(definition.localName);
  const declarers = declarerTableFor(index).names.get(declarerKey(packageName, name));
  if (!declarers || declarers.length < 2) return [];
  const qualifiedName = packageName ? `${packageName}.${name}` : name;
  const declaringFiles = new Set(declarers.map((declarer) => fileIdentityKey(declarer.file)));

  const files: FileId[] = [];
  const seen = new Set<string>();
  for (const file of candidateFiles) {
    const key = fileIdentityKey(file);
    if (key === definitionKey || seen.has(key)) continue;
    seen.add(key);
    const user = index.byFile.get(key);
    const userLanguage = user && jvmLanguageOf(index, file);
    if (!user || !userLanguage) continue;
    if (declarersVisibleTo(declarers, userLanguage) < 2) continue;
    const samePackage = normalizeKotlinQualifiedName(user.jvmFacts?.packageName ?? "") === packageName;
    if (!isJvmPackageSymbolVisible(definition, definitionLanguage, userLanguage, samePackage)) continue;
    const namesByPackage = !declaringFiles.has(key) && (samePackage || importsPackageOnDemand(user, packageName));
    if (
      hasUnboundNamedImportOf(user, qualifiedName) ||
      (namesByPackage && mayUseNameUnbound(index, file, key, name, occurrences))
    ) {
      files.push(file);
    }
  }
  return files;
}
