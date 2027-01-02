import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, findReferences, goToDefinition } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { cppFilesWithUnboundModuleImport } from "../src/indexer/cpp-module-importers.js";
import { __querySyntaxCacheStatsForTests } from "../src/indexer/parsed-cache.js";
import type { BuildOptions, BuildReport } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import {
  UNDOUBTED,
  coverageAt,
  doubtedBy,
  renameAt,
  renameDoubtAt,
  unaccountedAt,
} from "./helpers/cpp-ambiguous-module.js";
import { PREFERS_RUST, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  probeAnswers,
  requestAt,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
  type ProbeSites,
  type ProbedAnswers,
  type Site,
} from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

/** Two declarers of module `shared`, and a decoy module with the same function name. */
const DECLARERS = {
  "alpha.cppm": "export module shared;\nexport int greet() { return 1; }\n",
  "beta.cppm": "export module shared;\nexport int greet() { return 2; }\n",
  "decoy.cppm": "export module other;\nexport int greet() { return 3; }\n",
};
/** Imports of other languages that spell `shared`, each with the same unbound star binding as a C++ `import shared;`. */
const FOREIGN_IMPORTERS = {
  "script.py": "from shared import *\n\ndef use():\n    return greet()\n",
  "Consumer.cs": "using shared;\n\nclass Consumer { int M() => 1; }\n",
  "App.swift": "import shared\n",
  "main.go": 'package main\n\nimport . "shared"\n',
  "Lib.java": "package lib;\n\nimport shared.*;\n\nclass Lib {}\n",
  "lib.kt": "package lib\n\nimport shared.*\n",
  "task.rb": "require 'shared'\n",
};
/** The C++ importers: a source file, and a header that parses as C++ by its `import`. */
const CPP_IMPORTERS = {
  "main.cpp": "import shared;\nint use() { return greet(); }\n",
  "second.hpp": "#pragma once\nimport shared;\ninline int second() { return greet(); }\n",
};
/** Importers whose `import` sits under a preprocessor conditional, which no macro expansion decides here. */
const CONDITIONAL_IMPORTERS = {
  "if.cpp": "#if 1\nimport shared;\n#endif\nint a() { return greet(); }\n",
  "ifdef.hpp": "#ifdef FEATURE\nimport shared;\n#endif\ninline int b() { return greet(); }\n",
  "guarded.hpp":
    "#ifndef GUARDED_HPP\n#define GUARDED_HPP\nimport shared;\ninline int c() { return greet(); }\n#endif\n",
  "else.cpp": "#if defined(FEATURE)\nint other();\n#else\nimport shared;\n#endif\n",
};
/** Imports of a header unit, which name a header and never the module spelled the same. */
const HEADER_UNIT_IMPORTERS = {
  "quoted.cpp": 'import "shared";\nint q() { return 0; }\n',
  "angled.cpp": "import <shared>;\nint a() { return 0; }\n",
  "file.cpp": 'import "shared.hpp";\nint f() { return 0; }\n',
};
const ALPHA = { file: "alpha.cppm", line: 2, token: "greet" };
const BETA = { file: "beta.cppm", line: 2, token: "greet" };
const DECOY = { file: "decoy.cppm", line: 2, token: "greet" };
const UNSAFE_RENAME = { safe: false, reasons: ["unresolved_reference"] };
const AMBIGUOUS_CALL = "main.cpp:2:20";

