import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ParsedCodegraphConfig } from "./config-schema.js";
import { isLiteralLanguageExtension, isRemappableLanguageExtension, normalizeLanguageExtensions } from "./languages.js";
import type { LanguageExtensionMap } from "./languages.js";
import type { GraphBuildOptions } from "./graphs/types.js";
import { normalizeResolutionHints } from "./util/paths.js";
import { errorMessage } from "./util/errors.js";
import type { ProjectFileDiscoveryOptions } from "./util/project-files/definitions.js";

export const CODEGRAPH_CONFIG_FILE = "codegraph.config.json";

export type CodegraphConfig = {
  cache?: {
    location: string;
  };
  discovery?: ProjectFileDiscoveryOptions;
  languages?: {
    extensions?: LanguageExtensionMap;
  };
  graph?: {
    resolutionHints?: string[];
  };
};

function uniq(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim().replace(/\\/g, "/")).filter(Boolean)));
}

function normalizeDiscoveryRoot(root: string | undefined): string | undefined {
  const normalized = root?.trim().replace(/\\/g, "/");
  return normalized ? normalized : undefined;
}

export function hasDiscoveryOptions(discovery: ProjectFileDiscoveryOptions): boolean {
  return Boolean(
    discovery.includeGlobs?.length ||
    discovery.ignoreGlobs?.length ||
    discovery.useGitignore !== undefined ||
    normalizeDiscoveryRoot(discovery.globRoot) ||
    normalizeDiscoveryRoot(discovery.gitignoreRoot) ||
    discovery.logLevel,
  );
}

export function mergeDiscoveryOptions(
  base: ProjectFileDiscoveryOptions | undefined,
  override: ProjectFileDiscoveryOptions | undefined,
): ProjectFileDiscoveryOptions {
  const includeGlobs = uniq([...(base?.includeGlobs ?? []), ...(override?.includeGlobs ?? [])]);
  const ignoreGlobs = uniq([...(base?.ignoreGlobs ?? []), ...(override?.ignoreGlobs ?? [])]);
  const useGitignore = override?.useGitignore ?? base?.useGitignore;
  const globRoot = normalizeDiscoveryRoot(override?.globRoot) ?? normalizeDiscoveryRoot(base?.globRoot);
  const gitignoreRoot = normalizeDiscoveryRoot(override?.gitignoreRoot) ?? normalizeDiscoveryRoot(base?.gitignoreRoot);
  const logLevel = override?.logLevel ?? base?.logLevel;
  return {
    ...(includeGlobs.length ? { includeGlobs } : {}),
    ...(ignoreGlobs.length ? { ignoreGlobs } : {}),
    ...(useGitignore !== undefined ? { useGitignore } : {}),
    ...(globRoot !== undefined ? { globRoot } : {}),
    ...(gitignoreRoot !== undefined ? { gitignoreRoot } : {}),
    ...(logLevel !== undefined ? { logLevel } : {}),
  };
}
export function mergeGraphOptions(
  base: CodegraphConfig["graph"] | undefined,
  override: GraphBuildOptions | undefined,
): GraphBuildOptions {
  const resolutionHints = normalizeResolutionHints([
    ...(base?.resolutionHints ?? []),
    ...(override?.resolutionHints ?? []),
  ]);
  return {
    ...override,
    ...(resolutionHints.length ? { resolutionHints } : {}),
  };
}

function normalizeDiscoveryConfig(
  discovery: ParsedCodegraphConfig["discovery"],
): ProjectFileDiscoveryOptions | undefined {
  if (!discovery) return undefined;
  const normalized: ProjectFileDiscoveryOptions = {
    ...(discovery.includeGlobs !== undefined ? { includeGlobs: discovery.includeGlobs } : {}),
    ...(discovery.ignoreGlobs !== undefined ? { ignoreGlobs: discovery.ignoreGlobs } : {}),
    ...(discovery.useGitignore !== undefined ? { useGitignore: discovery.useGitignore } : {}),
  };
  return hasDiscoveryOptions(normalized) ? normalized : undefined;
}

