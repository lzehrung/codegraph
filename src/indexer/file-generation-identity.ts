import { createHash } from "node:crypto";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { fileIdentityKey } from "../util/paths.js";
import { withCsharpGlobalUsings } from "./csharp-global-usings.js";
import type { ExportEntry, ImportBinding, ModuleIndex, ProjectIndex } from "./types.js";

/**
 * What a derived view of one file reads: its syntax alone; its syntax and the module view a scope index binds; or, for
 * a detailed graph unit that reads another file's module, also the module's re-export targets.
 */
export type FileGenerationIdentityLevel = "syntax" | "module" | "graph";

const importDigests = new WeakMap<readonly ImportBinding[], string>();
const reexportDigests = new WeakMap<readonly ExportEntry[], string>();

/**
 * The module view that a scope index of `file` binds: the indexed module's imports after star expansion, plus the C#
 * global-using view (`withCsharpGlobalUsings`). Undefined when `index` has no module for the file.
 */
export function scopeModuleView(index: ProjectIndex, file: string): ModuleIndex | undefined {
  const mod = index.byFile.get(fileIdentityKey(file));
  return mod ? withCsharpGlobalUsings(index, mod) : undefined;
}

function importsDigest(imports: readonly ImportBinding[]): string {
  let digest = importDigests.get(imports);
  if (digest === undefined) {
    digest = createHash("sha256").update(JSON.stringify(imports)).digest("base64");
    importDigests.set(imports, digest);
  }
  return digest;
}

/** The export entries that read other files (re-export and `export *` targets); local exports are facts of content. */
function reexportsDigest(exports: readonly ExportEntry[]): string {
  let digest = reexportDigests.get(exports);
  if (digest === undefined) {
    const hash = createHash("sha256");
    for (const entry of exports) if (entry.type !== "local") hash.update(JSON.stringify(entry)).update("\n");
    digest = hash.digest("base64");
    reexportDigests.set(exports, digest);
  }
  return digest;
}

/**
 * The identity of one indexed file's derived query views (parsed tree, scope index) in an index generation. A later
 * generation may reuse a view of the file only while this value is unchanged. Undefined when `index` has no module or
 * content signature for the file, or, at `module` level, when its module extraction degraded.
 *
 * Inputs, all read from `index`:
 * - `syntax`: the module's path spelling, which callable identities embed and a case-only rename changes; the language
 *   that its extension selects through `index.languageExtensions`; and the manifest content signature: the Git blob
 *   (`gitSig`), else `cacheSig` (a content hash when one was computed), else the `mtime:size` `sig`. The Git blob comes
 *   first because an index that a no-change build restores from its snapshot records no `cacheSig`. A module's locals
 *   and parse error ranges are facts of that content, so these inputs cover them too.
 * - `module`: the `syntax` inputs plus the imports of `scopeModuleView`, which read other files: resolved targets,
 *   names bound by star expansion, and C# global usings and their project. A `parserDegraded` module has none, since
 *   its locals are not a complete fact of its content.
 * - `graph`: the `module` inputs plus the module's re-export and `export *` entries, whose targets were resolved
 *   against other files. Every other module fact is a fact of the file's own content.
 */
export function fileGenerationIdentity(
  index: ProjectIndex,
  file: string,
  level: FileGenerationIdentityLevel,
): string | undefined {
  const mod = index.byFile.get(fileIdentityKey(file));
  if (!mod) return undefined;
  const signature = index.manifestEntries?.get(mod.file);
  if (!signature) return undefined;
  const language = supportForFileWithoutHeaderSample(mod.file, index.languageExtensions)?.id ?? "";
  const syntax = `${mod.file}\0${language}\0${signature.gitSig ?? signature.cacheSig ?? signature.sig}`;
  if (level === "syntax") return syntax;
  if (mod.parserDegraded) return undefined;
  const moduleIdentity = `${syntax}\0${importsDigest(withCsharpGlobalUsings(index, mod).imports)}`;
  if (level === "module") return moduleIdentity;
  return `${moduleIdentity}\0${reexportsDigest(mod.exports)}`;
}
