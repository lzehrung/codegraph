import fs from "node:fs/promises";
import path from "node:path";
import { getCompilationUnitPeers } from "../../indexer/compilation-units.js";
import {
  assertQuerySourceForIndex,
  ensureParsedContextForIndex,
  rethrowStaleQuerySource,
} from "../../indexer/parsed-cache.js";
import type { ModuleIndex, ProjectIndex, SymbolDef } from "../../indexer/types.js";
import { supportForFileWithoutHeaderSample, TERRAFORM_SUPPORT } from "../../languages.js";
import { TERRAFORM_VALUES_DEF } from "../definitions/terraform-values.js";
import { isTerraformIgnoredBasename } from "./files.js";
import { isNativeRequiredUnavailableError } from "../../native/runtime.js";
import type { FileId, Range } from "../../types.js";
import { directoryListingPath, isMissingPathError } from "../../util/errors.js";
import { fileIdentityKey } from "../../util/paths.js";
import { terraformLocalModuleDirectory } from "../../util/resolution/terraform.js";
import {
  extractTerraformFacts,
  type TerraformDeclaration,
  type TerraformDeclarationKind,
  type TerraformFileFacts,
  type TerraformModuleInstancing,
  type TerraformModuleObjectUse,
  type TerraformOutputSelection,
  terraformOutputSelectionReadsOutput,
  type TerraformReferenceTarget,
} from "./syntax.js";
import { compareStrings } from "../../util/strings.js";

/**
 * The one place that decides what a Terraform reference names. `goToDefinition`,
 * `findReferences`, and rename preview all resolve sites here.
 *
 * - `var`, `local`, `module`, resource, and data source references resolve within the module
 *   directory of the referring file.
 * - `module.<name>.<output>` and module call arguments resolve in the directory named by the
 *   call's literal local `source`. Registry, Git, and other remote sources are not followed.
 * - A name declared more than once in one module is ambiguous and resolves to nothing.
 */

export const TERRAFORM_LANGUAGE_ID = "terraform";

/**
 * A failed resolution. `unproven` marks a lookup that may still name any same-named declaration:
 * the name is declared more than once in the module (invalid Terraform, so no target is chosen) or
 * a file of the module could not be read. References report such uses as partial coverage.
 */
export type TerraformNotFound = { status: "not_found"; reason: string; unproven?: true };

export type TerraformResolution = { status: "ok"; def: SymbolDef } | TerraformNotFound;

type DeclarationQuery = { kind: TerraformDeclarationKind; type?: string; name: string };

type DeclarationMatch =
  | { status: "ok"; file: FileId; declaration: TerraformDeclaration; def: SymbolDef }
  | TerraformNotFound;

export function isTerraformFile(index: ProjectIndex, file: FileId): boolean {
  return supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id === TERRAFORM_LANGUAGE_ID;
}

const factsByModule = new WeakMap<ModuleIndex, Promise<TerraformFileFacts | null>>();

async function computeFacts(index: ProjectIndex, module: ModuleIndex): Promise<TerraformFileFacts | null> {
  try {
    const parsed = await ensureParsedContextForIndex(index, module.file);
    if (parsed.sup.id !== TERRAFORM_LANGUAGE_ID) return null;
    return extractTerraformFacts(parsed.tree.rootNode);
  } catch (error) {
    rethrowStaleQuerySource(error);
    if (isNativeRequiredUnavailableError(error)) throw error;
    return null;
  }
}

/**
 * Declarations and reference sites of one indexed Terraform file, or null when the file is not
 * indexed or could not be parsed. Cached per indexed module, so a re-indexed file is re-read.
 */
export function terraformFactsForFile(index: ProjectIndex, file: FileId): Promise<TerraformFileFacts | null> {
  const module = index.byFile.get(fileIdentityKey(file));
  if (!module) return Promise.resolve(null);
  assertQuerySourceForIndex(index, file);
  let facts = factsByModule.get(module);
  if (!facts) {
    facts = computeFacts(index, module);
    factsByModule.set(module, facts);
  }
  return facts;
}

