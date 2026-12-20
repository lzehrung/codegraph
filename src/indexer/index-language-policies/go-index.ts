import { GO_MODULE_MANIFEST, GO_WORKSPACE_MANIFEST, parseGoWorkModuleRoots } from "../../util/resolution/go.js";
import { goSingleBuildTag } from "../go-build-tags.js";
import type { ModuleIndexHooks } from "../language-hook-types.js";

export const goModule: ModuleIndexHooks = {
  // An import path resolves through the modules of the nearest go.work, read from their go.mod files, or else
  // through the nearest go.mod.
  scopeManifests: [
    {
      names: [GO_WORKSPACE_MANIFEST],
      readsContent: true,
      readsManifestsBelow: [GO_MODULE_MANIFEST],
      referencedMemberDirectories: parseGoWorkModuleRoots,
    },
    { names: [GO_MODULE_MANIFEST], readsContent: true },
  ],
  collectFacts(_file, _source, tree, _support, _queries, module) {
    const tag = tree && goSingleBuildTag(tree.rootNode);
    if (tag) module.goBuildTag = tag;
  },
};
