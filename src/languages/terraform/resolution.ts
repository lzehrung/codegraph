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
import type { FileId } from "../../types.js";
import { directoryListingPath, isMissingPathError } from "../../util/errors.js";
import { fileIdentityKey } from "../../util/paths.js";
import { extractTerraformFacts, type TerraformDeclaration, type TerraformFileFacts } from "./syntax.js";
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
