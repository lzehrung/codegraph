/** Files without an ending that PHP runs, as their first line says: `#!/usr/bin/env php`. */
import fs from "node:fs";
import path from "node:path";
import { engineChoice } from "../engine/choice.js";
import { fileIdentityKey } from "../util/paths.js";
import { DEFAULT_PROJECT_MANIFESTS } from "../util/repository-anchor.js";

/** The longest first line that is looked at. */
const HEAD_BYTES = 128;
const PHP_LINE = /^#![^\n]*\bphp[\d.]*(?:\s|$)/;

/** What the first line said when a listing or a build last looked at it. */
const known = new Map<string, boolean>();

/** What shows that a project has PHP: a file with an ending of PHP, or the manifest of a package. */
const PHP_SOURCE = /(?:\.(?:php\d?|phtml)|(?:^|[\\/])composer\.json)$/i;

/** Whether files without an ending are worth a look. Most projects have some, such as `LICENSE`, and no PHP. */
export function showsPhp(files: Iterable<string>): boolean {
  for (const file of files) if (PHP_SOURCE.test(file)) return true;
  return false;
}

/** Whether only the text can tell the language, unlike that of a `Makefile`. The older rules never read such a file. */
export function mayBePhpScript(file: string): boolean {
  const name = path.basename(file);
  const isNamed = name.includes(".") || DEFAULT_PROJECT_MANIFESTS.includes(name);
  return !isNamed && path.isAbsolute(file) && engineChoice().isRust;
}

/**
 * Reads the first line again. Each listing of a project and each build of a list of files does so once for a file, so that
 * an edit of the line counts from then on. Nobody may ask for a file before it is known to stand inside of the project.
 */
export function readPhpScript(file: string): boolean {
  if (!mayBePhpScript(file)) return false;
  const isScript = startsWithPhpLine(file);
  known.set(fileIdentityKey(file), isScript);
  return isScript;
}

/** What the last listing or build found out about the file. */
export function isPhpScript(file: string): boolean {
  return mayBePhpScript(file) && (known.get(fileIdentityKey(file)) ?? readPhpScript(file));
}

function startsWithPhpLine(file: string): boolean {
  let handle: number | undefined;
  try {
    // A pipe or a device would wait for somebody who writes.
    if (!fs.statSync(file).isFile()) return false;
    handle = fs.openSync(file, "r");
    const head = Buffer.alloc(HEAD_BYTES);
    return PHP_LINE.test(head.toString("latin1", 0, fs.readSync(handle, head)));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** What a scan of the file system has to list beside the usual patterns to find the scripts. */
export function phpScriptPatterns(): readonly string[] {
  return engineChoice().isRust ? ["**/!(*.*)"] : [];
}