function normalizeConfigLanguageExtensions(
  extensions: Record<string, string> | undefined,
): LanguageExtensionMap | undefined {
  if (!extensions) return undefined;
  for (const [rawKey, rawLanguageId] of Object.entries(extensions)) {
    const key = rawKey.trim().toLowerCase();
    const languageId = rawLanguageId.trim().toLowerCase();
    if (!key.startsWith(".")) {
      throw new Error(`Invalid ${CODEGRAPH_CONFIG_FILE}: languages.extensions key "${rawKey}" must start with ".".`);
    }
    if (!isLiteralLanguageExtension(key)) {
      throw new Error(
        `Invalid ${CODEGRAPH_CONFIG_FILE}: languages.extensions key "${rawKey}" must be a literal suffix containing only letters, digits, ".", "_", "+", or "-".`,
      );
    }
    if (!isRemappableLanguageExtension(key)) {
      throw new Error(`Invalid ${CODEGRAPH_CONFIG_FILE}: languages.extensions key "${rawKey}" cannot be remapped.`);
    }
    if (!normalizeLanguageExtensions({ [key]: languageId })) {
      throw new Error(
        `Invalid ${CODEGRAPH_CONFIG_FILE}: languages.extensions["${rawKey}"] references unknown language "${languageId}".`,
      );
    }
  }
  return normalizeLanguageExtensions(extensions);
}

/** Parses the text of a config file. Most projects have none, so the schema library loads with the first one there is. */
async function parseConfigText(raw: string, label: string): Promise<ParsedCodegraphConfig> {
  const { parseCodegraphConfig } = await import("./config-schema.js");
  try {
    return parseCodegraphConfig(JSON.parse(raw));
  } catch (error) {
    throw new Error(`Invalid ${label}: ${errorMessage(error)}`);
  }
}

async function loadUserCacheLocation(): Promise<string | undefined> {
  const configRoot =
    process.platform === "win32"
      ? process.env.APPDATA?.trim() || path.join(os.homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  const configPath = path.join(configRoot, "codegraph", "config.json");
  let raw: string;
  try {
    raw = await fsp.readFile(configPath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new Error(`Invalid user codegraph config: ${errorMessage(error)}`);
  }
  return (await parseConfigText(raw, "user codegraph config")).cache?.location;
}

export async function loadCodegraphConfig(projectRoot: string): Promise<CodegraphConfig> {
  return await loadCodegraphConfigThrough(projectRoot, async (file) => await fsp.readFile(file, "utf8"));
}

/** `loadCodegraphConfig` with the project's file read by `readText`, for a caller that shares its reads. */
export async function loadCodegraphConfigThrough(
  projectRoot: string,
  readText: (file: string) => Promise<string>,
): Promise<CodegraphConfig> {
  const userCacheLocation = await loadUserCacheLocation();
  const configPath = path.join(projectRoot, CODEGRAPH_CONFIG_FILE);
  let raw: string;
  try {
    raw = await readText(configPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return userCacheLocation ? { cache: { location: userCacheLocation } } : {};
    }
    throw error;
  }
  const parsed = await parseConfigText(raw, CODEGRAPH_CONFIG_FILE);
  const languageExtensions = normalizeConfigLanguageExtensions(parsed.languages?.extensions);
  const discovery = normalizeDiscoveryConfig(parsed.discovery);
  const resolutionHints = normalizeResolutionHints(parsed.graph?.resolutionHints);
  const graph = resolutionHints.length ? { resolutionHints } : undefined;
  const cacheLocation = parsed.cache?.location ?? userCacheLocation;
  return {
    ...(cacheLocation ? { cache: { location: cacheLocation } } : {}),
    ...(discovery ? { discovery } : {}),
    ...(graph ? { graph } : {}),
    ...(languageExtensions ? { languages: { extensions: languageExtensions } } : {}),
  };
}
