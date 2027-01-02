import type { LanguageExtensionMap } from "../../languages.js";
import type { WorkspaceConfig } from "../workspace.js";
import type { BuildReport } from "../../indexer/types.js";
import type { ParsedFileContext } from "../../indexer/parse-context.js";
import type { MatchPathFn } from "./tsconfig.js";
import type { ModuleSpecifierExportCondition, ModuleSpecifierResolutionKind } from "../specifiers.js";

export type SpecifierTargetMetadata = {
  projectRoot: string;
  matchPath?: MatchPathFn;
  workspaceConfig?: WorkspaceConfig;
  resolveNodeModules?: boolean;
  resolutionHints?: string[];
  phpImportType?: "class" | "function" | "const";
  resolutionKind?: ModuleSpecifierResolutionKind;
  exportCondition?: ModuleSpecifierExportCondition;
  languageExtensions?: LanguageExtensionMap;
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>;
  report?: BuildReport;
  /** The specifier as written, where `specifier` is not: the name of an external target. */
  rawSpecifier?: string;
  resolutionExtensions?: readonly string[];
};

export type SpecifierTargets = {
  /** Every first-party file this specifier names. Empty when external. */
  files: string[];
  /** Name for an external edge or binding. Unused when `files` is non-empty. */
  externalName: string;
};
