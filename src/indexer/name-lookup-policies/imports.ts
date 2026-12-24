import type { ImportNameRules } from "../import-name-types.js";
import type { SymbolDef } from "../types.js";
import { resolvePythonSubmoduleExact } from "../../util/resolution/python.js";
import { goBuildTagPair, isGoPackageFunction, isGoPackageVariable } from "../go-build-tags.js";
import { fileIdentityKey } from "../../util/paths.js";
import { normalizePythonIdentifier } from "../../util/python-targets.js";
import {
  pythonChildMayBeReplaced,
  pythonLoadedChildMayBind,
  pythonStarAllowsName,
} from "../index-language-policies/python-index.js";
import { CSHARP_IMPORT_NAME_RULES } from "./csharp-imports.js";
import { JAVA_IMPORT_NAME_RULES, KOTLIN_IMPORT_NAME_RULES } from "./jvm-imports.js";
import { RUBY_IMPORT_NAME_RULES } from "./ruby-imports.js";

const NO_RULES: ImportNameRules = {};
const STYLESHEET_RULES: ImportNameRules = { starExpansion: { localFallback: "exports-only" } };
const TYPESCRIPT_IMPORT_RULES: ImportNameRules = {
  moduleLocals: { excludeMembers: true },
  starExpansion: { excludeMembers: true },
};

const RULES: Readonly<Record<string, ImportNameRules>> = {
  c: { includedAmbiguity: "continue" },
  csharp: CSHARP_IMPORT_NAME_RULES,
  css: STYLESHEET_RULES,
  go: {
    rejectAmbiguousUnitTypes: true,
    selectUnitExport(index, candidates, peers, complete) {
      if (!candidates.some(isGoPackageFunction)) {
        // Both variables stay valid targets, so only the choice between them follows the callables' file order.
        return candidates.every(isGoPackageVariable) ? goBuildTagPair(index, candidates)?.[0] : undefined;
      }
      // Concrete Go methods still have indexed symbols, but they cannot compete with package functions.
      const includesMethods = candidates.some((candidate) => candidate.callable?.kind === "instance-method");
      const packageCandidates = includesMethods
        ? candidates.filter((candidate) => candidate.callable?.kind !== "instance-method")
        : candidates;
      if (packageCandidates.length === 1) return packageCandidates[0];
      if (complete && packageCandidates.every(isGoPackageFunction)) {
        const pair = goBuildTagPair(index, packageCandidates);
        if (pair) {
          for (const file of peers) {
            if (index.byFile.get(fileIdentityKey(file))?.syntaxTreeUnavailableReason) return "ambiguous";
          }
          return pair[0];
        }
      }
      return "ambiguous";
    },
    moduleLocals: { excludeMembers: true },
    starExpansion: { excludeMembers: true },
  },
  less: STYLESHEET_RULES,
  scss: STYLESHEET_RULES,
  java: JAVA_IMPORT_NAME_RULES,
  kotlin: KOTLIN_IMPORT_NAME_RULES,
  ruby: RUBY_IMPORT_NAME_RULES,
  rust: {
    reexportSource: "exports-only",
    star: { excludeMembers: true },
    starExpansion: { excludeMembers: true },
  },
  python: {
    exportStars: "last-wins",
    submoduleMechanism: "python",
    resolveSubmodule: (file, name, module) =>
      pythonLoadedChildMayBind(module, normalizePythonIdentifier(name))
        ? undefined
        : resolvePythonSubmoduleExact(file, name),
    moduleLocals: { excludeMembers: true, explicitName: "__all__" },
    exportFallbackUnproven: pythonLoadedChildMayBind,
    childMayBeReplaced: pythonChildMayBeReplaced,
    starExpansion: { excludeFunctionScoped: true, excludeMembers: true, allowsName: pythonStarAllowsName },
  },
  ts: TYPESCRIPT_IMPORT_RULES,
  tsx: TYPESCRIPT_IMPORT_RULES,
};

/**
 * Whether a lookup of a module's names may fall back to one of its locals. A declaration inside a function, lambda or
 * comprehension is no name of its module, and neither is a class member where the language's policy says so.
 */
export function isModuleNameCandidate(local: SymbolDef, languageId: string | undefined): boolean {
  if (local.functionScoped) return false;
  return !(local.isMember && importNamePolicyFor(languageId).moduleLocals?.excludeMembers);
}

export function importNamePolicyFor(languageId: string | undefined): ImportNameRules {
  return languageId ? (RULES[languageId] ?? NO_RULES) : NO_RULES;
}