describe("which imports make the references of a twice-declared C++ module partial", () => {
  it("ignores the star import of any other language that spells the module", async () => {
    const root = await roots.create("cg-cpp-module-foreign-importers-");
    await writeFiles(root, { ...DECLARERS, ...FOREIGN_IMPORTERS });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA, DECOY]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(UNDOUBTED);
      expect(await renameAt(root, snapshot, site), site.file).toEqual({ safe: true, reasons: [] });
    }
  });

  it("names only the C++ importers, a header among them, beside foreign imports of the same spelling", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-mixed-importers-");
    await writeFiles(root, { ...DECLARERS, ...FOREIGN_IMPORTERS, ...CPP_IMPORTERS });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("main.cpp", "second.hpp"));
      expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
  });

  it("names an importer whose import a preprocessor conditional guards, whatever the branch", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-conditional-importers-");
    await writeFiles(root, { ...DECLARERS, ...CONDITIONAL_IMPORTERS });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(
        doubtedBy("else.cpp", "guarded.hpp", "if.cpp", "ifdef.hpp"),
      );
      expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt("guarded.hpp:4:25"));
  });

  it("names a conditional importer beside an unconditional one", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-conditional-control-");
    await writeFiles(root, { ...DECLARERS, ...CPP_IMPORTERS, "if.cpp": CONDITIONAL_IMPORTERS["if.cpp"] });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("if.cpp", "main.cpp", "second.hpp"));
    }
  });

  it("leaves out a header-unit import, even one that spells the module", async () => {
    const root = await roots.create("cg-cpp-module-header-unit-importers-");
    await writeFiles(root, { ...DECLARERS, ...HEADER_UNIT_IMPORTERS });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA, DECOY]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(UNDOUBTED);
      expect(await renameAt(root, snapshot, site), site.file).toEqual({ safe: true, reasons: [] });
    }
  });

  it("names a `.h` header as the only importer, which only its import tells from C", async () => {
    const root = await roots.create("cg-cpp-module-header-importer-");
    await writeFiles(root, {
      ...DECLARERS,
      "header.h": "import shared;\nint h();\n",
      "plain.h": "int plain();\n",
      "c_user.c": '#include "plain.h"\nint c_user(void) { return plain(); }\n',
    });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("header.h"));
    }
  });
});

/**
 * A module interface in a `.h` header: the extension classifies it as C, and only its content (a `namespace`) says it is
 * C++, so only its parse tells which language declares the module. The resolver reads only the two source declarers, so
 * an `import shared;` binds neither of them.
 */
const HEADER_DECLARERS = {
  "alpha.h":
    "export module shared;\nexport int greet() { return 1; }\nnamespace detail { int helper() { return 4; } }\n",
  "beta.cppm": DECLARERS["beta.cppm"],
  "gamma.cppm": "export module shared;\nexport int greet() { return 4; }\n",
  "decoy.cppm": DECLARERS["decoy.cppm"],
};
const HEADER_ALPHA = { file: "alpha.h", line: 2, token: "greet" };
const GAMMA = { file: "gamma.cppm", line: 2, token: "greet" };

