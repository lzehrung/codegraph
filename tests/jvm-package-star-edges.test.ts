import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSymbolGraphDetailed } from "../src/graphs/symbol-graph-detailed.js";
import { buildProjectIndex, buildProjectIndexFromFiles, findReferences, goToDefinition } from "../src/index.js";
import type { ProjectIndex } from "../src/indexer/types.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";

const files = {
  "kotlin/utils/Helper.kt": "package utils\nfun helperFunction(value: Int): Int = value + 1\n",
  "kotlin/utils/UtilityClass.kt": [
    "package utils",
    "class UtilityClass(val value: Int) {",
    "  companion object {",
    "    fun member(): Int = 2",
    "  }",
    "}",
  ].join("\n"),
  "kotlin/other/Decoy.kt":
    "package other\nfun helperFunction(value: Int): Int = -1\nclass UtilityClass(val value: Int)\n",
  "kotlin/app/Consumer.kt": [
    "package app",
    "import utils.*",
    "fun consumeHelper(): Int = helperFunction(4)",
    "fun consumeClass(): UtilityClass = UtilityClass(5)",
    "fun consumeMember(): Int = member()",
  ].join("\n"),
  "java/p/Mode.java": "package p; public enum Mode { FAST, SLOW }",
  "java/p/Other.java": "package p; public class Other {}",
  "java/p/PackageService.java": "package p; public interface PackageService { void serve(); }",
  "java/p/PackageTypes.java": "package p; public class PackageTypes { public static class NestedValue {} }",
  "java/other/Mode.java": "package other; public enum Mode { FAST, SLOW }",
  "java/client/WildcardImports.java": [
    "package client;",
    "import p.*;",
    "class WildcardImports {",
    "  Mode mode = Mode.FAST;",
    "  PackageService service;",
    "  NestedValue nested;",
    "  void use() { serve(); }",
    "}",
  ].join("\n"),
};

