/** The files of a project that can stand behind a name in an import, for a text that has no index. */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ContentSignature } from "../indexer/parsed-cache.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { dependencyFamilyOfLanguage } from "../languages/families.js";
import { mapLimit } from "../util/concurrency.js";
import { normalizePath } from "../util/paths.js";
import { listProjectFiles } from "../util/project-files.js";
import { keptFamilies } from "../util/resolution/kept-families.js";
import type { EngineHistory } from "./view.js";

const READ_CONCURRENCY = 32;

export type LanguageFamily = {
  /** The language ids of the files, by path. */
  languages: ReadonlyMap<string, string>;
  /** The content of each file when the family was read. */
  signatures: ReadonlyMap<string, ContentSignature>;
  /** The same as texts, until the engine has them. */
  texts: Map<string, string>;
  /** What the engine made of it, for the next text. */
  history: EngineHistory;
};

export const signatureOfText = (text: string): ContentSignature => ({
  contentHash: createHash("sha1").update(text).digest("hex"),
});

/**
 * All files of a project whose language can name what the other declares. As with everything that an import leads to,
 * an edit of them shows after `clearImportResolutionCaches`.
 */
export async function familyAround(projectRoot: string, language: string): Promise<LanguageFamily> {
  const family = dependencyFamilyOfLanguage(language);
  const key = `${path.resolve(projectRoot)}\0${family}`;
  const kept = keptFamilies.get(key)?.deref();
  if (kept) return kept as LanguageFamily;
  const languages = new Map<string, string>();
  for (const listed of await listProjectFiles(projectRoot)) {
    const id = supportForFileWithoutHeaderSample(listed)?.id;
    if (id && dependencyFamilyOfLanguage(id) === family) languages.set(normalizePath(listed), id);
  }
  const signatures = new Map<string, ContentSignature>();
  const texts = new Map<string, string>();
  await mapLimit([...languages.keys()], READ_CONCURRENCY, async (file) => {
    const text = await fsp.readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) return;
    signatures.set(file, signatureOfText(text));
    texts.set(file, text);
  });
  const read: LanguageFamily = { languages, signatures, texts, history: { newest: undefined } };
  keptFamilies.set(key, new WeakRef(read));
  return read;
}