describe("a twice-declared C++ module that a `.h` header declares", () => {
  it("ignores the star import of any other language, as it does beside a source declarer", async () => {
    const root = await roots.create("cg-cpp-module-header-declarer-foreign-");
    await writeFiles(root, { ...HEADER_DECLARERS, ...FOREIGN_IMPORTERS });
    const snapshot = await coldSnapshot(root);
    for (const site of [HEADER_ALPHA, BETA, GAMMA, DECOY]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(UNDOUBTED);
      expect(await renameAt(root, snapshot, site), site.file).toEqual({ safe: true, reasons: [] });
    }
  });

  it("names only the C++ importers, a `.h` header among them, beside foreign imports of the same spelling", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-module-header-declarer-mixed-");
    await writeFiles(root, {
      ...HEADER_DECLARERS,
      ...FOREIGN_IMPORTERS,
      ...CPP_IMPORTERS,
      "header.h": "import shared;\nint h();\n",
    });
    const snapshot = await coldSnapshot(root);
    for (const site of [HEADER_ALPHA, BETA, GAMMA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(
        doubtedBy("header.h", "main.cpp", "second.hpp"),
      );
      expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
  });

  it("answers the same where the extension maps `.h` to C++", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-header-declarer-mapped-");
    await writeFiles(root, { ...HEADER_DECLARERS, ...FOREIGN_IMPORTERS, ...CPP_IMPORTERS });
    const snapshot = await coldSnapshot(root, { languageExtensions: { ".h": "cpp" } });
    for (const site of [HEADER_ALPHA, BETA, GAMMA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("main.cpp", "second.hpp"));
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
  });

  it("answers from a reopened disk cache that parsed nothing, and names an importer added after it", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-header-declarer-reopened-");
    const cacheDir = await roots.create("cg-cpp-module-header-declarer-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    const files = { ...HEADER_DECLARERS, ...FOREIGN_IMPORTERS };
    await writeFiles(root, files);
    try {
      await buildProjectIndexIncremental(root, options);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const reopened = await buildProjectIndexIncremental(root, { ...options, report });
      const total = Object.keys(files).length;
      expect(report.files).toMatchObject({ total, cached: total, parsed: 0 });
      const snapshot = await snapshotOf(root, reopened);
      for (const site of [HEADER_ALPHA, BETA, GAMMA, DECOY]) {
        expect(await coverageAt(root, snapshot, site), site.file).toEqual(UNDOUBTED);
        expect(await renameAt(root, snapshot, site), site.file).toEqual({ safe: true, reasons: [] });
      }
      // A C++ importer is the only file that makes the header's declaration doubtful, not the Python one beside it.
      await writeFiles(root, { "main.cpp": CPP_IMPORTERS["main.cpp"] });
      const updated = await snapshotOf(root, await buildProjectIndexIncremental(root, options));
      const cold = await coldSnapshot(root);
      for (const site of [HEADER_ALPHA, BETA, GAMMA]) {
        expect(await coverageAt(root, updated, site), site.file).toEqual(doubtedBy("main.cpp"));
        expect(await coverageAt(root, updated, site), site.file).toEqual(await coverageAt(root, cold, site));
      }
      expect(await coverageAt(root, updated, DECOY)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});

describe("an Objective-C++ `@import` in a file whose extension maps to C++", () => {
  const OBJECTIVE_CPP = { "obj.mm": "@import shared;\nint mm() { return 0; }\n" };
  const MAPPED = { languageExtensions: { ".mm": "cpp" } };

  it("counts like an `import` of the module, a limit: the parser recovers `@` as an error and the index holds no position", async () => {
    const root = await roots.create("cg-cpp-module-objective-cpp-");
    // The same unresolved star binding as `import shared;` in `cpp.mm`; nothing the index holds tells the two apart.
    await writeFiles(root, { ...DECLARERS, ...OBJECTIVE_CPP, "cpp.mm": "import shared;\nint cpp() { return 0; }\n" });
    const snapshot = await coldSnapshot(root, MAPPED);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("cpp.mm", "obj.mm"));
      expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
    }
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(UNDOUBTED);
  });

  it("is no importer where the extension does not map to C++", async () => {
    const root = await roots.create("cg-cpp-module-objective-cpp-unmapped-");
    await writeFiles(root, { ...DECLARERS, ...OBJECTIVE_CPP });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA, DECOY]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(UNDOUBTED);
      expect(await renameAt(root, snapshot, site), site.file).toEqual({ safe: true, reasons: [] });
    }
  });
});

describe("a module that a facade re-exports", () => {
  it("names the facade as the importer, and no call reaches either declaration through it", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-facade-");
    // `facade.cppm` is the only file that imports `shared`; `main.cpp` imports the facade, which has one declarer.
    await writeFiles(root, {
      ...DECLARERS,
      "facade.cppm": "export module facade;\nexport import shared;\nexport int facadeApi() { return greet(); }\n",
      "main.cpp": "import facade;\nint use() { return greet() + facadeApi(); }\n",
    });
    const snapshot = await coldSnapshot(root);
    for (const site of [ALPHA, BETA]) {
      expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("facade.cppm"));
      expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
    }
    const unresolvedCall = "facade.cppm:3:33";
    expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt(unresolvedCall));
    expect(await renameAt(root, snapshot, DECOY)).toEqual(renameDoubtAt(unresolvedCall));
    const answers = await probeAnswers(root, snapshot, {
      uses: [
        { file: "facade.cppm", line: 3, token: "greet" },
        { file: "main.cpp", line: 2, token: "greet" },
        { file: "main.cpp", line: 2, token: "facadeApi" },
      ],
      declarations: [ALPHA, BETA, DECOY],
      rename: true,
    });
    // Both `greet` calls stay unresolved, with no edge to any declaration; the facade's own function resolves.
    expect(answers.gotos).toEqual(["not_found", "not_found", "facade.cppm:3:12"]);
    expect(answers.calls).toEqual(["main.cpp:use -> facade.cppm:facadeApi @main.cpp:2:30"]);
    expect(answers.references).toEqual([
      { coverage: "partial", sites: ["alpha.cppm:2:12"] },
      { coverage: "partial", sites: ["beta.cppm:2:12"] },
      { coverage: "partial", sites: ["decoy.cppm:2:12"], unaccountedOccurrence: unresolvedCall },
    ]);
    expect(answers.renames).toEqual([
      { safe: false, sites: ["alpha.cppm:2:12"] },
      { safe: false, sites: ["beta.cppm:2:12"] },
      { safe: false, sites: ["decoy.cppm:2:12"] },
    ]);
  });
});