/** Indexed Terraform files of the module (directory) that contains `file`, including `file`. */
export function terraformModuleFiles(index: ProjectIndex, file: FileId): FileId[] {
  // The peers compare files by their spelling, and a request can have backslashes.
  const own = index.byFile.get(fileIdentityKey(file))?.file ?? file;
  return [...getCompilationUnitPeers(index, own).files]
    .filter((peer) => isTerraformFile(index, peer))
    .sort((left, right) => compareStrings(left, right));
}

type DirectoryLookup = { source: ProjectIndex["byFile"]; size: number; files: Map<string, FileId> };

const directoryLookups = new WeakMap<ProjectIndex, DirectoryLookup>();

/** One indexed Terraform file per module directory, for resolving a module call's directory. */
function indexedTerraformFileInDirectory(index: ProjectIndex, directory: string): FileId | undefined {
  let lookup = directoryLookups.get(index);
  if (!lookup || lookup.source !== index.byFile || lookup.size !== index.byFile.size) {
    const files = new Map<string, FileId>();
    for (const module of index.byFile.values()) {
      if (!isTerraformFile(index, module.file)) continue;
      const key = fileIdentityKey(path.dirname(module.file));
      if (!files.has(key)) files.set(key, module.file);
    }
    lookup = { source: index.byFile, size: index.byFile.size, files };
    directoryLookups.set(index, lookup);
  }
  return lookup.files.get(fileIdentityKey(directory));
}

/**
 * Whether a file that sets input variables can set those of the module that declares `def`. It sets
 * the ones of its own directory, or of the nearest module above it (`env/prod.tfvars`). A
 * `terragrunt.hcl` with no module beside it names one in its `source`, and a `.tfvars` file with
 * none above it is named on a command line. Nobody reads either, so both can mean any module.
 */
export function terraformValuesCanReach(index: ProjectIndex, def: SymbolDef): (entry: { file: FileId }) => boolean {
  const moduleKey = fileIdentityKey(path.dirname(def.file));
  return ({ file }) => {
    // A module call in JSON can set the variables of any module.
    if (/\.tf\.json$/iu.test(file)) return true;
    const namesModule = path.extname(file).toLowerCase() === ".hcl";
    for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
      if (indexedTerraformFileInDirectory(index, directory)) return fileIdentityKey(directory) === moduleKey;
      if (namesModule || path.dirname(directory) === directory) return true;
    }
  };
}

/** Every indexed Terraform file, in path order. */
export function indexedTerraformFiles(index: ProjectIndex): FileId[] {
  return [...index.byFile.values()]
    .map((module) => module.file)
    .filter((file) => isTerraformFile(index, file))
    .sort((left, right) => compareStrings(left, right));
}

function definitionForDeclaration(
  index: ProjectIndex,
  file: FileId,
  declaration: TerraformDeclaration,
): SymbolDef | undefined {
  const module = index.byFile.get(fileIdentityKey(file));
  return module?.locals.find(
    (local) => local.localName === declaration.name && local.range.start.index === declaration.range.start.index,
  );
}

function describe(query: DeclarationQuery): string {
  return query.type ? `${query.kind} ${query.type}.${query.name}` : `${query.kind} ${query.name}`;
}

/** Declarations matching `query` in `files`, and the files whose facts could not be loaded. */
async function matchingDeclarations(
  index: ProjectIndex,
  files: readonly FileId[],
  query: DeclarationQuery,
): Promise<{ matches: Array<{ file: FileId; declaration: TerraformDeclaration }>; unreadable: number }> {
  const matches: Array<{ file: FileId; declaration: TerraformDeclaration }> = [];
  let unreadable = 0;
  for (const file of files) {
    const facts = await terraformFactsForFile(index, file);
    if (!facts) {
      unreadable += 1;
      continue;
    }
    for (const declaration of facts.declarations) {
      if (declaration.kind !== query.kind || declaration.name !== query.name) continue;
      if (query.type !== undefined && declaration.type !== query.type) continue;
      matches.push({ file, declaration });
    }
  }
  return { matches, unreadable };
}

function indexedDefinitions(
  index: ProjectIndex,
  matches: ReadonlyArray<{ file: FileId; declaration: TerraformDeclaration }>,
): SymbolDef[] {
  return matches.flatMap((match) => {
    const def = definitionForDeclaration(index, match.file, match.declaration);
    return def ? [def] : [];
  });
}

