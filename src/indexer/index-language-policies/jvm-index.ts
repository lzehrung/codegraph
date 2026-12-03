import type { SyntaxTreeLike } from "../../languages/types.js";
import { collectJvmFileFacts, jvmPackageName } from "../../util/jvm-tree.js";
import type { ProjectFactsPolicy } from "../../util/project-file-facts-types.js";
import { JVM_PACKAGE_MANIFEST_NAMES } from "../../util/resolution/files.js";
import type { JvmLanguageId } from "../../util/syntax-tree.js";
import type { ModuleIndexHooks } from "../language-hook-types.js";

function jvmProjectFacts(languageId: JvmLanguageId): ProjectFactsPolicy {
  return {
    slot: "jvm",
    collect(source, tree, parsePackageHead, packageHead) {
      if (tree) return { jvmFacts: collectJvmFileFacts(tree, languageId) };
      let head: SyntaxTreeLike | null = null;
      try {
        head = parsePackageHead(packageHead(source), languageId);
      } catch {
        // A failed bounded parse cannot place the file in a package.
      }
      return {
        jvmFacts: head ? { packageName: jvmPackageName(head, languageId), symbols: [], incomplete: true } : null,
      };
    },
    prime: (file, facts, _extensions, _primeNamespaces, primePackage) => primePackage(file, facts?.jvmFacts ?? null),
  };
}

const javaProjectFacts = jvmProjectFacts("java");
const kotlinProjectFacts = jvmProjectFacts("kotlin");

/** Imports resolve among the files below the nearest Maven or Gradle build file, whose contents are not read. */
const jvmScopeManifests: ModuleIndexHooks["scopeManifests"] = [{ names: JVM_PACKAGE_MANIFEST_NAMES }];

export const javaModule: ModuleIndexHooks = { projectFacts: javaProjectFacts, scopeManifests: jvmScopeManifests };
export const kotlinModule: ModuleIndexHooks = { projectFacts: kotlinProjectFacts, scopeManifests: jvmScopeManifests };