/** How many files the first `findReferences` of `site` reads into the query syntax cache of a freshly built index. */
async function filesReadByFirstQuery(root: string, site: Site): Promise<number> {
  const index = await buildProjectIndex(root, { cache: "off", threads: 1, logLevel: "silent" });
  const before = __querySyntaxCacheStatsForTests(index).sourceIdentityEntries;
  const result = await findReferences(index, await requestAt(root, site));
  if (result.status !== "ok") throw new Error(`${site.file}: ${result.reason}`);
  return __querySyntaxCacheStatsForTests(index).sourceIdentityEntries - before;
}

describe("what the first references query of a twice-declared C++ module reads", () => {
  const importers = (module: string) =>
    Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `use${index}.cpp`,
        `import ${module};\nint use${index}() { return greet(); }\n`,
      ]),
    );

  // The surrounding tests ask both readers for public importer coverage; only the older reader reparses at query time.
  it.runIf(!PREFERS_RUST)("attributes ambiguous importers without reading them for the occurrence proof", async () => {
    const ambiguous = await roots.create("cg-cpp-module-reads-ambiguous-");
    await writeFiles(ambiguous, { ...DECLARERS, ...importers("shared") });
    const control = await roots.create("cg-cpp-module-reads-control-");
    // The same importers of a module with one declarer: no importer links the queried declaration either way.
    await writeFiles(control, { ...DECLARERS, ...importers("other") });
    const controlReads = await filesReadByFirstQuery(control, ALPHA);
    const ambiguousReads = await filesReadByFirstQuery(ambiguous, ALPHA);
    // The single-declarer control has no earlier guard, so the proof must read the same-name tokens.
    expect(ambiguousReads).toBeLessThan(8);
    expect(controlReads).toBeGreaterThan(ambiguousReads);
    // The importers are still all named.
    expect(await coverageAt(ambiguous, await coldSnapshot(ambiguous), ALPHA)).toEqual(
      doubtedBy(...Array.from({ length: 8 }, (_, index) => `use${index}.cpp`)),
    );
  });
});

