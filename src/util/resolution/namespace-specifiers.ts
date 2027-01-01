import { getImportableLanguageExtensions } from "../resolution-candidates.js";
import type { SpecifierTargetPolicy } from "./language-policy-types.js";

export const RUBY_SPECIFIER_POLICY: SpecifierTargetPolicy = {
  async resolve(file, specifier, metadata, deps, policy) {
    if (metadata.rubyLoadForm === "require_relative") {
      const relativeSpecifier = specifier.startsWith(".") ? specifier : "./" + specifier;
      const relative = await deps.resolveSpecifier(
        file,
        relativeSpecifier,
        metadata.projectRoot,
        undefined,
        undefined,
        {
          resolutionExtensions: getImportableLanguageExtensions("ruby"),
        },
      );
      return { files: typeof relative === "string" ? [relative] : [], externalName: specifier };
    }
    return deps.resolvePathFallbackTargets(file, specifier, "ruby", policy, metadata);
  },
};
