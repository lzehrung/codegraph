import type { IndexLanguagePolicy, ScopeManifestGroup } from "../language-hook-types.js";
import { phpDeclarations, phpPublicSurface } from "./php-index.js";
import { phpModule } from "./php-preparation-index.js";
import { rubyDeclarations } from "./ruby-export-index.js";
import { sqlModule } from "./sql-index.js";
import { swiftDeclarations } from "./swift-index.js";

const NO_POLICY: IndexLanguagePolicy = {};
const POLICIES: Readonly<Record<string, IndexLanguagePolicy>> = {
  php: { module: phpModule, declarations: phpDeclarations, publicSurface: phpPublicSurface },
  ruby: { declarations: rubyDeclarations },
  sql: { module: sqlModule },
  swift: { declarations: swiftDeclarations },
};

export function indexLanguagePolicyFor(languageId: string): IndexLanguagePolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}

/** Each distinct group of every language's `module.scopeManifests`. */
export const SCOPE_MANIFEST_GROUPS: readonly ScopeManifestGroup[] = [
  ...new Set(Object.values(POLICIES).flatMap((policy) => policy.module?.scopeManifests ?? [])),
];
