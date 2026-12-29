import { afterEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  collectGraph,
  getUnresolvedImports,
  getHotspots,
  getApiSurface,
  SymbolKind,
} from "../src/index.js";
import { getExternalClassifierCacheStats, resetExternalClassifierCaches } from "../src/graphs/external-classifier.js";
import { findDetailedCycles } from "../src/graphs/queries.js";
import { resolveRustImportPath } from "../src/util/resolution.js";
import { isRustCfgTestStatement } from "../src/util/rust-test-modules.js";
import * as languages from "../src/languages.js";
import { makeTestProjectIndex } from "./helpers/narrow.js";
import type { ModuleIndex } from "../src/indexer/types.js";

describe("graph reports", () => {
  const tempRoots: string[] = [];
  const makeTempRoot = (prefix: string): string => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(tempRoot);
    return tempRoot;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const tempRoot of tempRoots.splice(0)) {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const makeBasicGraph = () => {
    const root = makeTempRoot("cg-graph-report-basic-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: .git\n", "utf8");
    const nodes = new Set([path.join(root, "a.ts"), path.join(root, "b.ts")]);
    const edges = [
      { from: path.join(root, "a.ts"), to: { type: "file" as const, path: path.join(root, "b.ts") }, raw: "./b" },
      { from: path.join(root, "a.ts"), to: { type: "external" as const, name: "react" }, raw: "react" },
      { from: path.join(root, "b.ts"), to: { type: "external" as const, name: "react" }, raw: "react" },
    ];
    return { root, nodes, edges, graph: { nodes, edges } };
  };

  it("should get unresolved imports", () => {
    const { graph } = makeBasicGraph();
    const unresolved = getUnresolvedImports(graph);
    expect(unresolved.length).toBe(1);
    expect(unresolved[0].name).toBe("react");
    expect(unresolved[0].importers.length).toBe(2);
  });

  it("lists each unresolved Python importer once even when it imports in two contexts", async () => {
    vi.stubEnv("CODEGRAPH_ENGINE", "rust");
    const root = makeTempRoot("cg-python-unresolved-report-");
    fs.writeFileSync(path.join(root, "neighbour.py"), "import unavailable\n");
    const file = path.join(root, "consumer.py");
    const typeCheck = "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import unavailable\n";
    for (const header of [typeCheck, "", typeCheck]) {
      fs.writeFileSync(file, `${header}import unavailable\n`);
      for (const index of [
        await buildProjectIndexIncremental(root, { cache: "disk", logLevel: "silent", threads: 1 }),
        await buildProjectIndex(root, { cache: "off", logLevel: "silent", threads: 1 }),
      ]) {
        const unresolved = getUnresolvedImports(index.graph, { projectRoot: root });
        const importers = unresolved.find(({ name }) => name === "unavailable")?.importers;
        expect(importers?.map(({ file: importer }) => path.basename(importer)).sort()).toEqual([
          "consumer.py",
          "neighbour.py",
        ]);
      }
    }
  });

  it("does not count Node builtins as unresolved imports", () => {
    const { nodes, edges } = makeBasicGraph();
    const graphWithBuiltins = {
      nodes,
      edges: [
        ...edges,
        {
          from: [...nodes][0],
          to: { type: "external" as const, name: "node:path" },
          raw: "node:path",
        },
        {
          from: [...nodes][1],
          to: { type: "external" as const, name: "fs" },
          raw: "node:fs",
        },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithBuiltins);

    expect(unresolved.map((entry) => entry.name)).toEqual(["react"]);
  });

  it("excludes graph-only document links from unresolved imports by default", () => {
    const root = makeTempRoot("cg-unresolved-doc-links-");
    const sourceFile = path.join(root, "src", "main.ts");
    const docsFile = path.join(root, "notes.md");
    const graphWithDocumentLinks = {
      nodes: new Set([sourceFile, docsFile]),
      edges: [
        { from: sourceFile, to: { type: "external" as const, name: "./missing-source" }, raw: "./missing-source" },
        { from: docsFile, to: { type: "external" as const, name: "./missing-doc.md" }, raw: "./missing-doc.md" },
      ],
    };

    expect(getUnresolvedImports(graphWithDocumentLinks).map((entry) => entry.name)).toEqual(["./missing-source"]);
    expect(getUnresolvedImports(graphWithDocumentLinks, { includeGraphOnly: true }).map((entry) => entry.name)).toEqual(
      ["./missing-source", "./missing-doc.md"],
    );
  });
  it("memoizes graph-only classification for external edges from one importer", () => {
    const root = makeTempRoot("cg-unresolved-graph-only-cache-");
    const sourceFile = path.join(root, "header.h");
    const graph = {
      nodes: new Set([sourceFile]),
      edges: [
        { from: sourceFile, to: { type: "external" as const, name: "missing-a" }, raw: "missing-a" },
        { from: sourceFile, to: { type: "external" as const, name: "missing-b" }, raw: "missing-b" },
      ],
    };
    const supportSpy = vi.spyOn(languages, "supportForFileWithoutHeaderSample");
    try {
      expect(getUnresolvedImports(graph).map((entry) => entry.name)).toEqual(["missing-a", "missing-b"]);
      expect(supportSpy).toHaveBeenCalledTimes(1);
    } finally {
      supportSpy.mockRestore();
    }
  });

  it("does not count declared JS package dependencies as unresolved imports", () => {
    const projectRoot = makeTempRoot("cg-unresolved-js-");
    fs.writeFileSync(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        dependencies: {
          react: "^19.0.0",
          "@scope/pkg": "^1.0.0",
        },
        devDependencies: {
          vitest: "^3.0.0",
        },
      }),
      "utf8",
    );
    const srcFile = path.join(projectRoot, "src", "app.ts");
    const graphWithPackages = {
      nodes: new Set([srcFile]),
      edges: [
        { from: srcFile, to: { type: "external" as const, name: "react" }, raw: "react/jsx-runtime" },
        { from: srcFile, to: { type: "external" as const, name: "@scope/pkg" }, raw: "@scope/pkg/subpath" },
        { from: srcFile, to: { type: "external" as const, name: "vitest" }, raw: "vitest" },
        { from: srcFile, to: { type: "external" as const, name: "missing-package" }, raw: "missing-package" },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithPackages, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual(["missing-package"]);
  });

  it("uses package metadata above a scoped project root", () => {
    const repoRoot = makeTempRoot("cg-unresolved-scoped-root-");
    const projectRoot = path.join(repoRoot, "src");
    fs.mkdirSync(projectRoot);
    fs.writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({
        dependencies: {
          react: "^19.0.0",
        },
      }),
      "utf8",
    );
    const srcFile = path.join(projectRoot, "app.ts");
    const graphWithScopedRoot = {
      nodes: new Set([srcFile]),
      edges: [
        { from: srcFile, to: { type: "external" as const, name: "react" }, raw: "react/jsx-runtime" },
        { from: srcFile, to: { type: "external" as const, name: "missing-package" }, raw: "missing-package" },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithScopedRoot, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual(["missing-package"]);
  });

  it("does not read dependency manifests beyond the nearest project manifest boundary", () => {
    const repoRoot = makeTempRoot("cg-unresolved-boundary-");
    const childRoot = path.join(repoRoot, "child");
    const projectRoot = path.join(childRoot, "src");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({
        dependencies: {
          "parent-only-package": "^1.0.0",
        },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(childRoot, "package.json"), JSON.stringify({ name: "child" }), "utf8");
    const srcFile = path.join(projectRoot, "app.ts");
    const graphWithParentOnlyPackage = {
      nodes: new Set([srcFile]),
      edges: [
        { from: srcFile, to: { type: "external" as const, name: "parent-only-package" }, raw: "parent-only-package" },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithParentOnlyPackage, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual(["parent-only-package"]);
  });

  it("does not read dependency manifests outside the nearest git boundary", () => {
    const outerRoot = makeTempRoot("cg-unresolved-git-boundary-");
    const repoRoot = path.join(outerRoot, "repo");
    const projectRoot = path.join(repoRoot, "src");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, ".git"), "gitdir: ../.git/worktrees/repo\n", "utf8");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(
      path.join(outerRoot, "package.json"),
      JSON.stringify({
        dependencies: {
          "outside-git-package": "^1.0.0",
        },
      }),
      "utf8",
    );
    const srcFile = path.join(projectRoot, "app.ts");
    const graphWithOuterPackage = {
      nodes: new Set([srcFile]),
      edges: [
        { from: srcFile, to: { type: "external" as const, name: "outside-git-package" }, raw: "outside-git-package" },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithOuterPackage, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual(["outside-git-package"]);
  });

  it("does not count declared supported-language package dependencies as unresolved imports", () => {
    const projectRoot = makeTempRoot("cg-unresolved-multi-manifest-");
    fs.writeFileSync(path.join(projectRoot, "requirements.txt"), "requests>=2\nclick==8.1.7\n", "utf8");
    fs.writeFileSync(path.join(projectRoot, "requirements.in"), "rich>=13\n", "utf8");
    fs.writeFileSync(
      path.join(projectRoot, "pyproject.toml"),
      [
        "[project]",
        'dependencies = ["httpx>=0.28"]',
        "[tool.poetry.dependencies]",
        'python = "^3.11"',
        'pydantic = "^2.0"',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(projectRoot, "setup.cfg"), "[options]\ninstall_requires =\n    attrs>=23\n", "utf8");
    fs.writeFileSync(
      path.join(projectRoot, "Pipfile"),
      ["[packages]", 'pendulum = "*"', "[dev-packages]", 'pytest = "*"'].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "composer.json"),
      JSON.stringify({
        require: {
          "vendor/pkg": "^1.0.0",
          php: "^8.2",
          "ext-json": "*",
        },
        "require-dev": {
          "vendor/dev-tool": "^1.0.0",
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "Cargo.toml"),
      [
        "[dependencies]",
        'napi = "3"',
        'serde-json = "1"',
        'tree-sitter = "0.25"',
        "[dev-dependencies]",
        'rstest = "0.24"',
        "[build-dependencies]",
        'cc = "1"',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "go.mod"),
      [
        "module example.com/local/module",
        "",
        "require github.com/acme/pkg v1.2.3",
        "require (",
        "\tgithub.com/block/pkg v0.1.0",
        ")",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "build.zig.zon"),
      [
        ".{",
        "    .name = .sample,",
        "    .dependencies = .{",
        "        .known_dep = .{",
        '            .url = "https://example.com/known_dep.tar.gz",',
        "        },",
        '        ."foo-bar" = .{',
        '            .url = "https://example.com/foo-bar.tar.gz",',
        "        },",
        "    },",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "Gemfile"),
      ['source "https://rubygems.org"', 'gem "rails"', "gem 'sidekiq'"].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "sample.gemspec"),
      [
        "Gem::Specification.new do |spec|",
        '  spec.add_dependency "rack"',
        "  spec.add_development_dependency 'rspec'",
        "end",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "pom.xml"),
      [
        "<project><dependencies><dependency>",
        "<groupId>org.slf4j</groupId>",
        "<artifactId>slf4j-api</artifactId>",
        "</dependency></dependencies></project>",
      ].join(""),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "build.gradle"),
      ["dependencies {", '  implementation "com.google.guava:guava:33.0.0-jre"', "}"].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "App.csproj"),
      '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>',
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "vcpkg.json"),
      JSON.stringify({ dependencies: ["fmt", { name: "boost-filesystem" }] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "Package.swift"),
      [
        "let package = Package(",
        '  dependencies: [.package(name: "Alamofire", url: "https://example.com/alamofire.git", from: "5.0.0")]',
        ")",
      ].join("\n"),
      "utf8",
    );
    const pythonFile = path.join(projectRoot, "main.py");
    const phpFile = path.join(projectRoot, "index.php");
    const rustFile = path.join(projectRoot, "lib.rs");
    const goFile = path.join(projectRoot, "main.go");
    const zigFile = path.join(projectRoot, "main.zig");
    const rubyFile = path.join(projectRoot, "main.rb");
    const javaFile = path.join(projectRoot, "Main.java");
    const kotlinFile = path.join(projectRoot, "Main.kt");
    const csharpFile = path.join(projectRoot, "Program.cs");
    const cppFile = path.join(projectRoot, "main.cpp");
    const swiftFile = path.join(projectRoot, "main.swift");
    const graphWithManifests = {
      nodes: new Set([
        pythonFile,
        phpFile,
        rustFile,
        goFile,
        zigFile,
        rubyFile,
        javaFile,
        kotlinFile,
        csharpFile,
        cppFile,
        swiftFile,
      ]),
      edges: [
        { from: pythonFile, to: { type: "external" as const, name: "requests" }, raw: "requests" },
        { from: pythonFile, to: { type: "external" as const, name: "click" }, raw: "click" },
        { from: pythonFile, to: { type: "external" as const, name: "rich" }, raw: "rich" },
        { from: pythonFile, to: { type: "external" as const, name: "httpx" }, raw: "httpx" },
        { from: pythonFile, to: { type: "external" as const, name: "pydantic" }, raw: "pydantic" },
        { from: pythonFile, to: { type: "external" as const, name: "attrs" }, raw: "attrs" },
        { from: pythonFile, to: { type: "external" as const, name: "pendulum" }, raw: "pendulum" },
        { from: pythonFile, to: { type: "external" as const, name: "pytest" }, raw: "pytest" },
        { from: phpFile, to: { type: "external" as const, name: "vendor/pkg" }, raw: "vendor/pkg" },
        { from: phpFile, to: { type: "external" as const, name: "vendor/dev-tool" }, raw: "vendor/dev-tool" },
        { from: rustFile, to: { type: "external" as const, name: "serde_json" }, raw: "serde_json" },
        {
          from: rustFile,
          to: { type: "external" as const, name: "napi::bindgen_prelude" },
          raw: "napi::bindgen_prelude",
        },
        {
          from: rustFile,
          to: { type: "external" as const, name: "tree_sitter::{Language, Parser, Tree}" },
          raw: "tree_sitter::{Language, Parser, Tree}",
        },
        { from: rustFile, to: { type: "external" as const, name: "rstest" }, raw: "rstest" },
        { from: rustFile, to: { type: "external" as const, name: "cc" }, raw: "cc" },
        {
          from: goFile,
          to: { type: "external" as const, name: "github.com/acme/pkg/subpackage" },
          raw: "github.com/acme/pkg/subpackage",
        },
        {
          from: goFile,
          to: { type: "external" as const, name: "github.com/block/pkg/subpackage" },
          raw: "github.com/block/pkg/subpackage",
        },
        {
          from: goFile,
          to: { type: "external" as const, name: "example.com/local/module/internal" },
          raw: "example.com/local/module/internal",
        },
        { from: zigFile, to: { type: "external" as const, name: "known_dep" }, raw: "known_dep" },
        { from: zigFile, to: { type: "external" as const, name: "foo-bar" }, raw: "foo-bar" },
        { from: rubyFile, to: { type: "external" as const, name: "rails" }, raw: "rails" },
        { from: rubyFile, to: { type: "external" as const, name: "sidekiq" }, raw: "sidekiq" },
        { from: rubyFile, to: { type: "external" as const, name: "rack" }, raw: "rack" },
        { from: rubyFile, to: { type: "external" as const, name: "rspec" }, raw: "rspec" },
        { from: javaFile, to: { type: "external" as const, name: "org.slf4j.Logger" }, raw: "org.slf4j.Logger" },
        {
          from: kotlinFile,
          to: { type: "external" as const, name: "com.google.guava.collect" },
          raw: "com.google.guava.collect",
        },
        { from: csharpFile, to: { type: "external" as const, name: "Newtonsoft.Json" }, raw: "Newtonsoft.Json" },
        { from: cppFile, to: { type: "external" as const, name: "fmt/core.h" }, raw: "fmt/core.h" },
        {
          from: cppFile,
          to: { type: "external" as const, name: "boost-filesystem/path.hpp" },
          raw: "boost-filesystem/path.hpp",
        },
        { from: swiftFile, to: { type: "external" as const, name: "Alamofire" }, raw: "Alamofire" },
        { from: pythonFile, to: { type: "external" as const, name: "missing_python" }, raw: "missing_python" },
        { from: phpFile, to: { type: "external" as const, name: "missing/php" }, raw: "missing/php" },
        { from: rustFile, to: { type: "external" as const, name: "missing_crate" }, raw: "missing_crate" },
        {
          from: goFile,
          to: { type: "external" as const, name: "example.com/missing/pkg" },
          raw: "example.com/missing/pkg",
        },
        { from: zigFile, to: { type: "external" as const, name: "missing_zig" }, raw: "missing_zig" },
        { from: rubyFile, to: { type: "external" as const, name: "missing_gem" }, raw: "missing_gem" },
        { from: javaFile, to: { type: "external" as const, name: "org.missing.Type" }, raw: "org.missing.Type" },
        { from: csharpFile, to: { type: "external" as const, name: "Missing.Package" }, raw: "Missing.Package" },
        { from: swiftFile, to: { type: "external" as const, name: "MissingSwift" }, raw: "MissingSwift" },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithManifests, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual([
      "missing_python",
      "missing/php",
      "missing_crate",
      "example.com/missing/pkg",
      "missing_zig",
      "missing_gem",
      "org.missing.Type",
      "Missing.Package",
      "MissingSwift",
    ]);
  });

  it("resets external classifier caches between long-lived analysis runs", () => {
    const projectRoot = makeTempRoot("cg-unresolved-cache-reset-");
    fs.writeFileSync(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      "utf8",
    );
    const srcFile = path.join(projectRoot, "app.ts");
    const graphWithReact = {
      nodes: new Set([srcFile]),
      edges: [{ from: srcFile, to: { type: "external" as const, name: "react" }, raw: "react" }],
    };

    expect(getUnresolvedImports(graphWithReact, { projectRoot })).toEqual([]);
    fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({ dependencies: {} }), "utf8");
    resetExternalClassifierCaches();

    expect(getUnresolvedImports(graphWithReact, { projectRoot }).map((entry) => entry.name)).toEqual(["react"]);
  });

  it("bounds external classifier caches across many roots", () => {
    resetExternalClassifierCaches();
    const tempRoot = makeTempRoot("cg-unresolved-cache-bound-");

    try {
      for (let index = 0; index < 513; index++) {
        const projectRoot = path.join(tempRoot, `project-${index}`);
        fs.mkdirSync(projectRoot);
        fs.writeFileSync(
          path.join(projectRoot, "package.json"),
          JSON.stringify({ dependencies: { [`package-${index}`]: "^1.0.0" } }),
          "utf8",
        );
        const srcFile = path.join(projectRoot, "app.ts");
        getUnresolvedImports(
          {
            nodes: new Set([srcFile]),
            edges: [
              { from: srcFile, to: { type: "external" as const, name: `package-${index}` }, raw: `package-${index}` },
            ],
          },
          { projectRoot },
        );
      }

      const stats = getExternalClassifierCacheStats();
      expect(stats.dependencyManifests).toBeLessThanOrEqual(512);
      expect(stats.declaredPackageContexts).toBeLessThanOrEqual(512);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("does not count supported-language stdlib and URL externals as unresolved imports", () => {
    const projectRoot = makeTempRoot("cg-unresolved-stdlib-");
    const graphWithStdlib = {
      nodes: new Set([
        path.join(projectRoot, "main.py"),
        path.join(projectRoot, "main.go"),
        path.join(projectRoot, "main.rb"),
        path.join(projectRoot, "script.rake"),
        path.join(projectRoot, "main.zig"),
        path.join(projectRoot, "lib.rs"),
        path.join(projectRoot, "Main.java"),
        path.join(projectRoot, "Main.kt"),
        path.join(projectRoot, "Program.cs"),
        path.join(projectRoot, "main.swift"),
        path.join(projectRoot, "main.c"),
        path.join(projectRoot, "main.cpp"),
        path.join(projectRoot, "style.css"),
      ]),
      edges: [
        { from: path.join(projectRoot, "main.py"), to: { type: "external" as const, name: "pathlib" }, raw: "pathlib" },
        { from: path.join(projectRoot, "main.go"), to: { type: "external" as const, name: "fmt" }, raw: "fmt" },
        { from: path.join(projectRoot, "main.rb"), to: { type: "external" as const, name: "json" }, raw: "json" },
        { from: path.join(projectRoot, "script.rake"), to: { type: "external" as const, name: "json" }, raw: "json" },
        { from: path.join(projectRoot, "main.zig"), to: { type: "external" as const, name: "std" }, raw: "std" },
        {
          from: path.join(projectRoot, "lib.rs"),
          to: { type: "external" as const, name: "std::collections" },
          raw: "std::collections",
        },
        {
          from: path.join(projectRoot, "Main.java"),
          to: { type: "external" as const, name: "java.util.List" },
          raw: "java.util.List",
        },
        {
          from: path.join(projectRoot, "Main.kt"),
          to: { type: "external" as const, name: "kotlin.collections.List" },
          raw: "kotlin.collections.List",
        },
        {
          from: path.join(projectRoot, "Program.cs"),
          to: { type: "external" as const, name: "System" },
          raw: "System",
        },
        {
          from: path.join(projectRoot, "main.swift"),
          to: { type: "external" as const, name: "Foundation" },
          raw: "Foundation",
        },
        { from: path.join(projectRoot, "main.c"), to: { type: "external" as const, name: "stdio.h" }, raw: "stdio.h" },
        { from: path.join(projectRoot, "main.cpp"), to: { type: "external" as const, name: "vector" }, raw: "vector" },
        {
          from: path.join(projectRoot, "style.css"),
          to: { type: "external" as const, name: "https://example.com/app.css" },
          raw: "https://example.com/app.css",
        },
        {
          from: path.join(projectRoot, "main.py"),
          to: { type: "external" as const, name: "missing_module" },
          raw: "missing_module",
        },
      ],
    };

    const unresolved = getUnresolvedImports(graphWithStdlib, { projectRoot });

    expect(unresolved.map((entry) => entry.name)).toEqual(["missing_module"]);
  });

  it("does not count resolved Rust crate-relative modules as unresolved imports", async () => {
    const projectRoot = makeTempRoot("cg-unresolved-rust-crate-");
    const sourceRoot = path.join(projectRoot, "src");
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(
      path.join(sourceRoot, "lib.rs"),
      "mod languages;\nmod query;\n#[cfg(test)]\nmod tests;\nuse crate::languages::language_for_id;\n",
      "utf8",
    );
    fs.writeFileSync(path.join(sourceRoot, "languages.rs"), "pub fn language_for_id() {}\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "query.rs"), "pub fn execute_query_cached() {}\n", "utf8");
    fs.writeFileSync(
      path.join(sourceRoot, "tests.rs"),
      "use super::{language_for_id};\nuse crate::query::{execute_query_cached};\n",
      "utf8",
    );

    const files = ["lib.rs", "languages.rs", "query.rs", "tests.rs"].map((file) => path.join(sourceRoot, file));
    const graph = await collectGraph(projectRoot, files);

    expect(getUnresolvedImports(graph, { projectRoot })).toEqual([]);
    expect(
      graph.edges.some(
        (edge) => edge.from.endsWith("tests.rs") && edge.to.type === "file" && edge.to.path.endsWith("query.rs"),
      ),
    ).toBeTruthy();
  });

  it("excludes Rust cfg-test modules from production cycle edges", async () => {
    const projectRoot = makeTempRoot("cg-rust-cfg-test-cycles-");
    const sourceRoot = path.join(projectRoot, "src");
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(
      path.join(sourceRoot, "lib.rs"),
      [
        "mod duplicate_tokens;",
        "#[cfg(test)]",
        "mod tests;",
        "",
        "pub fn tokenize_duplicate_source() {",
        "    duplicate_tokens::tokenize_duplicate_source();",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceRoot, "duplicate_tokens.rs"),
      [
        "pub fn tokenize_duplicate_source() {}",
        "",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::tokenize_duplicate_source;",
        "",
        "    mod nested {",
        "        use super::super::tokenize_duplicate_source;",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceRoot, "tests.rs"),
      "use super::{tokenize_duplicate_source};\nuse crate::duplicate_tokens;\n",
      "utf8",
    );

    const libFile = path.join(sourceRoot, "lib.rs");
    const duplicateFile = path.join(sourceRoot, "duplicate_tokens.rs");
    const testsFile = path.join(sourceRoot, "tests.rs");
    const graph = await collectGraph(projectRoot, [libFile, duplicateFile, testsFile]);

    expect(
      graph.edges.some((edge) => edge.from.endsWith("lib.rs") && edge.to.type === "file" && edge.to.path === testsFile),
    ).toBe(false);
    expect(
      graph.edges.some((edge) => edge.from === duplicateFile && edge.to.type === "file" && edge.to.path === libFile),
    ).toBe(false);
    expect(findDetailedCycles(graph)).toEqual([]);
  });

  it("uses statement offsets when classifying duplicate Rust cfg-test statements", () => {
    const source = [
      "use crate::helper::shared;",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use crate::helper::shared;",
      "}",
      "",
      "#[cfg(test)]",
      "mod test_helpers;",
      "",
      "mod production_helpers;",
      "",
    ].join("\n");
    const productionUseIndex = source.indexOf("use crate::helper::shared;");
    const testUseIndex = source.lastIndexOf("use crate::helper::shared;");
    const testModuleIndex = source.indexOf("mod test_helpers;");
    const productionModuleIndex = source.indexOf("mod production_helpers;");

    expect(isRustCfgTestStatement(source, "use crate::helper::shared;", productionUseIndex)).toBe(false);
    expect(isRustCfgTestStatement(source, "use crate::helper::shared;", testUseIndex)).toBe(true);
    expect(isRustCfgTestStatement(source, "mod test_helpers;", testModuleIndex)).toBe(true);
    expect(isRustCfgTestStatement(source, "mod production_helpers;", productionModuleIndex)).toBe(false);

    const adjacent = [
      "#[cfg(test)]",
      '#[path = "tests.rs"]',
      "mod tests;",
      '#[path = "real.rs"]',
      "mod other;",
      "",
    ].join("\n");
    expect(isRustCfgTestStatement(adjacent, "mod tests;", adjacent.indexOf("mod tests;"))).toBe(true);
    expect(isRustCfgTestStatement(adjacent, "mod other;", adjacent.indexOf("mod other;"))).toBe(false);
  });

  it("resolves Rust super imports from mod.rs files against the parent module directory", async () => {
    const projectRoot = makeTempRoot("cg-rust-super-mod-");
    const sourceRoot = path.join(projectRoot, "src");
    const nestedRoot = path.join(sourceRoot, "a");
    fs.mkdirSync(nestedRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(sourceRoot, "lib.rs"), "mod a;\nmod b;\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "b.rs"), "pub fn root_b() {}\n", "utf8");
    fs.writeFileSync(path.join(nestedRoot, "mod.rs"), "mod b;\nuse super::b;\n", "utf8");
    fs.writeFileSync(path.join(nestedRoot, "b.rs"), "pub fn nested_b() {}\n", "utf8");

    const nestedModule = path.join(nestedRoot, "mod.rs");
    const resolvedSuperModule = await resolveRustImportPath(projectRoot, nestedModule, "super::b");
    const resolvedSelfModule = await resolveRustImportPath(projectRoot, nestedModule, "self::b");
    const files = ["lib.rs", "b.rs", "a/mod.rs", "a/b.rs"].map((file) => path.join(sourceRoot, file));
    const graph = await collectGraph(projectRoot, files);

    expect(resolvedSuperModule?.replace(/\\/g, "/")).toMatch(/\/src\/b\.rs$/);
    expect(resolvedSelfModule?.replace(/\\/g, "/")).toMatch(/\/src\/a\/b\.rs$/);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("a/mod.rs") &&
          edge.raw === "super::b" &&
          edge.to.type === "file" &&
          edge.to.path.endsWith("src/b.rs"),
      ),
    ).toBeTruthy();
  });

  it("resolves nested inline #[path] modules to the attributed file instead of a crate-root decoy", async () => {
    const projectRoot = makeTempRoot("cg-rust-inline-path-graph-");
    const sourceRoot = path.join(projectRoot, "src");
    fs.mkdirSync(path.join(sourceRoot, "nested"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(
      path.join(sourceRoot, "lib.rs"),
      ["mod nested {", '    #[path = "custom.rs"]', "    pub mod external;", "}", ""].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(sourceRoot, "nested", "custom.rs"), "pub fn from_custom() {}\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "external.rs"), "pub fn from_external() {}\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "custom.rs"), "pub fn from_root_custom() {}\n", "utf8");

    const libFile = path.join(sourceRoot, "lib.rs");
    const attributed = path.join(sourceRoot, "nested", "custom.rs");
    const decoy = path.join(sourceRoot, "external.rs");
    const graph = await collectGraph(projectRoot, [libFile, attributed, decoy, path.join(sourceRoot, "custom.rs")]);

    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("lib.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/nested/custom.rs"),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("lib.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/src/external.rs"),
      ),
    ).toBe(false);
  });

  it("omits cfg(test) #[path] modules from graph edges while keeping production #[path] modules", async () => {
    const projectRoot = makeTempRoot("cg-rust-cfg-path-graph-");
    const sourceRoot = path.join(projectRoot, "src");
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(
      path.join(sourceRoot, "lib.rs"),
      [
        "mod production;",
        "#[cfg(test)]",
        '#[path = "tests.rs"]',
        "mod tests;",
        '#[path = "real.rs"]',
        "mod other;",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(sourceRoot, "production.rs"), "pub struct Prod;\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "tests.rs"), "pub fn t() {}\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "real.rs"), "pub fn r() {}\n", "utf8");

    const libFile = path.join(sourceRoot, "lib.rs");
    const testsFile = path.join(sourceRoot, "tests.rs");
    const realFile = path.join(sourceRoot, "real.rs");
    const productionFile = path.join(sourceRoot, "production.rs");
    const graph = await collectGraph(projectRoot, [libFile, testsFile, realFile, productionFile]);

    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("lib.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/src/tests.rs"),
      ),
    ).toBe(false);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("lib.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/src/real.rs"),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("lib.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/src/production.rs"),
      ),
    ).toBe(true);
  });

  it("resolves super from a nested #[path] module against the declaring module rather than a crate-root decoy", async () => {
    const projectRoot = makeTempRoot("cg-rust-path-super-graph-");
    const sourceRoot = path.join(projectRoot, "src");
    fs.mkdirSync(path.join(sourceRoot, "a"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(sourceRoot, "lib.rs"), "mod a;\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "a.rs"), '#[path = "custom.rs"]\nmod child;\npub mod sibling;\n', "utf8");
    fs.writeFileSync(path.join(sourceRoot, "custom.rs"), "use super::sibling;\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "a", "sibling.rs"), "pub fn from_sibling() {}\n", "utf8");
    fs.writeFileSync(path.join(sourceRoot, "sibling.rs"), "pub fn from_root_sibling() {}\n", "utf8");

    const custom = path.join(sourceRoot, "custom.rs");
    const sibling = path.join(sourceRoot, "a", "sibling.rs");
    const decoy = path.join(sourceRoot, "sibling.rs");
    const resolvedSuper = await resolveRustImportPath(projectRoot, custom, "super::sibling");
    const files = [path.join(sourceRoot, "lib.rs"), path.join(sourceRoot, "a.rs"), custom, sibling, decoy];
    const graph = await collectGraph(projectRoot, files);

    expect(resolvedSuper?.replace(/\\/g, "/")).toBe(sibling.replace(/\\/g, "/"));
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("custom.rs") &&
          edge.raw === "super::sibling" &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/a/sibling.rs"),
      ),
    ).toBe(true);
    expect(
      graph.edges.some(
        (edge) =>
          edge.from.endsWith("custom.rs") &&
          edge.to.type === "file" &&
          edge.to.path.replace(/\\/g, "/").endsWith("/src/sibling.rs"),
      ),
    ).toBe(false);
  });

  it("should get hotspots", () => {
    const { root, graph } = makeBasicGraph();
    const hotspots = getHotspots(graph);
    expect(hotspots.length).toBe(2);
    expect(hotspots[0].file).toBe(path.join(root, "b.ts"));
    expect(hotspots[0].fanIn).toBe(1);
  });

  it("should limit and filter hotspots by include roots", () => {
    const root = makeTempRoot("cg-graph-report-hotspots-");
    const scopedGraph = {
      nodes: new Set([
        path.join(root, "src", "a.ts"),
        path.join(root, "src", "b.ts"),
        path.join(root, "src", "c.ts"),
        path.join(root, "tests", "spec.ts"),
      ]),
      edges: [
        {
          from: path.join(root, "src", "a.ts"),
          to: { type: "file" as const, path: path.join(root, "src", "b.ts") },
          raw: "./b",
        },
        {
          from: path.join(root, "src", "c.ts"),
          to: { type: "file" as const, path: path.join(root, "src", "b.ts") },
          raw: "./b",
        },
        {
          from: path.join(root, "tests", "spec.ts"),
          to: { type: "file" as const, path: path.join(root, "src", "a.ts") },
          raw: "../src/a",
        },
      ],
    };

    const hotspots = getHotspots(scopedGraph, {
      includeRoots: [path.join(root, "src")],
      limit: 2,
    });

    expect(hotspots).toEqual([
      {
        file: path.join(root, "src", "b.ts"),
        fanIn: 2,
        fanOut: 0,
        score: 4,
      },
      {
        file: path.join(root, "src", "a.ts"),
        fanIn: 0,
        fanOut: 1,
        score: 1,
      },
    ]);
  });

  it.each(["rust", "typescript"])("counts each neighbor of a file once (engine '%s')", async (engine) => {
    vi.stubEnv("CODEGRAPH_ENGINE", engine);
    const root = makeTempRoot("cg-graph-report-neighbors-");
    const files = {
      "lib.ts":
        'import { one } from "./next";\nexport type Row = { id: number };\nexport const row: Row = { id: one };\n',
      "next.ts": 'import type { Row } from "./lib";\nexport const one = 1;\nexport type Rows = Row[];\n',
      "mixed.ts": 'import { type Row, row } from "./lib";\nexport const rows: Row[] = [row];\n',
      "twice.ts":
        'import type { Row } from "./lib";\nimport { row } from "./lib";\nimport { one } from "./next";\n' +
        'import type { Kit } from "kit";\nimport { kit } from "kit";\nexport const all: [Row, Kit] = [row, kit(one)];\n',
    };
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
    const { graph } = await buildProjectIndex(root, { cache: "off", logLevel: "silent" });
    const counted = getHotspots(graph).map(({ file, fanIn, fanOut }) => [path.basename(file), fanIn, fanOut]);
    // Several edges lead from `twice.ts` to `lib.ts` and to the package.
    expect(graph.edges.filter(({ from }) => path.basename(from) === "twice.ts")).toHaveLength(5);
    expect(Object.fromEntries(counted.map(([file, ...counts]) => [file, counts]))).toEqual({
      "lib.ts": [3, 1],
      "next.ts": [2, 1],
      "mixed.ts": [0, 1],
      "twice.ts": [0, 3],
    });
    expect(findDetailedCycles(graph)).toMatchObject([{ fileCount: 2, fanInFromOutside: 2 }]);
  });

  it("should ignore non-finite hotspot limits", () => {
    const { graph } = makeBasicGraph();
    expect(getHotspots(graph, { limit: Number.NaN })).toEqual(getHotspots(graph));
    expect(getHotspots(graph, { limit: Number.POSITIVE_INFINITY })).toEqual(getHotspots(graph));
  });

  it("should get API surface", () => {
    const root = makeTempRoot("cg-graph-report-api-");
    const file = path.join(root, "a.ts");
    const mockIndex = makeTestProjectIndex({
      byFile: new Map([
        [
          file,
          {
            file,
            exports: [
              {
                type: "local" as const,
                exportedAs: "foo",
                target: {
                  localName: "foo",
                  kind: SymbolKind.Function,
                  range: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
                  file,
                },
              },
            ],
            imports: [],
            locals: [],
          },
        ],
      ]),
    });
    const api = getApiSurface(mockIndex);
    expect(api.length).toBe(1);
    expect(api[0].file).toBe(file);
    expect(api[0].exports[0].exportedAs).toBe("foo");
  });

  it("should handle complex re-export chains in apisurface", () => {
    const root = makeTempRoot("cg-graph-report-api-chain-");
    const libFile = path.join(root, "lib.ts");
    const barrelFile = path.join(root, "barrel.ts");
    const mockIndex = makeTestProjectIndex({
      byFile: new Map<string, ModuleIndex>([
        [
          libFile,
          {
            file: libFile,
            exports: [
              {
                type: "local" as const,
                exportedAs: "base",
                target: {
                  localName: "base",
                  kind: SymbolKind.Variable,
                  file: libFile,
                  range: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
                },
              },
            ],
            imports: [],
            locals: [],
          },
        ],
        [
          barrelFile,
          {
            file: barrelFile,
            exports: [
              { type: "reexport" as const, exportedAs: "aliased", fromModule: libFile, sourceSpecifier: "base" },
              { type: "exportStar" as const, fromModule: libFile, sourceSpecifier: "*" },
            ],
            imports: [],
            locals: [],
          },
        ],
      ]),
    });
    const api = getApiSurface(mockIndex);
    const barrel = api.find((a) => a.file === barrelFile);
    expect(barrel).toBeDefined();
    expect(barrel!.exports.some((e) => e.exportedAs === "aliased" && e.kind === "reexport")).toBe(true);
    expect(barrel!.exports.some((e) => e.kind === "exportStar")).toBe(true);
  });
});
