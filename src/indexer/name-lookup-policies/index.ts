/**
 * Per-language additions to the shared bare-name lookup order in `../name-resolution.ts`.
 * New lookup rules belong in a policy here, never in a consumer (go-to-definition, references,
 * or the detailed graph), so every consumer answers the same way.
 */
import type { NameLookupPolicy } from "../name-resolution-types.js";
import { cLookupPolicy, cppLookupPolicy } from "./c-family.js";
import { swiftLookupPolicy } from "./implicit-self.js";
import { phpLookupPolicy } from "./php.js";
import { rubyLookupPolicy } from "./ruby.js";
import { importNamePolicyFor } from "./imports.js";
import { cReferenceHooks, cppReferenceHooks } from "./c-family-references.js";
import { phpReferenceHooks } from "./php-references.js";
import { rubyReferenceHooks } from "./ruby-references.js";
import { scssReferenceHooks } from "./scss-references.js";
import { swiftGraphImportHooks, swiftReferenceHooks } from "./swift-references.js";
import { cNamedImportStage } from "../name-import-stages/c-family.js";
import { namedImportStageFor } from "../name-import-stages/index.js";

const NO_POLICY: NameLookupPolicy = {};

const POLICIES: Readonly<Record<string, NameLookupPolicy>> = {
  c: {
    ...cLookupPolicy,
    imports: importNamePolicyFor("c"),
    namedImports: cNamedImportStage,
    references: cReferenceHooks,
  },
  cpp: { ...cppLookupPolicy, references: cppReferenceHooks },
  css: { imports: importNamePolicyFor("css") },
  less: { imports: importNamePolicyFor("less") },
  scss: { imports: importNamePolicyFor("scss"), references: scssReferenceHooks },
  php: { ...phpLookupPolicy, references: phpReferenceHooks },
  ruby: { ...rubyLookupPolicy, imports: importNamePolicyFor("ruby"), references: rubyReferenceHooks },
  swift: {
    ...swiftLookupPolicy,
    imports: { ...swiftLookupPolicy.imports, ...swiftGraphImportHooks },
    namedImports: namedImportStageFor("swift"),
    references: swiftReferenceHooks,
  },
};

export function nameLookupPolicyFor(languageId: string): NameLookupPolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}
