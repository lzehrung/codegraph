import type { IndexLanguagePolicy, ScopeManifestGroup } from "../language-hook-types.js";
import { cDeclarations, cFamilyModule } from "./c-family-index.js";
import { cppDeclarations } from "./cpp-export-index.js";
import { cppModule, cppPublicSurface } from "./cpp-index.js";
import { csharpDeclarations, csharpProjectFacts, csharpPublicSurface } from "./csharp-index.js";
import { javaDeclarations, kotlinDeclarations } from "./jvm-declaration-index.js";
import { javaModule, kotlinModule } from "./jvm-index.js";
import { kotlinPublicSurface } from "./kotlin-index.js";
import { phpDeclarations, phpPublicSurface } from "./php-index.js";
import { phpModule } from "./php-preparation-index.js";
import { rubyDeclarations } from "./ruby-export-index.js";
import { rustDeclarations, rustModule, rustPublicSurface } from "./rust-index.js";
import { sqlModule } from "./sql-index.js";
import { swiftDeclarations } from "./swift-index.js";
import { zigVariableDeclarationName } from "../../languages/definitions/zig.js";

const NO_POLICY: IndexLanguagePolicy = {};
const POLICIES: Readonly<Record<string, IndexLanguagePolicy>> = {
  c: { module: cFamilyModule, declarations: cDeclarations },
  cpp: { module: cppModule, declarations: cppDeclarations, publicSurface: cppPublicSurface },
  csharp: {
    module: { projectFacts: csharpProjectFacts },
    declarations: csharpDeclarations,
    publicSurface: csharpPublicSurface,
  },
  java: { module: javaModule, declarations: javaDeclarations },
  kotlin: {
    module: kotlinModule,
    declarations: kotlinDeclarations,
    publicSurface: kotlinPublicSurface,
  },
  php: { module: phpModule, declarations: phpDeclarations, publicSurface: phpPublicSurface },
  ruby: { declarations: rubyDeclarations },
  rust: { module: rustModule, declarations: rustDeclarations, publicSurface: rustPublicSurface },
  sql: { module: sqlModule },
  swift: { declarations: swiftDeclarations },
  zig: { declarations: { acceptCandidateName: zigVariableDeclarationName } },
};

export function indexLanguagePolicyFor(languageId: string): IndexLanguagePolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}

/** Each distinct group of every language's `module.scopeManifests`. */
export const SCOPE_MANIFEST_GROUPS: readonly ScopeManifestGroup[] = [
  ...new Set(Object.values(POLICIES).flatMap((policy) => policy.module?.scopeManifests ?? [])),
];
