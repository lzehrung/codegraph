import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import fsp from "node:fs/promises";
import { mkTmpDir } from "./helpers/filesystem.js";
import { clearImportResolutionCaches, resolveImportSpecifier, resolvePythonModule } from "../src/util.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { resolveCsharpNamespaceImportPaths } from "../src/util/resolution/csharp.js";
import { recordFileProbes, type FileProbes } from "./helpers/file-probes.js";
import {
  CSHARP_PACKAGE_MANIFEST_NAMES,
  JVM_PACKAGE_MANIFEST_NAMES,
  findNearestManifest,
  resolveNearestManifestRoot,
  resolveNearestManifestRootSync,
  type ManifestDirectoryListings,
} from "../src/util/resolution/files.js";
import { lookupJvmImport } from "../src/util/resolution/jvm.js";
import { resolvePhpImportPath } from "../src/util/resolution/php.js";
import { createTestIndexFromFiles } from "./test-utils.js";
import { buildProjectIndex, goToDefinition } from "../src/index.js";

function posix(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/** The file a JVM import resolves to, or null. */
async function resolveJvmImportPath(...args: Parameters<typeof lookupJvmImport>): Promise<string | null> {
  return (await lookupJvmImport(...args)).file;
}

async function writeFile(filePath: string, contents: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, contents, "utf8");
}

afterEach(() => {
  clearImportResolutionCaches();
});