describe("which imports a reopened disk cache keeps", () => {
  it("answers the same from a cache that parsed nothing, and still leaves the foreign imports out", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-importers-reopened-");
    const cacheDir = await roots.create("cg-cpp-module-importers-reopened-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    const files = { ...DECLARERS, ...FOREIGN_IMPORTERS, ...CPP_IMPORTERS };
    await writeFiles(root, files);
    try {
      await buildProjectIndexIncremental(root, options);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const reopened = await buildProjectIndexIncremental(root, { ...options, report });
      // Every module row came from the disk cache: the importers below are read from restored rows, not from a parse.
      const total = Object.keys(files).length;
      expect(report.files).toMatchObject({ total, cached: total, parsed: 0 });
      const snapshot = await snapshotOf(root, reopened);
      const cold = await coldSnapshot(root);
      for (const site of [ALPHA, BETA]) {
        expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("main.cpp", "second.hpp"));
        expect(await coverageAt(root, snapshot, site), site.file).toEqual(await coverageAt(root, cold, site));
        expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
      }
      expect(await coverageAt(root, snapshot, DECOY)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });

  it("keeps answering from a reopened index after an importer, and a foreign file, vanish from disk", async () => {
    useTypeScriptEngine("the place of a doubt");
    const root = await roots.create("cg-cpp-module-importers-stale-");
    const cacheDir = await roots.create("cg-cpp-module-importers-stale-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    const files = { ...DECLARERS, ...FOREIGN_IMPORTERS, ...CPP_IMPORTERS };
    await writeFiles(root, files);
    try {
      await buildProjectIndexIncremental(root, options);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      // A session serves the index as it stands: it does not rebuild when the tree changes under it.
      const session = createAgentSession({ root, buildOptions: options, freshness: { policy: "manual" } });
      const snapshot = await session.loadProject({ symbolGraph: "skip" });
      expect(snapshot.buildReport?.files).toMatchObject({ cached: Object.keys(files).length, parsed: 0 });
      // A consumer has navigated to the declaration before the tree changes under it.
      expect((await goToDefinition(snapshot.index, await requestAt(root, ALPHA))).status).toBe("ok");
      await fsp.rm(path.join(root, "main.cpp"));
      await fsp.rm(path.join(root, "script.py"));
      // The lost importer stays in the doubt a stale index holds; nothing reads it, and the query does not fail.
      for (const site of [ALPHA, BETA]) {
        expect(await coverageAt(root, snapshot, site), site.file).toEqual(doubtedBy("main.cpp", "second.hpp"));
        expect(await renameAt(root, snapshot, site), site.file).toEqual(UNSAFE_RENAME);
      }
      session.invalidate();
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });

  // cppFilesWithUnboundModuleImport belongs to the older reader; the stale-index test above checks both readers.
  it.runIf(!PREFERS_RUST).each([
    { kind: "source file", declarers: DECLARERS, file: "alpha.cppm" },
    { kind: "`.h` header", declarers: HEADER_DECLARERS, file: "alpha.h" },
  ])("keeps a declaration doubtful when its own $kind vanished before anything read it", async (declarer) => {
    const root = await roots.create("cg-cpp-module-importers-declarer-gone-");
    const cacheDir = await roots.create("cg-cpp-module-importers-declarer-gone-cache-");
    const options: BuildOptions = { cache: "disk", cacheDir, threads: 1, logLevel: "silent" };
    await writeFiles(root, { ...declarer.declarers, ...CPP_IMPORTERS });
    try {
      await buildProjectIndexIncremental(root, options);
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      const reopened = await buildProjectIndexIncremental(root, options);
      const declaring = [...reopened.byFile.values()].find((entry) => path.basename(entry.file) === declarer.file);
      const definition = declaring?.locals.find((local) => local.localName === "greet");
      if (!definition) throw new Error(`${declarer.file} lost its declaration`);
      await fsp.rm(path.join(root, declarer.file));
      // The file cannot say whether the module exports the declaration, nor, for a header, which language declares it, so
      // the declaration stays in every importer's doubt.
      const files = await cppFilesWithUnboundModuleImport(reopened, definition, [], []);
      expect(files.map((file) => normalizePath(path.relative(root, file))).sort()).toEqual(["main.cpp", "second.hpp"]);
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
});

/**
 * A module whose export and whose importer sit under preprocessor conditionals, no macro expansion of which decides
 * here. `details::greet` is the module's own private function that spells the export, `decoy.cppm` declares another
 * module with the same function name, and `neighbor.cpp` imports that module.
 */
const GUARDED = {
  "alpha.cppm": [
    "export module shared;",
    "#if 1",
    "export int greet() { return 1; }",
    "namespace details { int greet() { return 3; } }",
    "#endif",
    "export int own() { return greet() + details::greet(); }",
    "",
  ].join("\n"),
  "beta.cppm": DECLARERS["beta.cppm"],
  "decoy.cppm": DECLARERS["decoy.cppm"],
  "guarded.cpp": "#define WITH_SHARED 1\n#if WITH_SHARED\nimport shared;\nint guarded() { return greet(); }\n#endif\n",
  "neighbor.cpp": "import other;\nint control() { return greet(); }\n",
};
const EXPORTED_GREET = { file: "alpha.cppm", line: 3, token: "greet" };
const PRIVATE_GREET = { file: "alpha.cppm", line: 4, token: "greet" };
const GUARDED_PROBE: ProbeSites = {
  uses: [
    { file: "guarded.cpp", line: 4, token: "greet" },
    { file: "alpha.cppm", line: 6, token: "greet" },
    { file: "alpha.cppm", line: 6, token: "greet", occurrence: 2 },
    { file: "neighbor.cpp", line: 2, token: "greet" },
  ],
  declarations: [EXPORTED_GREET, PRIVATE_GREET, BETA, DECOY],
  rename: true,
  detail: true,
};
/** The answers while two files declare `shared`: the guarded call reaches neither, and nothing else moves. */
const GUARDED_TWICE_DECLARED: ProbedAnswers = {
  gotos: ["not_found", "alpha.cppm:3:12", "alpha.cppm:4:25", "decoy.cppm:2:12"],
  references: [
    { coverage: "partial", sites: ["alpha.cppm:3:12", "alpha.cppm:6:27"] },
    { coverage: "partial", sites: ["alpha.cppm:4:25", "alpha.cppm:6:46"], unaccountedOccurrence: "guarded.cpp:4:24" },
    { coverage: "partial", sites: ["beta.cppm:2:12"] },
    { coverage: "partial", sites: ["decoy.cppm:2:12", "neighbor.cpp:2:24"], unaccountedOccurrence: "guarded.cpp:4:24" },
  ],
  calls: [
    "alpha.cppm:own -> alpha.cppm:greet @alpha.cppm:6:27",
    "alpha.cppm:own -> alpha.cppm:greet @alpha.cppm:6:46",
    "neighbor.cpp:control -> decoy.cppm:greet @neighbor.cpp:2:24",
  ],
  // The decoy's call from another file is a C++ form the rename preview does not edit with proof, as it is beside any
  // module; the exported function and the other declaration are unsafe because the guarded call may reach either.
  renames: [
    { safe: false, sites: ["alpha.cppm:3:12", "alpha.cppm:6:27"], warnings: ["unresolved_reference:alpha.cppm:3:12"] },
    {
      safe: false,
      sites: ["alpha.cppm:4:25", "alpha.cppm:6:46"],
      warnings: ["unaccounted_occurrence:guarded.cpp:4:24"],
    },
    { safe: false, sites: ["beta.cppm:2:12"], warnings: ["unresolved_reference:beta.cppm:2:12"] },
    {
      safe: false,
      sites: ["decoy.cppm:2:12", "neighbor.cpp:2:24"],
      warnings: ["unsupported_syntax:neighbor.cpp:2:24"],
    },
  ],
  uses: ["neighbor.cpp:control -> decoy.cppm:greet @"],
};
/** The answers once one file declares `shared`: the guarded call binds the export, and the edge and the edit follow. */
const GUARDED_SINGLE_DECLARER: ProbedAnswers = {
  gotos: ["alpha.cppm:3:12", "alpha.cppm:3:12", "alpha.cppm:4:25", "decoy.cppm:2:12"],
  references: [
    { coverage: "complete", sites: ["alpha.cppm:3:12", "alpha.cppm:6:27", "guarded.cpp:4:24"] },
    { coverage: "complete", sites: ["alpha.cppm:4:25", "alpha.cppm:6:46"] },
    { coverage: "complete", sites: ["decoy.cppm:2:12", "neighbor.cpp:2:24"] },
  ],
  calls: [
    "alpha.cppm:own -> alpha.cppm:greet @alpha.cppm:6:27",
    "alpha.cppm:own -> alpha.cppm:greet @alpha.cppm:6:46",
    "guarded.cpp:guarded -> alpha.cppm:greet @guarded.cpp:4:24",
    "neighbor.cpp:control -> decoy.cppm:greet @neighbor.cpp:2:24",
  ],
  renames: [
    {
      safe: false,
      sites: ["alpha.cppm:3:12", "alpha.cppm:6:27", "guarded.cpp:4:24"],
      warnings: ["unsupported_syntax:guarded.cpp:4:24"],
    },
    { safe: true, sites: ["alpha.cppm:4:25", "alpha.cppm:6:46"], warnings: [] },
    {
      safe: false,
      sites: ["decoy.cppm:2:12", "neighbor.cpp:2:24"],
      warnings: ["unsupported_syntax:neighbor.cpp:2:24"],
    },
  ],
  uses: ["guarded.cpp:guarded -> alpha.cppm:greet @", "neighbor.cpp:control -> decoy.cppm:greet @"],
};

/** The probe of a project without `beta.cppm`, which the guarded call reaches once nothing else declares `shared`. */
const GUARDED_SINGLE_PROBE: ProbeSites = { ...GUARDED_PROBE, declarations: [EXPORTED_GREET, PRIVATE_GREET, DECOY] };

describe("what a guarded import and a guarded export answer to their consumers", () => {
  it("leaves the guarded call unproven and its references partial, beside a private function and a decoy that keep theirs", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-module-guarded-");
    await writeFiles(root, GUARDED);
    expect(await probeAnswers(root, await coldSnapshot(root), GUARDED_PROBE)).toEqual(GUARDED_TWICE_DECLARED);
  });

  it("binds the guarded call once the module has one declarer", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-module-guarded-single-");
    await writeFiles(root, Object.fromEntries(Object.entries(GUARDED).filter(([file]) => file !== "beta.cppm")));
    expect(await probeAnswers(root, await coldSnapshot(root), GUARDED_SINGLE_PROBE)).toEqual(GUARDED_SINGLE_DECLARER);
  });

  it.each(WARM_BUILDS)("answers like a cold build as the second declarer goes and returns ($name)", async (warm) => {
    useTypeScriptEngine("a C++ module that two files declare");
    const root = await roots.create("cg-cpp-module-guarded-warm-");
    await writeFiles(root, GUARDED);
    const steps = [
      { name: "two declarers", change: async () => undefined, probe: GUARDED_PROBE, expected: GUARDED_TWICE_DECLARED },
      {
        name: "one declarer",
        change: async () => await fsp.rm(path.join(root, "beta.cppm")),
        probe: GUARDED_SINGLE_PROBE,
        expected: GUARDED_SINGLE_DECLARER,
      },
      {
        name: "two declarers again",
        change: async () => await writeFiles(root, { "beta.cppm": GUARDED["beta.cppm"] }),
        probe: GUARDED_PROBE,
        expected: GUARDED_TWICE_DECLARED,
      },
    ];
    for (const step of steps) {
      await step.change();
      const { index } = await warmMatchingCold(warm, root);
      const answers = await probeAnswers(root, await snapshotOf(root, index), step.probe);
      expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), step.probe));
      expect(answers, step.name).toEqual(step.expected);
    }
  });
});