describe("JVM package wildcard graph edges", () => {
  it("binds only Java package types, not their members or nested types", async () => {
    const root = await mkTmpDir("cg-java-star-edges-");
    try {
      for (const [name, source] of Object.entries(files)) {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, source);
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const nodes = [...graph.nodes.values()];
      const node = (file: string, name: string, kind?: string) =>
        nodes.find(
          (entry) =>
            entry.file === normalizePath(path.join(root, file)) &&
            entry.name === name &&
            (!kind || entry.kind === kind),
        );
      const mode = node("java/p/Mode.java", "Mode");
      const service = node("java/p/PackageService.java", "PackageService");
      const serve = node("java/p/PackageService.java", "serve");
      const fast = node("java/p/Mode.java", "FAST");
      const decoy = node("java/other/Mode.java", "Mode");
      const modeImport = node("java/client/WildcardImports.java", "Mode", "import");
      const serviceImport = node("java/client/WildcardImports.java", "PackageService", "import");
      const fastImport = node("java/client/WildcardImports.java", "FAST", "import");
      const serveImport = node("java/client/WildcardImports.java", "serve", "import");
      const nestedImport = node("java/client/WildcardImports.java", "NestedValue", "import");
      const caller = node("java/client/WildcardImports.java", "use");
      expect(mode).toBeDefined();
      expect(service).toBeDefined();
      expect(serve).toBeDefined();
      expect(fast).toBeDefined();
      expect(decoy).toBeDefined();
      expect(modeImport).toBeDefined();
      expect(serviceImport).toBeDefined();
      expect(fastImport).toBeUndefined();
      expect(serveImport).toBeUndefined();
      expect(nestedImport).toBeUndefined();
      expect(caller).toBeDefined();
      const edge = (from: string | undefined, to: string | undefined) =>
        graph.edges.some((candidate) => candidate.from === from && candidate.to === to);
      expect(edge(modeImport?.id, mode?.id)).toBe(true);
      expect(edge(serviceImport?.id, service?.id)).toBe(true);
      expect(edge(modeImport?.id, decoy?.id)).toBe(false);
      expect(edge(caller?.id, serve?.id)).toBe(false);
      const javaConsumer = path.join(root, "java/client/WildcardImports.java");
      const javaLines = files["java/client/WildcardImports.java"].split("\n");
      const serveGoto = await goToDefinition(index, {
        file: javaConsumer,
        line: 7,
        column: javaLines[6]!.indexOf("serve") + 1,
      });
      expect(serveGoto.status).toBe("not_found");
      const serviceGoto = await goToDefinition(index, {
        file: javaConsumer,
        line: 5,
        column: javaLines[4]!.indexOf("PackageService") + 1,
      });
      expect(serviceGoto.status).toBe("ok");
      if (serviceGoto.status === "ok")
        expect(serviceGoto.definition.file).toBe(normalizePath(path.join(root, "java/p/PackageService.java")));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("resolves Java and Kotlin named package imports to cross-language types, not foreign functions or packages", async () => {
    const root = await mkTmpDir("cg-jvm-named-shared-");
    const sources = {
      "p/JavaType.java": "package p;\npublic class JavaType {}",
      "q/JavaType.java": "package q;\npublic class JavaType {}",
      "p/KotlinType.kt": "package p\nclass KotlinType",
      "q/KotlinType.kt": "package q\nclass KotlinType",
      "p/Top.kt": "package p\nfun topLevelKotlinFun(): Int = 1",
      "client/Use.java": ["package client;", "import p.KotlinType;", "class Use { KotlinType value; }"].join("\n"),
      "client/Invalid.java": [
        "package client;",
        "import p.topLevelKotlinFun;",
        "class Invalid { int call() { return topLevelKotlinFun(); } }",
      ].join("\n"),
      "client/Use.kt": ["package client", "import p.JavaType", "class Use(val value: JavaType)"].join("\n"),
    };
    try {
      for (const [name, source] of Object.entries(sources)) {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, source);
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const lookup = (file: keyof typeof sources, line: number, name: string) =>
        goToDefinition(index, {
          file: path.join(root, file),
          line,
          column: sources[file].split("\n")[line - 1]!.indexOf(name) + 1,
        });
      const javaUse = "client/Use.java";
      const kotlinUse = "client/Use.kt";
      for (const [file, line, name, target] of [
        [javaUse, 2, "KotlinType", "p/KotlinType.kt"],
        [javaUse, 3, "KotlinType", "p/KotlinType.kt"],
        [kotlinUse, 2, "JavaType", "p/JavaType.java"],
        [kotlinUse, 3, "JavaType", "p/JavaType.java"],
      ] as const) {
        const result = await lookup(file, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(normalizePath(path.join(root, target)));
      }
      expect((await lookup("client/Invalid.java", 3, "topLevelKotlinFun")).status).toBe("not_found");
      for (const [file, imported, target] of [
        [javaUse, "KotlinType", "p/KotlinType.kt"],
        [kotlinUse, "JavaType", "p/JavaType.java"],
      ] as const) {
        const binding = index.byFile
          .get(fileIdentityKey(path.join(root, file)))
          ?.imports.find((candidate) => candidate.kind === "named" && candidate.imported === imported);
        expect(typeof binding?.resolved === "string" ? normalizePath(binding.resolved) : null).toBe(
          normalizePath(path.join(root, target)),
        );
        const edges = index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(path.join(root, file)))
          .flatMap((edge) => (edge.to.type === "file" ? [normalizePath(edge.to.path)] : []));
        expect(edges).toContain(normalizePath(path.join(root, target)));
        expect(edges).not.toContain(normalizePath(path.join(root, target.replace("p/", "q/"))));
      }
      expect(
        index.graph.edges.some(
          (edge) =>
            fileIdentityKey(edge.from) === fileIdentityKey(path.join(root, "client/Invalid.java")) &&
            edge.to.type === "file" &&
            edge.to.path === normalizePath(path.join(root, "p/Top.kt")),
        ),
      ).toBe(false);
      const references = (file: keyof typeof sources, line: number, name: string) =>
        findReferences(index, {
          file: path.join(root, file),
          line,
          column: sources[file].split("\n")[line - 1]!.indexOf(name) + 1,
        });
      for (const [definition, line, name, consumer] of [
        ["p/KotlinType.kt", 2, "KotlinType", javaUse],
        ["p/JavaType.java", 2, "JavaType", kotlinUse],
      ] as const) {
        const result = await references(definition, line, name);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.referenceCoverage.state).toBe("complete");
          expect(result.references.some((ref) => ref.file === normalizePath(path.join(root, consumer)))).toBe(true);
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: keyof typeof sources, name: string, kind?: string) =>
        [...graph.nodes.values()].find(
          (entry) =>
            entry.file === normalizePath(path.join(root, file)) &&
            entry.name === name &&
            (!kind || entry.kind === kind),
        );
      for (const [consumer, imported, target, decoy] of [
        [javaUse, "KotlinType", "p/KotlinType.kt", "q/KotlinType.kt"],
        [kotlinUse, "JavaType", "p/JavaType.java", "q/JavaType.java"],
      ] as const) {
        const importId = node(consumer, imported, "import")?.id;
        expect(importId).toBeDefined();
        expect(graph.edges.some((edge) => edge.from === importId && edge.to === node(target, imported)?.id)).toBe(true);
        expect(graph.edges.some((edge) => edge.from === importId && edge.to === node(decoy, imported)?.id)).toBe(false);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("imports only top-level Kotlin classifiers into Java, not nested or trivia-only names", async () => {
    const root = await mkTmpDir("cg-jvm-java-kotlin-top-level-");
    const sources = {
      "kotlin/p/Outer.kt": [
        "package p",
        "// class Widget",
        'val words = "class Widget"',
        "class Outer { class Inner }",
      ].join("\n"),
      "kotlin/p/Widget.kt": "package p\nclass Widget",
      "java/client/Use.java": [
        "package client;",
        "import p.Widget;",
        "import p.Inner;",
        "class Use { Widget good; Inner wrong; }",
      ].join("\n"),
    };
    try {
      for (const [name, source] of Object.entries(sources)) {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, source);
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const consumer = "java/client/Use.java";
      const goto = (line: number, token: string) =>
        goToDefinition(index, {
          file: path.join(root, consumer),
          line,
          column: sources[consumer].split("\n")[line - 1]!.indexOf(token) + 1,
        });
      for (const line of [2, 4]) {
        const result = await goto(line, "Widget");
        expect(result.status).toBe("ok");
        if (result.status === "ok")
          expect(result.definition.file).toBe(normalizePath(path.join(root, "kotlin/p/Widget.kt")));
      }
      expect((await goto(4, "Inner")).status).toBe("not_found");
      const binding = index.byFile
        .get(fileIdentityKey(path.join(root, consumer)))
        ?.imports.find((entry) => entry.kind === "named" && entry.imported === "Widget");
      expect(typeof binding?.resolved === "string" ? normalizePath(binding.resolved) : null).toBe(
        normalizePath(path.join(root, "kotlin/p/Widget.kt")),
      );
      const refs = await findReferences(index, {
        file: path.join(root, "kotlin/p/Widget.kt"),
        line: 2,
        column: sources["kotlin/p/Widget.kt"].split("\n")[1]!.indexOf("Widget") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.some((ref) => ref.file === normalizePath(path.join(root, consumer)))).toBe(true);
        expect(refs.references.some((ref) => ref.file === normalizePath(path.join(root, "kotlin/p/Outer.kt")))).toBe(
          false,
        );
      }
      const graph = await buildSymbolGraphDetailed(index);
      const node = (file: keyof typeof sources, name: string, kind?: string) =>
        [...graph.nodes.values()].find(
          (entry) =>
            entry.file === normalizePath(path.join(root, file)) &&
            entry.name === name &&
            (!kind || entry.kind === kind),
        );
      const imported = node(consumer, "Widget", "import")?.id;
      const wrongImport = node(consumer, "Inner", "import")?.id;
      const widget = node("kotlin/p/Widget.kt", "Widget")?.id;
      const inner = node("kotlin/p/Outer.kt", "Inner")?.id;
      expect(widget).toBeDefined();
      expect(inner).toBeDefined();
      expect(graph.edges.some((edge) => edge.from === imported && edge.to === widget)).toBe(true);
      expect(graph.edges.some((edge) => edge.from === imported && edge.to === inner)).toBe(false);
      expect(graph.edges.some((edge) => edge.from === wrongImport && edge.to === inner)).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  for (const cache of ["memory", "disk"] as const) {
    it(`re-resolves a warm Java named import when a Kotlin file declares its class (${cache})`, async () => {
      const root = await mkTmpDir("cg-jvm-named-added-");
      const java = path.join(root, "java/client/Use.java");
      const q = path.join(root, "kotlin/q/KotlinType.kt");
      const p = path.join(root, "kotlin/p/Models.kt");
      const lines = ["package client;", "import p.KotlinType;", "class Use { KotlinType value; }"];
      try {
        await fs.mkdir(path.dirname(java), { recursive: true });
        await fs.mkdir(path.dirname(q), { recursive: true });
        await fs.writeFile(java, lines.join("\n"));
        await fs.writeFile(q, "package q\nclass KotlinType");
        const lookup = { file: java, line: 3, column: lines[2]!.indexOf("KotlinType") + 1 };
        const bindingTarget = (index: ProjectIndex) => {
          const binding = index.byFile
            .get(fileIdentityKey(java))
            ?.imports.find((candidate) => candidate.kind === "named" && candidate.imported === "KotlinType");
          return typeof binding?.resolved === "string" ? normalizePath(binding.resolved) : null;
        };
        const initial = await buildProjectIndexFromFiles(root, [java, q], { cache });
        expect(bindingTarget(initial)).toBeNull();
        expect((await goToDefinition(initial, lookup)).status).toBe("not_found");

        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, "package p\nclass KotlinType");
        const warm = await buildProjectIndexFromFiles(root, [java, q, p], { cache });
        const cold = await buildProjectIndexFromFiles(root, [java, q, p], { cache: "off" });
        expect(bindingTarget(warm)).toBe(bindingTarget(cold));
        expect(bindingTarget(warm)).toBe(normalizePath(p));
        const warmGoto = await goToDefinition(warm, lookup);
        const coldGoto = await goToDefinition(cold, lookup);
        expect(warmGoto.status).toBe(coldGoto.status);
        expect(warmGoto.status).toBe("ok");
        if (warmGoto.status === "ok") expect(warmGoto.definition.file).toBe(normalizePath(p));
        const importTargets = (index: ProjectIndex) =>
          index.graph.edges
            .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(java) && edge.to.type === "file")
            .map((edge) => (edge.to.type === "file" ? normalizePath(edge.to.path) : ""));
        expect(importTargets(warm)).toEqual(importTargets(cold));
        expect(importTargets(warm)).toContain(normalizePath(p));
        expect(importTargets(warm)).not.toContain(normalizePath(q));
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
  it("keeps fully read single-function and class-only packages resolvable with complete references", async () => {
    const root = await mkTmpDir("cg-readable-package-stars-");
    try {
      const paths = await writeFixtureFiles(root, {
        "functions/Only.kt": "package functions\n\nfun select(x: Int) = x\n",
        "types/Only.kt": "package types\n\nclass Service(val value: Int)\n",
        "app/Use.kt": [
          "package app",
          "import functions.*",
          "import types.*",
          "fun use() = select(1)",
          "fun make(): Service = Service(1)",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [file, name, line, column, definitionColumn] of [
        ["functions/Only.kt", "select", 4, 13, 5],
        ["types/Only.kt", "Service", 5, 23, 7],
      ] as const) {
        const result = await goToDefinition(index, { file: paths["app/Use.kt"]!, line, column });
        expect(result.status, name).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(paths[file]);
        const refs = await findReferences(index, { file: paths[file]!, line: 3, column: definitionColumn });
        expect(refs.status, name).toBe("ok");
        if (refs.status === "ok") expect(refs.referenceCoverage.state, name).toBe("complete");
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