/** An unreadable module file may also declare the name, so no match is proven. */
function unreadableModuleFiles(query: DeclarationQuery): TerraformNotFound {
  return {
    status: "not_found",
    reason: `A Terraform file of the module could not be read, so ${describe(query)} is unproven`,
    unproven: true,
  };
}

function declaredMoreThanOnce(query: DeclarationQuery): TerraformNotFound {
  return {
    status: "not_found",
    reason: `Terraform ${describe(query)} is declared more than once in the module`,
    unproven: true,
  };
}

async function findDeclaration(
  index: ProjectIndex,
  files: readonly FileId[],
  query: DeclarationQuery,
): Promise<DeclarationMatch> {
  const { matches, unreadable } = await matchingDeclarations(index, files, query);
  if (unreadable) return unreadableModuleFiles(query);
  const [match, ...others] = matches;
  if (!match) return { status: "not_found", reason: `No Terraform ${describe(query)} declaration in the module` };
  if (others.length) return declaredMoreThanOnce(query);
  const def = definitionForDeclaration(index, match.file, match.declaration);
  if (!def) return { status: "not_found", reason: `Terraform ${describe(query)} declaration is not indexed` };
  return { status: "ok", file: match.file, declaration: match.declaration, def };
}

/** The directory a module call in `file`'s module sources, or a reason it has none. */
async function calledModuleDirectory(
  index: ProjectIndex,
  file: FileId,
  moduleName: string,
): Promise<{ status: "ok"; directory: string; instancing: TerraformModuleInstancing } | TerraformNotFound> {
  const query: DeclarationQuery = { kind: "module", name: moduleName };
  const call = await findDeclaration(index, terraformModuleFiles(index, file), query);
  if (call.status !== "ok") return call;
  const source = call.declaration.source;
  if (source === undefined) return { status: "not_found", reason: `Module ${moduleName} has no literal source` };
  const directory = terraformLocalModuleDirectory(call.file, source);
  if (!directory) return { status: "not_found", reason: `Module source ${source} is not a local path` };
  return { status: "ok", directory, instancing: call.declaration.instancing ?? "single" };
}

/** Indexed files of the module that a module call in `file` sources, or a reason it has none. */
async function calledModuleFiles(
  index: ProjectIndex,
  file: FileId,
  moduleName: string,
  selection: TerraformOutputSelection | undefined,
): Promise<{ status: "ok"; files: FileId[] } | TerraformNotFound> {
  const called = await calledModuleDirectory(index, file, moduleName);
  if (called.status !== "ok") return called;
  if (selection && !terraformOutputSelectionReadsOutput(selection, called.instancing)) {
    return { status: "not_found", reason: `The indexes after module ${moduleName} do not select an output` };
  }
  const childFile = indexedTerraformFileInDirectory(index, called.directory);
  if (!childFile) return { status: "not_found", reason: `Module ${moduleName} source has no indexed Terraform files` };
  return { status: "ok", files: terraformModuleFiles(index, childFile) };
}

function isModuleDirectoryOf(directory: string, def: SymbolDef): boolean {
  return fileIdentityKey(directory) === fileIdentityKey(path.dirname(def.file));
}

/** True when `use` in `file` may read an output of the module whose files include `def`, unproven. */
export async function terraformModuleUseTargetsDefinition(
  index: ProjectIndex,
  file: FileId,
  use: TerraformModuleObjectUse,
  def: SymbolDef,
): Promise<boolean> {
  const called = await calledModuleDirectory(index, file, use.module);
  if (called.status !== "ok") return called.unproven === true;
  // A selection that fits the call names its output; the reference loop resolves that site.
  if (use.selection && terraformOutputSelectionReadsOutput(use.selection, called.instancing)) return false;
  return isModuleDirectoryOf(called.directory, def);
}

/** Resolves one reference target written in `file` to its indexed declaration. */
export async function resolveTerraformTarget(
  index: ProjectIndex,
  file: FileId,
  target: TerraformReferenceTarget,
): Promise<TerraformResolution> {
  let files: FileId[];
  let query: DeclarationQuery;
  if (target.kind === "output" || target.kind === "input") {
    const selection = target.kind === "output" ? target.selection : undefined;
    const called = await calledModuleFiles(index, file, target.module, selection);
    if (called.status !== "ok") return called;
    files = called.files;
    query = { kind: target.kind === "output" ? "output" : "variable", name: target.name };
  } else {
    files = terraformModuleFiles(index, file);
    query = target;
  }
  const match = await findDeclaration(index, files, query);
  return match.status === "ok" ? { status: "ok", def: match.def } : match;
}