describe("monorepo resolution boundaries", () => {
  it("binds a Java package to the nearest Maven module, not a sibling", async () => {
    const root = await mkTmpDir("dg-mono-java-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const serviceA = path.join(pkgA, "src", "com", "example", "Service.java");
    const serviceB = path.join(pkgB, "src", "com", "example", "Service.java");
    const appA = path.join(pkgA, "src", "com", "example", "App.java");

    await writeFile(path.join(pkgA, "pom.xml"), "<project></project>\n");
    await writeFile(path.join(pkgB, "pom.xml"), "<project></project>\n");
    await writeFile(serviceA, 'package com.example;\npublic class Service { public static String id = "a"; }\n');
    await writeFile(serviceB, 'package com.example;\npublic class Service { public static String id = "b"; }\n');
    await writeFile(appA, "package com.example;\nimport com.example.Service;\npublic class App { Service s; }\n");

    const local = await resolveJvmImportPath(root, "com.example.Service", {
      languageId: "java",
      fromFile: appA,
    });
    expect(posix(local ?? "")).toBe(posix(serviceA));
    expect(posix(local ?? "")).not.toBe(posix(serviceB));

    const viaSpecifier = await resolveImportSpecifier(root, appA, "com.example.Service", "java");
    expect(posix(String(viaSpecifier))).toBe(posix(serviceA));
  });

  it("binds a Kotlin package to the nearest Gradle module, not a sibling", async () => {
    const root = await mkTmpDir("dg-mono-kotlin-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const serviceA = path.join(pkgA, "src", "com", "example", "Service.kt");
    const serviceB = path.join(pkgB, "src", "com", "example", "Service.kt");
    const appA = path.join(pkgA, "src", "com", "example", "App.kt");

    await writeFile(path.join(pkgA, "build.gradle.kts"), 'plugins { kotlin("jvm") }\n');
    await writeFile(path.join(pkgB, "build.gradle.kts"), 'plugins { kotlin("jvm") }\n');
    await writeFile(serviceA, "package com.example\nclass Service\n");
    await writeFile(serviceB, "package com.example\nclass Service\n");
    await writeFile(appA, "package com.example\nimport com.example.Service\n");

    const local = await resolveJvmImportPath(root, "com.example.Service", {
      languageId: "kotlin",
      fromFile: appA,
    });
    expect(posix(local ?? "")).toBe(posix(serviceA));
    expect(posix(local ?? "")).not.toBe(posix(serviceB));
  });

  it("binds a C# namespace to the nearest csproj, not a sibling", async () => {
    const root = await mkTmpDir("dg-mono-csharp-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const libA = path.join(pkgA, "Lib.cs");
    const libB = path.join(pkgB, "Lib.cs");
    const appA = path.join(pkgA, "App.cs");

    await writeFile(path.join(pkgA, "A.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(path.join(pkgB, "B.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(libA, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(libB, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(appA, "using Shared;\npublic class App { Shared.Lib lib; }\n");

    const local = await resolveCsharpNamespaceImportPaths(root, "Shared", appA);
    expect(local.map(posix)).toEqual([posix(libA)]);
    expect(local.map(posix)).not.toContain(posix(libB));

    const fromB = await resolveCsharpNamespaceImportPaths(root, "Shared", libB);
    expect(fromB.map(posix)).toEqual([posix(libB)]);
  });

  it("keeps each importer's using namespace within its nearest csproj when importers share a bound file", async () => {
    const root = await mkTmpDir("dg-mono-csharp-nested-");
    try {
      // The outer project contains the nested one, so both importers bind `using N;` to the same
      // first declaring file (inner/x/Aaa.cs). Only the outer importer may see z/OuterOnly.cs.
      await writeFile(path.join(root, "Outer.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
      await writeFile(path.join(root, "inner", "Inner.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
      await writeFile(path.join(root, "inner", "x", "Aaa.cs"), "namespace N;\npublic class Aaa { }\n");
      await writeFile(path.join(root, "inner", "y", "InnerType.cs"), "namespace N;\npublic class InnerType { }\n");
      await writeFile(path.join(root, "z", "OuterOnly.cs"), "namespace N;\npublic class OuterOnly { }\n");
      const useLines = [
        "using N;",
        "namespace Q;",
        "public class Use {",
        "  object A() => new OuterOnly();",
        "  object B() => new InnerType();",
        "}",
      ];
      const innerUse = posix(path.join(root, "inner", "UseInner.cs"));
      const outerUse = posix(path.join(root, "u", "UseOuter.cs"));
      await writeFile(innerUse, `${useLines.join("\n")}\n`);
      await writeFile(outerUse, `${useLines.join("\n")}\n`);
      const index = await buildProjectIndex(root, { cache: "off" });
      const target = async (file: string, line: number, token: string) => {
        const column = useLines[line - 1]!.lastIndexOf(token) + 1;
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok" ? path.basename(result.definition.file) : null;
      };
      expect(await target(innerUse, 4, "OuterOnly")).toBeNull();
      expect(await target(innerUse, 5, "InnerType")).toBe("InnerType.cs");
      expect(await target(outerUse, 4, "OuterOnly")).toBe("OuterOnly.cs");
      expect(await target(outerUse, 5, "InnerType")).toBe("InnerType.cs");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("skips a directory named like a csproj and still binds to a real sibling csproj", async () => {
    const root = await mkTmpDir("dg-mono-csharp-csproj-dir-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const libA = path.join(pkgA, "Lib.cs");
    const libB = path.join(pkgB, "Lib.cs");
    const appA = path.join(pkgA, "src", "App.cs");
    const realProj = path.join(pkgA, "Thing.csproj");

    await fsp.mkdir(path.join(pkgA, "build.csproj"), { recursive: true });
    await fsp.mkdir(path.join(pkgA, "src", "obj.csproj"), { recursive: true });
    await writeFile(realProj, '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(path.join(pkgB, "B.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(libA, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(libB, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(appA, "using Shared;\npublic class App { Shared.Lib lib; }\n");

    const fromSrc = await findNearestManifest(path.dirname(appA), root, CSHARP_PACKAGE_MANIFEST_NAMES);
    expect(posix(fromSrc ?? "")).toBe(posix(realProj));
    const beside = await findNearestManifest(pkgA, root, CSHARP_PACKAGE_MANIFEST_NAMES);
    expect(posix(beside ?? "")).toBe(posix(realProj));
    expect(posix(await resolveNearestManifestRoot(root, appA, CSHARP_PACKAGE_MANIFEST_NAMES))).toBe(posix(pkgA));

    const local = await resolveCsharpNamespaceImportPaths(root, "Shared", appA);
    expect(local.map(posix)).toEqual([posix(libA)]);
    expect(local.map(posix)).not.toContain(posix(libB));
  });

  it("falls back to the project root when the only *.csproj match is a directory", async () => {
    const root = await mkTmpDir("dg-mono-csharp-csproj-dir-fallback-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const libA = path.join(pkgA, "Lib.cs");
    const libB = path.join(pkgB, "Lib.cs");
    const appA = path.join(pkgA, "App.cs");

    await fsp.mkdir(path.join(pkgA, "build.csproj"), { recursive: true });
    await writeFile(libA, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(libB, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(appA, "using Shared;\npublic class App { Shared.Lib lib; }\n");

    await expect(findNearestManifest(pkgA, root, CSHARP_PACKAGE_MANIFEST_NAMES)).resolves.toBeNull();
    expect(posix(await resolveNearestManifestRoot(root, appA, CSHARP_PACKAGE_MANIFEST_NAMES))).toBe(posix(root));

    const local = await resolveCsharpNamespaceImportPaths(root, "Shared", appA);
    expect(local.map(posix).sort()).toEqual([posix(libA), posix(libB)].sort());
  });

  it("selects the same *.csproj regardless of directory creation order", async () => {
    const manifest = '<Project Sdk="Microsoft.NET.Sdk"></Project>\n';
    const first = await mkTmpDir("dg-mono-csharp-order-first-");
    const second = await mkTmpDir("dg-mono-csharp-order-second-");
    const firstProject = path.join(first, "App");
    const secondProject = path.join(second, "App");

    await writeFile(path.join(firstProject, "App.csproj"), manifest);
    await writeFile(path.join(firstProject, "App.Core.csproj"), manifest);
    await writeFile(path.join(secondProject, "App.Core.csproj"), manifest);
    await writeFile(path.join(secondProject, "App.csproj"), manifest);

    const firstChoice = await findNearestManifest(firstProject, first, CSHARP_PACKAGE_MANIFEST_NAMES);
    const secondChoice = await findNearestManifest(secondProject, second, CSHARP_PACKAGE_MANIFEST_NAMES);

    // The directory-named manifest wins in both trees, so a cached package root cannot depend
    // on `readdir` order or on which file happened to be written first.
    expect(posix(firstChoice ?? "")).toBe(posix(path.join(firstProject, "App.csproj")));
    expect(posix(secondChoice ?? "")).toBe(posix(path.join(secondProject, "App.csproj")));
  });

  it("shares directory listings without mixing manifest kinds or project boundaries", async () => {
    const root = await mkTmpDir("dg-mono-shared-manifest-listings-");
    const app = path.join(root, "App");
    const source = path.join(app, "src");
    const leaf = path.join(source, "deep");
    const project = path.join(app, "App.csproj");
    const props = path.join(app, "Directory.Build.props");
    await fsp.mkdir(leaf, { recursive: true });
    await fsp.mkdir(path.join(app, "Decoy.csproj"));
    await writeFile(project, "<Project />");
    await writeFile(props, "<Project />");
    const listings: ManifestDirectoryListings = new Map();
    for (const directory of [root, app, source, leaf]) {
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      listings.set(fileIdentityKey(directory), Promise.resolve(entries));
    }
    const cache = new Map<string, string | null>();
    const readdir = vi.spyOn(fsp, "readdir");
    try {
      await expect(
        findNearestManifest(leaf, source, CSHARP_PACKAGE_MANIFEST_NAMES, cache, listings),
      ).resolves.toBeNull();
      await expect(findNearestManifest(leaf, root, CSHARP_PACKAGE_MANIFEST_NAMES, cache, listings)).resolves.toBe(
        project,
      );
      await expect(findNearestManifest(source, app, CSHARP_PACKAGE_MANIFEST_NAMES, cache, listings)).resolves.toBe(
        project,
      );
      await expect(findNearestManifest(leaf, root, ["Directory.Build.props"], cache, listings)).resolves.toBe(props);
      expect(readdir).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds the same nearest manifest root synchronously and asynchronously", async () => {
    const root = await mkTmpDir("dg-mono-sync-root-");
    const outside = await mkTmpDir("dg-mono-sync-outside-");
    const manifest = '<Project Sdk="Microsoft.NET.Sdk"></Project>\n';
    try {
      await writeFile(path.join(root, "Outer.csproj"), manifest);
      await writeFile(path.join(root, "inner", "Inner.csproj"), manifest);
      await writeFile(path.join(root, "inner", "x", "B.cs"), "class B {}\n");
      await writeFile(path.join(root, "plain", "C.cs"), "class C {}\n");
      await fsp.mkdir(path.join(root, "fake", "Fake.csproj"), { recursive: true });
      await writeFile(path.join(root, "fake", "deep", "D.cs"), "class D {}\n");
      await writeFile(path.join(root, "mvn", "pom.xml"), "<project></project>\n");
      await writeFile(path.join(root, "mvn", "src", "E.java"), "class E {}\n");

      const cases: Array<[file: string, names: readonly string[], expected: string]> = [
        // A nested project owns its files, and the outer one owns the rest.
        [path.join(root, "inner", "x", "B.cs"), CSHARP_PACKAGE_MANIFEST_NAMES, path.join(root, "inner")],
        [path.join(root, "plain", "C.cs"), CSHARP_PACKAGE_MANIFEST_NAMES, root],
        // A directory named like a manifest is not one.
        [path.join(root, "fake", "deep", "D.cs"), CSHARP_PACKAGE_MANIFEST_NAMES, root],
        // An exact manifest file name, and no manifest of the kind at all.
        [path.join(root, "mvn", "src", "E.java"), JVM_PACKAGE_MANIFEST_NAMES, path.join(root, "mvn")],
        [path.join(root, "inner", "x", "B.cs"), JVM_PACKAGE_MANIFEST_NAMES, root],
        // An importer outside the root, or none, falls back to the root.
        [path.join(outside, "F.cs"), CSHARP_PACKAGE_MANIFEST_NAMES, root],
        ["", CSHARP_PACKAGE_MANIFEST_NAMES, root],
      ];
      for (const [file, names, expected] of cases) {
        expect(posix(resolveNearestManifestRootSync(root, file, names)), `sync ${file}`).toBe(posix(expected));
        expect(posix(await resolveNearestManifestRoot(root, file, names)), `async ${file}`).toBe(posix(expected));
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it("binds a PHP namespace to the nearest composer.json, not a sibling", async () => {
    const root = await mkTmpDir("dg-mono-php-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const serviceA = path.join(pkgA, "src", "Service.php");
    const serviceB = path.join(pkgB, "src", "Service.php");
    const consumerA = path.join(pkgA, "consumer.php");
    const consumerB = path.join(pkgB, "consumer.php");
    const secondConsumerA = path.join(pkgA, "second.php");

    await writeFile(path.join(pkgA, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(path.join(pkgB, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }));
    await writeFile(serviceA, "<?php\nnamespace App;\nclass Service {}\n");
    await writeFile(serviceB, "<?php\nnamespace App;\nclass Service {}\n");
    await writeFile(consumerA, "<?php\nuse App\\Service;\n");
    await writeFile(consumerB, "<?php\nuse App\\Service;\n");
    await writeFile(secondConsumerA, "<?php\nuse App\\Service;\n");

    const local = await resolvePhpImportPath(root, consumerA, "App\\Service");
    expect(posix(local ?? "")).toBe(posix(serviceA));
    expect(posix(local ?? "")).not.toBe(posix(serviceB));

    const viaSpecifier = await resolveImportSpecifier(root, consumerA, "App\\Service", "php");
    expect(posix(String(viaSpecifier))).toBe(posix(serviceA));

    const sibling = await resolvePhpImportPath(root, consumerB, "App\\Service");
    expect(posix(sibling ?? "")).toBe(posix(serviceB));
    const sameScope = await resolvePhpImportPath(root, secondConsumerA, "App\\Service");
    expect(posix(sameScope ?? "")).toBe(posix(serviceA));
    expect(posix(sameScope ?? "")).not.toBe(posix(serviceB));
  });

  it("tries each composer.json above the nearest one, nearest first, for a class the nearest does not map", async () => {
    const root = await mkTmpDir("dg-mono-php-ancestor-");
    const composer = (psr4: Record<string, string>): string => JSON.stringify({ autoload: { "psr-4": psr4 } });
    // Laravel's layout: the root maps the whole tree, and each package's own composer.json maps only its namespace. The
    // root also maps the Cache namespace to a legacy copy, which only files that no package manifest governs use.
    await writeFile(
      path.join(root, "composer.json"),
      composer({ "Lib\\": "src/Lib/", "Lib\\Cache\\": "legacy/Cache/" }),
    );
    // A manifest between the package and the root that maps none of these names.
    await writeFile(path.join(root, "src", "composer.json"), composer({ "Tools\\": "tools/" }));
    await writeFile(path.join(root, "src", "Lib", "Cache", "composer.json"), composer({ "Lib\\Cache\\": "" }));
    await writeFile(path.join(root, "src", "Lib", "Support", "composer.json"), composer({ "Lib\\Support\\": "" }));
    const arr = path.join(root, "src", "Lib", "Support", "Arr.php");
    const item = path.join(root, "src", "Lib", "Cache", "Item.php");
    const legacyItem = path.join(root, "legacy", "Cache", "Item.php");
    const store = path.join(root, "src", "Lib", "Cache", "Store.php");
    const support = path.join(root, "src", "Lib", "Support", "Str.php");
    const app = path.join(root, "app.php");
    await writeFile(arr, "<?php\nnamespace Lib\\Support;\nclass Arr {}\n");
    await writeFile(item, "<?php\nnamespace Lib\\Cache;\nclass Item {}\n");
    await writeFile(legacyItem, "<?php\nnamespace Lib\\Cache;\nclass Item {}\n");
    await writeFile(path.join(root, "tests", "PusherStub.php"), "<?php\nnamespace Pusher;\nclass Pusher {}\n");
    for (const file of [store, support, app]) await writeFile(file, "<?php\n");

    // A sibling package's class through the root manifest, past the one between that maps nothing.
    expect(posix((await resolvePhpImportPath(root, store, "Lib\\Support\\Arr")) ?? "")).toBe(posix(arr));
    // The nearest manifest still wins for a name it maps, though the root maps that name to the legacy copy.
    expect(posix((await resolvePhpImportPath(root, store, "Lib\\Cache\\Item")) ?? "")).toBe(posix(item));
    expect(posix((await resolvePhpImportPath(root, support, "Lib\\Cache\\Item")) ?? "")).toBe(posix(legacyItem));
    expect(posix((await resolvePhpImportPath(root, app, "Lib\\Cache\\Item")) ?? "")).toBe(posix(legacyItem));
    // No manifest maps the stub's namespace, so its declaration is not found through any of them.
    expect(await resolvePhpImportPath(root, store, "Pusher\\Pusher")).toBeNull();
    expect(await resolvePhpImportPath(root, store, "Lib\\Support\\Missing")).toBeNull();
  });

  it("takes a name from the nearest manifest above whose PSR-4 or PSR-0 path declares it", async () => {
    const root = await mkTmpDir("dg-mono-php-ancestor-order-");
    const autoload = (entries: Record<string, unknown>): string => JSON.stringify({ autoload: entries });
    // The root and a manifest between it and the package both map `Shared\` and `Gone\`, each to its own directory.
    await writeFile(
      path.join(root, "composer.json"),
      autoload({
        "psr-4": { "Shared\\": "shared/", "Gone\\": "gone/", "Lib\\": "src/Lib/" },
        "psr-0": { Old_: "legacy/" },
      }),
    );
    await writeFile(
      path.join(root, "src", "composer.json"),
      autoload({ "psr-4": { "Shared\\": "shared/", "Gone\\": "gone/" } }),
    );
    await writeFile(path.join(root, "src", "Lib", "App", "composer.json"), autoload({ "psr-4": { "Lib\\App\\": "" } }));
    const nearerThing = path.join(root, "src", "shared", "Thing.php");
    const rootThing = path.join(root, "shared", "Thing.php");
    const rootItem = path.join(root, "gone", "Item.php");
    const relic = path.join(root, "legacy", "Relic.php");
    const app = path.join(root, "src", "Lib", "App", "App.php");
    await writeFile(nearerThing, "<?php\nnamespace Shared;\nclass Thing {}\n");
    await writeFile(rootThing, "<?php\nnamespace Shared;\nclass Thing {}\n");
    // The nearer manifest maps `Gone\` to a directory without the class.
    await writeFile(path.join(root, "src", "gone", "Other.php"), "<?php\nnamespace Gone;\nclass Other {}\n");
    await writeFile(rootItem, "<?php\nnamespace Gone;\nclass Item {}\n");
    await writeFile(relic, "<?php\nnamespace Old_;\nclass Relic {}\n");
    // The root's PSR-4 path for `Lib\Support\Renamed` holds a file that declares another class.
    await writeFile(
      path.join(root, "src", "Lib", "Support", "Renamed.php"),
      "<?php\nnamespace Lib\\Support;\nclass Different {}\n",
    );
    await writeFile(app, "<?php\n");

    // The manifest between the package and the root maps `Shared\Thing` to its own copy, which wins over the root's.
    expect(posix((await resolvePhpImportPath(root, app, "Shared\\Thing")) ?? "")).toBe(posix(nearerThing));
    // Its `Gone\` directory has no `Item`, so the root's answers.
    expect(posix((await resolvePhpImportPath(root, app, "Gone\\Item")) ?? "")).toBe(posix(rootItem));
    expect(posix((await resolvePhpImportPath(root, app, "Old_\\Relic")) ?? "")).toBe(posix(relic));
    expect(await resolvePhpImportPath(root, app, "Lib\\Support\\Renamed")).toBeNull();
  });

  it("never reads a composer.json above the project root", async () => {
    const outer = await mkTmpDir("dg-mono-php-outside-");
    const root = path.join(outer, "project");
    const autoload = (entries: Record<string, unknown>): string => JSON.stringify({ autoload: entries });
    // A composer.json above the root maps `Shared\` to a class inside the project, which nothing in the project does.
    await writeFile(path.join(outer, "composer.json"), autoload({ "psr-4": { "Shared\\": "project/shared/" } }));
    const thing = path.join(root, "shared", "Thing.php");
    const app = path.join(root, "pkg", "src", "App.php");
    await writeFile(thing, "<?php\nnamespace Shared;\nclass Thing {}\n");
    await writeFile(path.join(root, "pkg", "composer.json"), autoload({ "psr-4": { "P\\": "src/" } }));
    await writeFile(app, "<?php\n");
    // The probes of the manifest above the root, found by the unique name of the directory that holds it.
    const aboveRoot = `/${path.basename(outer).toLowerCase()}/composer.json`;
    const probesOfOuterManifest = (probes: FileProbes): string[] =>
      probes.paths().filter((probed) => posix(probed).toLowerCase().endsWith(aboveRoot));

    const probes = recordFileProbes();
    try {
      expect(await resolvePhpImportPath(root, app, "Shared\\Thing")).toBeNull();
      expect(probesOfOuterManifest(probes)).toEqual([]);
      // The same tree with the outer directory as its root reads that manifest, which maps the name.
      clearImportResolutionCaches();
      expect(posix((await resolvePhpImportPath(outer, app, "Shared\\Thing")) ?? "")).toBe(posix(thing));
      expect(probesOfOuterManifest(probes).length).toBeGreaterThan(0);
    } finally {
      probes.stop();
    }
  });

  it("binds a Python module to the nearest pyproject, not a same-named root or sibling", async () => {
    const root = await mkTmpDir("dg-mono-python-");
    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const rootFoo = path.join(root, "foo.py");
    const fooA = path.join(pkgA, "foo.py");
    const fooB = path.join(pkgB, "foo.py");
    const appA = path.join(pkgA, "app.py");

    await writeFile(path.join(pkgA, "pyproject.toml"), '[project]\nname = "a"\nversion = "0.0.1"\n');
    await writeFile(path.join(pkgB, "pyproject.toml"), '[project]\nname = "b"\nversion = "0.0.1"\n');
    await writeFile(rootFoo, "VALUE = 'root'\n");
    await writeFile(fooA, "VALUE = 'a'\n");
    await writeFile(fooB, "VALUE = 'b'\n");
    await writeFile(appA, "import foo\n");

    const local = await resolvePythonModule(root, appA, "foo", 0);
    expect(posix(String(local))).toBe(posix(fooA));
    expect(posix(String(local))).not.toBe(posix(fooB));
    expect(posix(String(local))).not.toBe(posix(rootFoo));
  });

  it("falls back to the project root when no language manifest exists", async () => {
    const root = await mkTmpDir("dg-mono-java-fallback-");
    const service = path.join(root, "src", "com", "example", "Service.java");
    const app = path.join(root, "src", "com", "example", "App.java");
    await writeFile(service, "package com.example;\npublic class Service {}\n");
    await writeFile(app, "package com.example;\nimport com.example.Service;\npublic class App {}\n");

    const resolved = await resolveJvmImportPath(root, "com.example.Service", {
      languageId: "java",
      fromFile: app,
    });
    expect(posix(resolved ?? "")).toBe(posix(service));
  });

  it("indexes a mixed-language monorepo so local JVM and C# packages win graph edges", async () => {
    const root = await mkTmpDir("dg-mono-graph-");
    const javaA = path.join(root, "packages", "java-a");
    const javaB = path.join(root, "packages", "java-b");
    const csA = path.join(root, "packages", "cs-a");
    const csB = path.join(root, "packages", "cs-b");
    const javaServiceA = path.join(javaA, "src", "com", "example", "Service.java");
    const javaServiceB = path.join(javaB, "src", "com", "example", "Service.java");
    const javaAppA = path.join(javaA, "src", "com", "example", "App.java");
    const csLibA = path.join(csA, "Lib.cs");
    const csLibB = path.join(csB, "Lib.cs");
    const csAppA = path.join(csA, "App.cs");

    await writeFile(path.join(javaA, "pom.xml"), "<project></project>\n");
    await writeFile(path.join(javaB, "pom.xml"), "<project></project>\n");
    await writeFile(path.join(csA, "A.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(path.join(csB, "B.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
    await writeFile(javaServiceA, 'package com.example;\npublic class Service { public static String id = "a"; }\n');
    await writeFile(javaServiceB, 'package com.example;\npublic class Service { public static String id = "b"; }\n');
    await writeFile(javaAppA, "package com.example;\nimport com.example.Service;\npublic class App { Service s; }\n");
    await writeFile(csLibA, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(csLibB, "namespace Shared;\npublic class Lib {}\n");
    await writeFile(csAppA, "using Shared;\npublic class App { Shared.Lib lib; }\n");

    const index = await createTestIndexFromFiles(root, [javaAppA, javaServiceA, javaServiceB, csAppA, csLibA, csLibB]);

    const fileTargetsFrom = (file: string): string[] =>
      index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file) && edge.to.type === "file")
        .map((edge) => (edge.to.type === "file" ? posix(edge.to.path) : ""));

    const javaTargets = fileTargetsFrom(javaAppA);
    expect(javaTargets).toContain(posix(javaServiceA));
    expect(javaTargets).not.toContain(posix(javaServiceB));

    const csharpTargets = fileTargetsFrom(csAppA);
    expect(csharpTargets).toContain(posix(csLibA));
    expect(csharpTargets).not.toContain(posix(csLibB));
  });
});
