import path from "node:path";
import { type ProjectIndex } from "../indexer/types.js";
import { RUBY_TEMPLATE_EXTENSIONS } from "../languages/definitions/ruby-template.js";
import type { FileId } from "../types.js";
import { normalizePath, toProjectRelativePath } from "../util/paths.js";

const DEFAULT_TEST_PATTERNS: readonly RegExp[] = [
  /(^|\/)__tests__(\/|$)/i,
  /(^|\/)test(s)?(\/|$)/i,
  /(^|\/)spec(s)?(\/|$)/i,
  /\.(test|spec)\.[^./]+$/i,
  /(^|\/)[^/]*[-_.](test|spec)\.[^./]+$/i,
];

export function compileTestPatterns(
  patterns: string[] | undefined,
  onInvalidPattern?: (pattern: string, error: Error) => void,
): RegExp[] {
  const out = [...DEFAULT_TEST_PATTERNS];
  for (const pattern of patterns ?? []) {
    try {
      out.push(new RegExp(pattern));
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      onInvalidPattern?.(pattern, normalized);
    }
  }
  return out;
}

/** A template in a folder of tests is what a test reads, and none itself unless the project says so. */
export function isTestFilePath(file: FileId, patterns: RegExp[]): boolean {
  const normalized = file.replace(/\\/g, "/");
  const isTemplate = RUBY_TEMPLATE_EXTENSIONS.includes(path.posix.extname(normalized).toLowerCase());
  const own = isTemplate ? patterns.filter((pattern) => !DEFAULT_TEST_PATTERNS.includes(pattern)) : patterns;
  return own.some((pattern) => pattern.test(normalized));
}

function inferCommonProjectRoot(files: readonly FileId[]): string | null {
  const directories = Array.from(files, (file) => path.posix.dirname(normalizePath(file)));
  if (!directories.length) {
    return null;
  }

  const segmentLists = directories.map((directory) => directory.split("/"));
  const sharedSegments: string[] = [];
  const firstSegments = segmentLists[0] ?? [];

  for (let i = 0; i < firstSegments.length; i += 1) {
    const segment = firstSegments[i];
    if (!segment || !segmentLists.every((parts) => parts[i] === segment)) {
      break;
    }
    sharedSegments.push(segment);
  }

  if (!sharedSegments.length) {
    return null;
  }
  return sharedSegments.join("/");
}

function inferIndexProjectRoot(index: ProjectIndex, referenceFiles: readonly FileId[] = []): string | null {
  const projectRoot = index.projectRoot ?? index.projectFiles?.find((entry) => entry.projectRoot)?.projectRoot;
  if (projectRoot) {
    return normalizePath(projectRoot);
  }

  return inferCommonProjectRoot([...Array.from(index.byFile.values(), (module) => module.file), ...referenceFiles]);
}

export function createIndexTestFileMatcher(
  index: ProjectIndex,
  patterns: RegExp[],
  projectRootOverride?: string,
  referenceFiles: readonly FileId[] = [],
): (file: FileId) => boolean {
  const projectRoot = projectRootOverride
    ? normalizePath(projectRootOverride)
    : inferIndexProjectRoot(index, referenceFiles);

  return (file: FileId): boolean => {
    const normalized = normalizePath(file);
    const relativePath = projectRoot ? toProjectRelativePath(projectRoot, normalized) : null;
    return isTestFilePath(relativePath ?? normalized, patterns);
  };
}
