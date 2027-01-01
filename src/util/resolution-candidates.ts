import path from "node:path";
import { supportById } from "../languages.js";
import type { ModuleSpecifierResolutionKind } from "./specifiers.js";

export const STYLESHEET_RESOLUTION_EXTENSIONS = [".css", ".scss", ".less"] as const;

export const NON_IMPORTABLE_SOURCE_EXTENSIONS = new Set([".pyw", ".rbw", ".rake", ".gemspec"]);

export function getImportableLanguageExtensions(languageId: string): string[] {
  const matchExts = supportById(languageId)?.matchExts ?? [];
  return matchExts.filter((ext) => ext.startsWith(".") && !NON_IMPORTABLE_SOURCE_EXTENSIONS.has(ext));
}

export function getImportableLanguageGlobs(languageId: string): string[] {
  return getImportableLanguageExtensions(languageId).map((ext) => `**/*${ext}`);
}

export function fileHasImportableLanguageExtension(filePath: string, languageId: string): boolean {
  const lowerPath = filePath.toLowerCase().replace(/\\/g, "/");
  return getImportableLanguageExtensions(languageId).some((ext) => lowerPath.endsWith(ext));
}

const JS_RESOLUTION_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".js",
  ".jsx",
  ".mts",
  ".d.mts",
  ".cts",
  ".d.cts",
  ".mjs",
  ".cjs",
  ".json",
  ...STYLESHEET_RESOLUTION_EXTENSIONS,
] as const;

const WEB_COMPONENT_RESOLUTION_EXTENSIONS = [".html", ".vue", ".svelte"] as const;

export const DEFAULT_RESOLUTION_EXTENSIONS = [
  ...JS_RESOLUTION_EXTENSIONS,
  ".php",
  ".phtml",
  ".php4",
  ".php8",
  ...WEB_COMPONENT_RESOLUTION_EXTENSIONS,
  ".go",
  ".java",
  ".cs",
  ".csx",
  ".rb",
  ".rs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".c++",
  ".hpp",
  ".hh",
  ".hxx",
  ".ipp",
  ".tpp",
  ".inl",
  ".kt",
  ".kts",
  ".ktm",
  ".swift",
] as const;

const JS_SOURCE_EXTENSIONS = [...JS_RESOLUTION_EXTENSIONS, ...WEB_COMPONENT_RESOLUTION_EXTENSIONS];
const SOURCE_RESOLUTION_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  js: JS_SOURCE_EXTENSIONS,
  ts: JS_SOURCE_EXTENSIONS,
  tsx: JS_SOURCE_EXTENSIONS,
  vue: JS_SOURCE_EXTENSIONS,
  svelte: JS_SOURCE_EXTENSIONS,
  mdx: JS_SOURCE_EXTENSIONS,
  astro: [...JS_SOURCE_EXTENSIONS, ".astro"],
  go: getImportableLanguageExtensions("go"),
  php: getImportableLanguageExtensions("php"),
  ruby: getImportableLanguageExtensions("ruby"),
  swift: getImportableLanguageExtensions("swift"),
};

/** Suffixes for source guesses only; an explicit suffix retains the resolver's original behavior. */
export function sourceResolutionExtensions(
  languageId: string,
  specifier: string,
  kind?: ModuleSpecifierResolutionKind,
): readonly string[] | undefined {
  if (kind === "stylesheet") return STYLESHEET_RESOLUTION_EXTENSIONS;
  if (kind === "document") return undefined;
  const extensions = SOURCE_RESOLUTION_EXTENSIONS[languageId];
  if (!extensions || stripKnownResolutionExtension(specifier) !== specifier) return undefined;
  return extensions;
}

const EXPLICIT_SPECIFIER_EXTENSION_FAMILIES: Record<string, readonly string[]> = {
  ".ts": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".tsx": [".tsx", ".jsx", ".ts", ".d.ts", ".js"],
  ".js": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx", ".ts", ".d.ts", ".js"],
  ".mts": [".mts", ".d.mts", ".mjs"],
  ".mjs": [".mts", ".d.mts", ".mjs"],
  ".cts": [".cts", ".d.cts", ".cjs"],
  ".cjs": [".cts", ".d.cts", ".cjs"],
};

const DEFAULT_RESOLUTION_EXTENSION_LIST: readonly string[] = Array.from(new Set(DEFAULT_RESOLUTION_EXTENSIONS));

/** The distinct extensions to try. The default list is shared, so callers must not change what they get back. */
export function getResolutionExtensions(resolutionExtensions?: readonly string[]): readonly string[] {
  if (resolutionExtensions === undefined) return DEFAULT_RESOLUTION_EXTENSION_LIST;
  return Array.from(new Set(resolutionExtensions));
}

/**
 * Removes a final source extension only when the resolver treats it as explicit.
 * Dotted literal stems such as `statement.model` remain intact for suffix probing.
 */
export function stripKnownResolutionExtension(
  value: string,
  resolutionExtensions: readonly string[] = DEFAULT_RESOLUTION_EXTENSIONS,
): string {
  const extension = path.extname(value).toLowerCase();
  if (!extension) return value;
  const isKnownExtension =
    resolutionExtensions.includes(extension) || Object.hasOwn(EXPLICIT_SPECIFIER_EXTENSION_FAMILIES, extension);
  if (!isKnownExtension) return value;
  return value.slice(0, -extension.length);
}

/**
 * The file name stem a directory specifier resolves to: `lib` reads `lib/index.ts`, `lib/index.js`, and
 * `lib/_index.scss`. The resolver probes it, and the incremental planner reads it from the added file's side.
 */
export const DIRECTORY_INDEX_STEM = "index";

/**
 * The candidates {@link listResolutionCandidates} lists, one at a time, so a probe that stops at the first hit
 * builds only the candidates it reads. The order and the removal of repeats are the same.
 */
export function* iterateResolutionCandidates(
  base: string,
  resolutionExtensions?: readonly string[],
): Generator<string, void> {
  const extensions = getResolutionExtensions(resolutionExtensions);
  const baseWithoutExt = stripKnownResolutionExtension(base, extensions);
  if (baseWithoutExt === base) {
    const seen = new Set<string>([base]);
    yield base;
    for (const extension of extensions) {
      const candidate = `${base}${extension}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      yield candidate;
    }
    for (const extension of extensions) {
      const candidate = path.join(base, `${DIRECTORY_INDEX_STEM}${extension}`);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      yield candidate;
    }
    return;
  }

  const baseExt = path.extname(base).toLowerCase();
  const compatibleExtensions = EXPLICIT_SPECIFIER_EXTENSION_FAMILIES[baseExt] ?? [baseExt];
  const candidates = compatibleExtensions
    .filter((extension) => extension === baseExt || extensions.includes(extension))
    .map((extension) => `${baseWithoutExt}${extension}`);
  yield* candidates.length ? new Set(candidates) : [base];
}

export function listResolutionCandidates(base: string, resolutionExtensions?: readonly string[]): string[] {
  return Array.from(iterateResolutionCandidates(base, resolutionExtensions));
}
