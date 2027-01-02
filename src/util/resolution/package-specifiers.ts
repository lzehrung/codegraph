import { resolveGoImportPath } from "./go.js";
import { resolvePhpImportPath } from "./php.js";
import { resolvePythonModuleDetails } from "./python.js";
import type { SpecifierTargetPolicy } from "./language-policy-types.js";

export const GO_SPECIFIER_POLICY: SpecifierTargetPolicy = {
  async resolveImport(root, file, spec, _options, deps) {
    return (await deps.confineLanguageHit(root, await resolveGoImportPath(root, file, spec), spec)) ?? undefined;
  },
  resolve: (file, spec, metadata, deps, policy) =>
    deps.resolveLanguageImportTargets(file, spec, "go", metadata, policy),
};

export const PHP_SPECIFIER_POLICY: SpecifierTargetPolicy = {
  async resolveImport(root, file, spec, options, deps) {
    const hit = await deps.confineLanguageHit(
      root,
      await resolvePhpImportPath(root, file, spec, options.phpImportType, options.parsedFiles),
      spec,
    );
    if (hit) return hit;
    if (options.phpImportType) return { external: spec };
    return undefined;
  },
  resolve: (file, spec, metadata, deps, policy) =>
    deps.resolveLanguageImportTargets(file, spec, "php", metadata, policy),
};

export const PYTHON_SPECIFIER_POLICY: SpecifierTargetPolicy = {
  async resolve(file, specifier, metadata) {
    const match = specifier.match(/^(\.+)(.*)$/);
    const relDots = match ? (match[1] ?? "").length : 0;
    const moduleName = match ? match[2] || null : specifier;
    const resolved = await resolvePythonModuleDetails(metadata.projectRoot, file, moduleName, relDots);
    if (typeof resolved === "string") return { files: [resolved], externalName: specifier };
    return { files: "file" in resolved ? [resolved.file] : [], externalName: specifier };
  },
};
