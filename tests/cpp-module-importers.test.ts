import { afterEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { UNDOUBTED, coverageAt, doubtedBy, renameAt } from "./helpers/cpp-ambiguous-module.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, writeFiles } from "./helpers/warm-builds.js";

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