/**
 * The files beside a declaration or one of its uses that the index cannot account for. Only their names are read.
 * Terraform JSON is never read as configuration. Unindexed HCL and values files can also belong to the declaring module.
 */
export async function unreadTerraformFiles(
  index: ProjectIndex,
  target: SymbolDef,
  references: readonly { file: FileId }[],
  isInput: boolean,
): Promise<string[]> {
  const owner = path.dirname(target.file);
  const ownerKey = fileIdentityKey(owner);
  const directories = new Map([[ownerKey, owner]]);
  for (const { file } of references) {
    const directory = path.dirname(file);
    directories.set(fileIdentityKey(directory), directory);
  }
  const unread = await Promise.all(
    Array.from(directories, async ([key, directory]) => {
      const files: string[] = [];
      const entries = await fs
        .readdir(directoryListingPath(directory), { withFileTypes: true })
        .catch((error: unknown) => {
          // A missing use already makes the preview unsafe. No other files remain beside it.
          if (isMissingPathError(error)) return [];
          throw error;
        });
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        if (/\.tf\.json$/iu.test(entry.name)) {
          if (!isTerraformIgnoredBasename(entry.name)) files.push(path.join(directory, entry.name));
          continue;
        }
        if (key !== ownerKey) continue;
        const language = supportForFileWithoutHeaderSample(entry.name)?.id;
        if (language !== TERRAFORM_SUPPORT.id && !(isInput && language === TERRAFORM_VALUES_DEF.id)) continue;
        const file = path.join(directory, entry.name);
        const indexed = index.byFile.has(fileIdentityKey(file));
        if (!indexed || supportForFileWithoutHeaderSample(file, index.languageExtensions)?.id !== language) {
          files.push(file);
        }
      }
      return files;
    }),
  );
  return unread.flat().sort(compareStrings);
}

/** The Terraform declaration that an indexed definition names, if any. */
export async function terraformDeclarationForDefinition(
  index: ProjectIndex,
  def: SymbolDef,
): Promise<TerraformDeclaration | undefined> {
  const facts = await terraformFactsForFile(index, def.file);
  return facts?.declarations.find(
    (declaration) => declaration.name === def.localName && declaration.range.start.index === def.range.start.index,
  );
}

/**
 * Declarations in the same module that renaming `def` to `newName` would collide with. Terraform
 * keeps one namespace per declaration kind (and per type for resources and data sources), so only
 * a same-kind declaration with that name conflicts.
 */
export async function terraformRenameCollisions(
  index: ProjectIndex,
  def: SymbolDef,
  newName: string,
): Promise<SymbolDef[]> {
  if (!isTerraformFile(index, def.file)) return [];
  const declaration = await terraformDeclarationForDefinition(index, def);
  if (!declaration) return [];
  const query: DeclarationQuery = {
    kind: declaration.kind,
    ...(declaration.type === undefined ? {} : { type: declaration.type }),
    name: newName,
  };
  const { matches } = await matchingDeclarations(index, terraformModuleFiles(index, def.file), query);
  return indexedDefinitions(index, matches);
}

/**
 * Reference sites to a data source `def` that a `check` block would capture after renaming it to
 * `newName`: the check declares its own `data "<type>" "<newName>"`, which wins inside the check.
 */
export async function terraformScopedDataCaptures(
  index: ProjectIndex,
  def: SymbolDef,
  newName: string,
  references: ReadonlyArray<{ file: FileId; range: Range }>,
): Promise<Array<{ file: FileId; range: Range }>> {
  if (!isTerraformFile(index, def.file)) return [];
  const declaration = await terraformDeclarationForDefinition(index, def);
  if (declaration?.kind !== "data") return [];
  const address = `${declaration.type}.${newName}`;
  const captured: Array<{ file: FileId; range: Range }> = [];
  for (const reference of references) {
    const facts = await terraformFactsForFile(index, reference.file);
    const start = reference.range.start.index ?? 0;
    const inCapturingCheck = facts?.checkScopes.some(
      (scope) =>
        (scope.range.start.index ?? 0) <= start &&
        start < (scope.range.end.index ?? 0) &&
        scope.dataSources.includes(address),
    );
    if (inCapturingCheck) captured.push(reference);
  }
  return captured;
}

