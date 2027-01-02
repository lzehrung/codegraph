/** Files without an ending that PHP runs, as their first line says: `#!/usr/bin/env php`. */
import fs from "node:fs";
import path from "node:path";
import { engineChoice } from "../engine/choice.js";
import { fileIdentityKey } from "../util/paths.js";

/** The longest first line that is looked at. */
const HEAD_BYTES = 128;
const PHP_LINE = /^#![^\n]*\bphp[\d.]*(?:\s|$)/;

/** What the first line said when a listing or a build last looked at it. */
const known = new Map<string, boolean>();

/** Whether only the text can tell the language. Nobody asks before the Rust rules for PHP do. */
export function mayBePhpScript(file: string): boolean {
  return !path.basename(file).includes(".") && path.isAbsolute(file) && engineChoice().trials.has("php");
}

/**
 * Reads the first line again. Each listing of a project and each build of a list of files does so once for a file, so that
 * an edit of the line counts from then on.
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
  return engineChoice().trials.has("php") ? ["**/!(*.*)"] : [];
}
