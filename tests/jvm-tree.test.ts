import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexFromFiles, buildProjectIndexIncremental } from "../src/index.js";
import { collectModuleSpecifiersFromSource } from "../src/graphs.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import type { BuildReport, ProjectIndex } from "../src/indexer/types.js";
import { supportById } from "../src/languages.js";
import type { SyntaxTreeLike } from "../src/languages/types.js";
import { loadBinding } from "../src/native/runtime.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../src/native/tree-sitter-native.js";
import {
  collectJvmFileFacts,
  collectJvmImportDirectives,
  isJvmFileFacts,
  jvmPackageName,
} from "../src/util/jvm-tree.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { parseSyntaxTree, type JvmLanguageId } from "../src/util/syntax-tree.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../src/native/source-limits.js";
import { KOTLIN_UNREAD_TAIL_LINE } from "./helpers/kotlin-unread-tail-fixture.js";
import { useTypeScriptEngine } from "./helpers/engine.js";

function treeFor(languageId: JvmLanguageId, source: string): SyntaxTreeLike {
  const tree = parseSyntaxTree(source, supportById(languageId)!).tree;
  if (!tree) throw new Error(`Expected a ${languageId} syntax tree`);
  return tree;
}

/** Records every source the addon parses into a standalone tree, so a test can tell which files were parsed again. */
function recordStandaloneTreeParses(): string[] {
  const state = loadBinding();
  if (!state.loaded || !state.binding.parseSyntaxTree) throw new Error("Native addon required for JVM tree tests");
  const parseSyntaxTree = state.binding.parseSyntaxTree;
  const sources: string[] = [];
  __setNativeTreeSitterBindingForTests({
    ...state,
    binding: {
      ...state.binding,
      parseSyntaxTree: (source, languageId) => {
        sources.push(source);
        return parseSyntaxTree(source, languageId);
      },
    },
  });
  return sources;
}

afterEach(() => {
  __resetNativeTreeSitterBindingForTests();
});

describe("JVM package clause", () => {
});

describe("JVM top-level declarations", () => {
});

describe("JVM facts and Kotlin syntax errors", () => {
  /** Whether the tree has an ERROR node at its top, as the pinned Kotlin grammar gives a few forms it cannot read. */
  function hasTopLevelError(tree: SyntaxTreeLike): boolean {
    const root = tree.rootNode;
    return root.type === "ERROR" || root.namedChildren.some((node) => node.type === "ERROR");
  }
});

describe("JVM import directives", () => {
});

describe("JVM importers while a package file has no readable syntax tree", () => {
  /** Fails native parsing and extraction for sources containing `marker`, so that file indexes without a tree. */
  function setNativeIndexingFailureFor(marker: string): void {
    const state = loadBinding();
    if (!state.loaded || !state.binding.parseSyntaxTree) throw new Error("Native addon required for JVM tree tests");
    const { parseSyntaxTree, extractLanguage } = state.binding;
    __setNativeTreeSitterBindingForTests({
      ...state,
      binding: {
        ...state.binding,
        parseSyntaxTree: (source, languageId) => {
          if (source.includes(marker)) throw new Error("forced JVM parse failure");
          return parseSyntaxTree(source, languageId);
        },
        extractLanguage: (source, querySetId) => {
          if (source.includes(marker)) throw new Error("forced JVM extraction failure");
          return extractLanguage(source, querySetId);
        },
      },
    });
  }

  // An owner that was not read leaves each form of import of it unresolved and marked. Once the owner reads, with no
  // change to any importer, each resolves again, for its binding and for its dependency edge.
  for (const cache of ["memory", "disk"] as const) {
  }

  // Nothing records a file that no module covers, so the file reading again changes no signature, manifest edge, or cache
  // row. The marked wildcard importer is how the next build lists it.
  for (const cache of ["memory", "disk"] as const) {
  }
});