/**
 * The addresses of a resource or a module call before and after a rename. Terraform keeps what it
 * created under this address, so it replaces everything there when the address changes.
 */
export function terraformAddressChange(
  declaration: TerraformDeclaration | undefined,
  newName: string,
): { kind: "resource" | "module"; from: string; to: string } | undefined {
  if (declaration?.kind !== "resource" && declaration?.kind !== "module") return undefined;
  if (declaration.name === newName) return undefined;
  const type = declaration.kind === "module" ? "module" : declaration.type;
  return { kind: declaration.kind, from: `${type}.${declaration.name}`, to: `${type}.${newName}` };
}

/** Input variable names Terraform reserves because module calls use them as meta-arguments. */
const RESERVED_INPUT_NAMES = new Set([
  "source",
  "version",
  "provider",
  "providers",
  "count",
  "for_each",
  "lifecycle",
  "depends_on",
  "locals",
]);

/** True when renaming `def` to `newName` would give an input variable a reserved name. */
export async function isTerraformReservedRename(
  index: ProjectIndex,
  def: SymbolDef,
  newName: string,
): Promise<boolean> {
  if (!RESERVED_INPUT_NAMES.has(newName) || !isTerraformFile(index, def.file)) return false;
  return (await terraformDeclarationForDefinition(index, def))?.kind === "variable";
}

/**
 * Files outside the declaring module that can reference a declaration: every file of each module
 * that calls the declaring directory through a local source. Call arguments name input variables,
 * and `module.<name>.<output>` can appear in any file of the calling module. `addressFiles` lists
 * every file that holds a module resource address, which can name nested calls at any depth.
 * `unavailable` lists files whose facts could not be loaded, so what they name is unknown.
 */
export async function terraformModuleCallerFiles(
  index: ProjectIndex,
  def: SymbolDef,
): Promise<{ files: FileId[]; addressFiles: FileId[]; unavailable: FileId[] }> {
  const directoryKey = fileIdentityKey(path.dirname(def.file));
  const callers = new Map<string, FileId>();
  const addressFiles: FileId[] = [];
  const unavailable: FileId[] = [];
  for (const file of indexedTerraformFiles(index)) {
    const facts = await terraformFactsForFile(index, file);
    if (!facts) {
      unavailable.push(file);
      continue;
    }
    if (facts.moduleObjectUses.some((use) => use.addressChain)) addressFiles.push(file);
    const callsDirectory = facts.declarations.some((declaration) => {
      if (declaration.kind !== "module" || declaration.source === undefined) return false;
      const directory = terraformLocalModuleDirectory(file, declaration.source);
      return directory !== null && fileIdentityKey(directory) === directoryKey;
    });
    if (!callsDirectory) continue;
    for (const peer of terraformModuleFiles(index, file)) callers.set(fileIdentityKey(peer), peer);
  }
  return { files: [...callers.values()], addressFiles, unavailable };
}

/**
 * True when a module resource address written in `file` may name `def`: a nested module call in
 * its chain, or a resource or data source of the last called module. Each chain segment resolves
 * in the module the previous segment calls; an unproven segment may name anything.
 */
export async function terraformAddressMayName(
  index: ProjectIndex,
  file: FileId,
  chain: readonly string[],
  def: SymbolDef,
  kind: TerraformDeclarationKind | undefined,
): Promise<boolean> {
  let from: FileId | undefined = file;
  for (const [position, moduleName] of chain.entries()) {
    if (!from) return false;
    const called = await calledModuleDirectory(index, from, moduleName);
    if (called.status !== "ok") return called.unproven === true;
    const nextModule = chain[position + 1];
    if (nextModule === undefined) {
      return (kind === "resource" || kind === "data") && isModuleDirectoryOf(called.directory, def);
    }
    if (kind === "module" && nextModule === def.localName && isModuleDirectoryOf(called.directory, def)) return true;
    from = indexedTerraformFileInDirectory(index, called.directory);
  }
  return false;
}
