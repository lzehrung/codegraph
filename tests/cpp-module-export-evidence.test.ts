import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useTypeScriptEngine } from "./helpers/engine.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import {
  UNDOUBTED,
  coverageAt,
  doubtedBy,
  renameAt,
  renameDoubtAt,
  unaccountedAt,
} from "./helpers/cpp-ambiguous-module.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, probeAnswers, writeFiles, type Site } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();

afterAll(async () => {
  clearMemoryCache();
  await roots.cleanup();
});

type Project = { root: string; snapshot: AgentProjectSnapshot };

/** A project built cold once, for cases that only read its answers. */
async function openProject(prefix: string, files: Record<string, string>): Promise<Project> {
  const root = await roots.create(prefix);
  await writeFiles(root, files);
  return { root, snapshot: await coldSnapshot(root) };
}

/** The module unit of `shared`, one line per shape; each unexported `greet` has the exported `greet`'s spelling. */
const ALPHA = [
  "export module shared;",
  "export int greet() { return 1; }",
  "export int with_local() { int greet = 5; return greet; }",
  "export int with_parameter(int greet) { return greet; }",
  "namespace detail { static int greet() { return 2; } }",
  "export class Widget { public: int greet() { return 4; } int run() { return 5; } };",
  "export namespace tools { int make() { return 4; } }",
  "int hidden() { return 6; }",
  "namespace { int anonymous_helper() { return 7; } }",
  "export int uses_hidden() { return hidden() + anonymous_helper(); }",
  "export { int block_function() { return 9; } }",
  "export template <class T> T ident(T v) { return v; }",
  "export int counter = 0;",
  "export int proto();",
  "int proto() { return 1; }",
  "static int only_static() { return 3; }",
  "export enum Color { Red, Green };",
  "export enum class Mode { On, Off };",
  "enum Hidden { Secret };",
  "",
].join("\n");
const FILES = {
  "alpha.cppm": ALPHA,
  "beta.cppm": "export module shared;\nexport int greet() { return 2; }\nexport class Widget {};\n",
  "decoy.cppm": "export module other;\nexport int greet() { return 3; }\n",
  "main.cpp": "import shared;\nint use() { return greet(); }\nint qualified() { return tools::make(); }\n",
  "second.hpp": "#pragma once\nimport shared;\ninline int second() { return greet(); }\n",
};
const at = (line: number, token: string): Site => ({ file: "alpha.cppm", line, token });
const AMBIGUOUS_CALL = "main.cpp:2:20";

/** What an importer of `shared` can name: the module, and each declaration the unit exports. */
const EXPORTED = {
  module: at(1, "shared"),
  function: at(2, "greet"),
  "function with a local": at(3, "with_local"),
  "function with a parameter": at(4, "with_parameter"),
  class: at(6, "Widget"),
  "namespace member": at(7, "make"),
  "function that uses private helpers": at(10, "uses_hidden"),
  "function in an export block": at(11, "block_function"),
  template: at(12, "ident"),
  variable: at(13, "counter"),
  prototype: at(14, "proto"),
  "definition after an exported prototype": at(15, "proto"),
  enum: at(17, "Color"),
  enumerator: at(17, "Red"),
  "scoped enumerator": at(18, "On"),
};
/** Declarations the unit keeps to itself: no importer can name them, whatever their spelling. */
const PRIVATE = {
  "non-exported function": at(8, "hidden"),
  "function of an unnamed namespace": at(9, "anonymous_helper"),
  "static function": at(16, "only_static"),
  "non-exported enumerator": at(19, "Secret"),
};
/** Declarations that spell the exported `greet` and are not exported: no importer can name them. */
const SPELLED_LIKE_AN_EXPORT = {
  local: at(3, "greet"),
  parameter: at(4, "greet"),
  "static function of a namespace": at(5, "greet"),
  "member of an exported class": at(6, "greet"),
};

describe("which declarations of a twice-declared C++ module an import can name", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-evidence-", FILES);
  });

  it.each(Object.entries(EXPORTED))(
    "makes the references of the exported %s partial and its rename unsafe",
    async (_name, site) => {
      useTypeScriptEngine("the place of a doubt", / the exported function partial /u);
      useTypeScriptEngine("a C++ module that two files declare", / the exported (?:module|namespace member) partial /u);
      expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp", "second.hpp"));
      expect(await renameAt(project.root, project.snapshot, site)).toEqual({
        safe: false,
        reasons: ["unresolved_reference"],
      });
    },
  );

  it.each(Object.entries({ ...SPELLED_LIKE_AN_EXPORT, ...PRIVATE }))(
    "reports coverage and rename safety for the %s",
    async (_name, site) => {
      useTypeScriptEngine(
        "a C++ module that two files declare",
        /afety for the (?:static function of a namespace|member of an exported class)/u,
      );
      const hasDoubt = site.line === 5 || site.line === 6;
      expect(await coverageAt(project.root, project.snapshot, site)).toEqual(
        hasDoubt ? unaccountedAt(AMBIGUOUS_CALL) : UNDOUBTED,
      );
      expect(await renameAt(project.root, project.snapshot, site)).toEqual(
        hasDoubt ? renameDoubtAt(AMBIGUOUS_CALL) : { safe: true, reasons: [] },
      );
    },
  );
});

describe("what a twice-declared C++ module leaves alone beside a function that shares its spelling", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-bindings-", FILES);
  });

  it("keeps the local, the parameter and the private call bound where they were", async () => {
    useTypeScriptEngine("the place of a doubt");
    const answers = await probeAnswers(project.root, project.snapshot, {
      uses: [
        { file: "alpha.cppm", line: 3, token: "greet", occurrence: 2 },
        { file: "alpha.cppm", line: 4, token: "greet", occurrence: 2 },
        { file: "alpha.cppm", line: 10, token: "hidden", occurrence: 2 },
      ],
      declarations: [at(3, "greet"), at(4, "greet"), at(2, "greet")],
      rename: true,
    });
    // Each use goes to its own declaration, the exported function's doubt never reaches them, and they rename alone.
    expect(answers.gotos).toEqual(["alpha.cppm:3:31", "alpha.cppm:4:31", "alpha.cppm:8:5"]);
    expect(answers.references).toEqual([
      { coverage: "complete", sites: ["alpha.cppm:3:31", "alpha.cppm:3:49"] },
      { coverage: "complete", sites: ["alpha.cppm:4:31", "alpha.cppm:4:47"] },
      { coverage: "partial", sites: ["alpha.cppm:2:12"] },
    ]);
    expect(answers.renames).toEqual([
      { safe: true, sites: ["alpha.cppm:3:31", "alpha.cppm:3:49"] },
      { safe: true, sites: ["alpha.cppm:4:31", "alpha.cppm:4:47"] },
      { safe: false, sites: ["alpha.cppm:2:12"] },
    ]);
    // The private helpers are still called from the exported function that uses them, and the importer's call of
    // `greet` has no edge at all.
    expect(answers.calls).toEqual([
      "alpha.cppm:uses_hidden -> alpha.cppm:anonymous_helper @alpha.cppm:10:46",
      "alpha.cppm:uses_hidden -> alpha.cppm:hidden @alpha.cppm:10:35",
    ]);
  });
});

/** A unit whose declarations follow text that takes more bytes than UTF-16 code units, so a byte offset is not an index. */
const MULTIBYTE_UNIT = [
  "// \u00fcn\u00efc\u00f6d\u00e9 \u65e5\u672c\u8a9e \ud83d\ude80 before the module",
  "export module shared;",
  "// \u65e5\u672c\u8a9e\u306e\u30b3\u30e1\u30f3\u30c8 \ud83d\ude80\ud83d\ude80 before a private helper",
  "int hidden() { return 1; }",
  "// \u65e5\u672c\u8a9e\u306e\u30b3\u30e1\u30f3\u30c8 \ud83d\ude80\ud83d\ude80 before an export",
  "export int shown() { return hidden(); }",
  "",
].join("\n");

describe("the declarations of a twice-declared C++ module that follow multibyte text", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-multibyte-", {
      "alpha.cppm": MULTIBYTE_UNIT,
      "beta.cppm": "export module shared;\nexport int shown() { return 2; }\n",
      "main.cpp": "import shared;\nint use() { return shown(); }\n",
    });
  });

  it("tells an export from a private helper by the declaration, not by a byte offset", async () => {
    useTypeScriptEngine("the place of a doubt");
    const shown = { file: "alpha.cppm", line: 6, token: "shown" };
    const hidden = { file: "alpha.cppm", line: 4, token: "hidden" };
    expect(await coverageAt(project.root, project.snapshot, shown)).toEqual(doubtedBy("main.cpp"));
    expect(await renameAt(project.root, project.snapshot, shown)).toEqual({
      safe: false,
      reasons: ["unresolved_reference"],
    });
    expect(await coverageAt(project.root, project.snapshot, hidden)).toEqual(UNDOUBTED);
    expect(await renameAt(project.root, project.snapshot, hidden)).toEqual({ safe: true, reasons: [] });
  });
});

/**
 * A class the module keeps to itself, whose members the unit defines inside a reopened exported namespace, beside an
 * exported class and a namespace function defined outside its export block.
 */
const MEMBER_UNIT = [
  "export module shared;",
  "export int greet() { return 1; }",
  "namespace detail { struct Private { static int greet(); struct Inner { int deep(); }; }; }",
  "export namespace detail {",
  "  int Private::greet() { return 3; }",
  "  int Private::Inner::deep() { return 1; }",
  "  int useInside() { return Private::greet(); }",
  "  struct Widget { static int greet(); struct Nested { int deep(); }; };",
  "  int Widget::greet() { return 4; }",
  "  int Widget::Nested::deep() { return 2; }",
  "}",
  "export namespace tools { int run(); }",
  "int tools::run() { return 5; }",
  "",
].join("\n");

describe("the members a twice-declared C++ module defines in an export block", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-members-", {
      "alpha.cppm": MEMBER_UNIT,
      "beta.cppm": "export module shared;\nexport int greet() { return 2; }\n",
      "main.cpp": "import shared;\nint use() { return greet(); }\n",
    });
  });

  /** Every declaration and use of one member, so asking from any of them gives the same answer. */
  const PRIVATE_GREET = [
    { file: "alpha.cppm", line: 3, token: "greet" },
    { file: "alpha.cppm", line: 5, token: "greet" },
    { file: "alpha.cppm", line: 7, token: "greet" },
  ];
  const PRIVATE_DEEP = [
    { file: "alpha.cppm", line: 3, token: "deep" },
    { file: "alpha.cppm", line: 6, token: "deep" },
  ];
  const PRIVATE_MEMBERS = {
    "member where its class declares it": PRIVATE_GREET[0]!,
    "member where the export block defines it": PRIVATE_GREET[1]!,
    "call of that member": PRIVATE_GREET[2]!,
    "member of a nested class where it is declared": PRIVATE_DEEP[0]!,
    "member of a nested class where the export block defines it": PRIVATE_DEEP[1]!,
  };

  it.each(Object.entries(PRIVATE_MEMBERS))(
    "reports coverage and rename safety for the %s of a private class",
    async (_name, site) => {
      useTypeScriptEngine("a C++ module that two files declare");
      const hasDoubt = site.token === "greet";
      expect(await coverageAt(project.root, project.snapshot, site)).toEqual(
        hasDoubt ? unaccountedAt(AMBIGUOUS_CALL) : UNDOUBTED,
      );
      expect(await renameAt(project.root, project.snapshot, site)).toEqual(
        hasDoubt ? renameDoubtAt(AMBIGUOUS_CALL) : { safe: true, reasons: [] },
      );
    },
  );

  it("renames that member everywhere it is declared, defined and called", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const answers = await probeAnswers(project.root, project.snapshot, {
      uses: [],
      declarations: [PRIVATE_GREET[0]!, PRIVATE_DEEP[0]!],
      rename: true,
    });
    expect(answers.references).toEqual([
      {
        coverage: "partial",
        sites: ["alpha.cppm:3:48", "alpha.cppm:5:16", "alpha.cppm:7:37"],
        unaccountedOccurrence: AMBIGUOUS_CALL,
      },
      { coverage: "complete", sites: ["alpha.cppm:3:76", "alpha.cppm:6:23"] },
    ]);
    expect(answers.renames).toEqual([
      { safe: false, sites: ["alpha.cppm:3:48", "alpha.cppm:5:16", "alpha.cppm:7:37"] },
      { safe: true, sites: ["alpha.cppm:3:76", "alpha.cppm:6:23"] },
    ]);
  });

  it.each([
    { name: "exported function", site: { file: "alpha.cppm", line: 2, token: "greet" } },
    { name: "member of an exported class", site: { file: "alpha.cppm", line: 8, token: "greet" } },
    { name: "member defined outside its exported class", site: { file: "alpha.cppm", line: 9, token: "greet" } },
    { name: "member of a class nested in an exported class", site: { file: "alpha.cppm", line: 10, token: "deep" } },
    { name: "namespace function", site: { file: "alpha.cppm", line: 12, token: "run" } },
    {
      name: "namespace function defined outside its export block",
      site: { file: "alpha.cppm", line: 13, token: "run" },
    },
  ])("keeps the $name doubtful", async ({ site }) => {
    useTypeScriptEngine("the place of a doubt", /keeps the 'member defined outside its exported c/u);
    useTypeScriptEngine(
      "a C++ module that two files declare",
      /keeps the (?:'exported function'|'member of an exported class') doubtful/u,
    );
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp"));
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({
      safe: false,
      reasons: ["unresolved_reference"],
    });
  });
});

/** Each declaration sits under a preprocessor conditional, which no macro expansion decides here. */
const CONDITIONAL_UNIT = [
  "export module shared;",
  "#if 1",
  "export int enabled() { return 1; }",
  "int hidden() { return 4; }",
  "#endif",
  "#ifdef FEATURE",
  "export int featured() { return 2; }",
  "#else",
  "export int fallback() { return 3; }",
  "#endif",
  "#if 1",
  "static int internal() { return 5; }",
  "#endif",
  "export int with_local() {",
  "#if 1",
  "  int greet = 6;",
  "#endif",
  "  return greet;",
  "}",
  "#if 1",
  "export namespace tools { int make() { return 7; } }",
  "#endif",
  "export {",
  "#ifndef NOPE",
  "  int block_member() { return 8; }",
  "#endif",
  "}",
  "#if defined(X)",
  "namespace detail { int not_exported() { return 9; } }",
  "#elif 1",
  "export int elif_export() { return 10; }",
  "#endif",
  "",
].join("\n");

describe("the declarations of a twice-declared C++ module that a preprocessor conditional guards", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-conditional-", {
      "alpha.cppm": CONDITIONAL_UNIT,
      "beta.cppm": "export module shared;\nexport int enabled() { return 2; }\n",
      "main.cpp": "import shared;\nint use() { return enabled(); }\n",
    });
  });
  const at = (line: number, token: string): Site => ({ file: "alpha.cppm", line, token });

  it.each(
    Object.entries({
      "export under an #if": at(3, "enabled"),
      "export under an #ifdef": at(7, "featured"),
      "export under an #else": at(9, "fallback"),
      "export under an #elif": at(31, "elif_export"),
      "exported namespace under an #if": at(21, "make"),
      "member of an export block, under an #ifndef": at(25, "block_member"),
      "function whose body holds a conditional": at(14, "with_local"),
    }),
  )("keeps the %s doubtful, with its rename unsafe", async (_name, site) => {
    useTypeScriptEngine(
      "a C++ module that two files declare",
      /keeps the (?:export under an #ifdef|export under an #else|export under an #elif|member of an export block, under an #ifndef|public member between two private ones) doubtful/u,
    );
    useTypeScriptEngine("the place of a doubt", /keeps the export under an #if doubtful/u);
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp"));
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({
      safe: false,
      reasons: ["unresolved_reference"],
    });
  });

  it.each(
    Object.entries({
      "function under an #if that no export covers": at(4, "hidden"),
      "static function under an #if": at(12, "internal"),
      "local that an #if guards inside an exported function": at(16, "greet"),
      "namespace function under an #if that no export covers": at(29, "not_exported"),
    }),
  )("keeps the %s complete and safe to rename", async (_name, site) => {
    useTypeScriptEngine(
      "a C++ module that two files declare",
      /keeps the (?:namespace function under an #if that no export covers|private member, where its class declares it|call of a private member|private member, where the export block defines it|member of a class, private until `public:`, where it is declared|member of a class, private until `public:`, where it is defined|member of a class that befriends a class of its own module|member of that class where the export block defines it|member of a class that befriends a function of its own module|member of that class where the export block defines it, too|private member before a public one|private member after a public one|private member after a public one where the export block defines it) complete/u,
    );
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(UNDOUBTED);
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({ safe: true, reasons: [] });
  });
});

/**
 * Members at every access level, declared in their class and defined in a reopened exported namespace. `Widget` is a
 * struct, public until `private:`; `Closed` is a class, private until `public:`; `Peer` spells `secret` as a public member.
 */
const ACCESS_UNIT = [
  "export module shared;",
  "export namespace detail {",
  "  struct Widget {",
  "    static int open();",
  "  private:",
  "    static int secret();",
  "  protected:",
  "    static int guarded();",
  "  public:",
  "    static int call() { return secret() + guarded(); }",
  "  };",
  "  struct Peer { static int secret(); };",
  "  class Closed { static int hidden(); public: static int shown(); };",
  "  int Widget::open() { return 1; }",
  "  int Widget::secret() { return 2; }",
  "  int Widget::guarded() { return 3; }",
  "  int Peer::secret() { return 6; }",
  "  int Closed::hidden() { return 4; }",
  "  int Closed::shown() { return 5; }",
  "}",
  "",
].join("\n");

describe("the members of an exported class that the class keeps private", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-access-", {
      "alpha.cppm": ACCESS_UNIT,
      "beta.cppm": "export module shared;\nexport int greet() { return 2; }\n",
      "main.cpp": "import shared;\nint use() { return 0; }\n",
    });
  });

  it.each(
    Object.entries({
      "private member, where its class declares it": at(6, "secret"),
      "call of a private member": at(10, "secret"),
      "private member, where the export block defines it": at(15, "secret"),
      "member of a class, private until `public:`, where it is declared": at(13, "hidden"),
      "member of a class, private until `public:`, where it is defined": at(18, "hidden"),
    }),
  )("keeps the %s complete and safe to rename", async (_name, site) => {
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(UNDOUBTED);
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({ safe: true, reasons: [] });
  });

  it.each(
    Object.entries({
      "public member of a struct, where it is declared": at(4, "open"),
      "public member of a struct, where the export block defines it": at(14, "open"),
      "protected member, which a derived class in another module can name": at(8, "guarded"),
      "protected member, where the export block defines it": at(16, "guarded"),
      "public member that spells the private one": at(12, "secret"),
      "public member of a class, after `public:`": at(13, "shown"),
    }),
  )("keeps the %s doubtful, with its rename unsafe", async (_name, site) => {
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp"));
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({
      safe: false,
      reasons: ["unresolved_reference"],
    });
  });

  it("renames a private member where it is declared, called and defined, beside a public one of the same spelling", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const answers = await probeAnswers(project.root, project.snapshot, {
      uses: [at(10, "secret"), at(10, "guarded")],
      declarations: [at(6, "secret"), at(8, "guarded"), at(12, "secret")],
      rename: true,
    });
    expect(answers.gotos).toEqual(["alpha.cppm:6:16", "alpha.cppm:8:16"]);
    expect(answers.references).toEqual([
      { coverage: "complete", sites: ["alpha.cppm:10:32", "alpha.cppm:15:15", "alpha.cppm:6:16"] },
      { coverage: "partial", sites: ["alpha.cppm:10:43", "alpha.cppm:16:15", "alpha.cppm:8:16"] },
      { coverage: "partial", sites: ["alpha.cppm:12:28", "alpha.cppm:17:13"] },
    ]);
    expect(answers.renames).toEqual([
      { safe: true, sites: ["alpha.cppm:10:32", "alpha.cppm:15:15", "alpha.cppm:6:16"] },
      { safe: false, sites: ["alpha.cppm:10:43", "alpha.cppm:16:15", "alpha.cppm:8:16"] },
      { safe: false, sites: ["alpha.cppm:12:28", "alpha.cppm:17:13"] },
    ]);
    expect(answers.calls).toEqual([
      "alpha.cppm:call -> alpha.cppm:guarded @alpha.cppm:10:43",
      "alpha.cppm:call -> alpha.cppm:secret @alpha.cppm:10:32",
    ]);
  });
});

/**
 * Private members that other modules can still reach: a virtual one, one in a class with a base (which may override a
 * virtual one unsaid), one whose class befriends a template argument or a template, and one after a conditional access
 * specifier. `Befriended` names a friend class and `Peerful` a friend function of its own module, and `Switched` flips
 * between private and public.
 */
const REACHABLE_UNIT = [
  "export module shared;",
  "export namespace detail {",
  "  struct Hooked { private: virtual int hook(); };",
  "  struct Derived : Hooked { private: int quiet(); };",
  "  template <class D> struct Crtp { private: static int secret(); friend D; };",
  "  struct Befriended { private: static int sealed(); friend class Factory; };",
  "  class Conditional {",
  "#if X",
  "  public:",
  "#endif",
  "    static int maybe();",
  "  };",
  "  struct Switched { private: static int first(); public: static int second(); private: static int third(); };",
  "  int Hooked::hook() { return 1; }",
  "  int Derived::quiet() { return 2; }",
  "  template <class D> int Crtp<D>::secret() { return 3; }",
  "  int Befriended::sealed() { return 4; }",
  "  int Conditional::maybe() { return 5; }",
  "  int Switched::first() { return 6; }",
  "  int Switched::second() { return 7; }",
  "  int Switched::third() { return 8; }",
  "  struct Gated { private: static int gated(); template <class T> friend struct Gate; };",
  "  struct Peerful { private: static int own(); friend int peer(); };",
  "  int Gated::gated() { return 9; }",
  "  int Peerful::own() { return 10; }",
  "}",
  "",
].join("\n");

describe("the private members of an exported class that another module can still reach", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-reachable-", {
      "alpha.cppm": REACHABLE_UNIT,
      "beta.cppm": "export module shared;\nexport int greet() { return 2; }\n",
      "main.cpp": "import shared;\nint use() { return 0; }\n",
    });
  });

  it.each(
    Object.entries({
      "virtual member, which a class in another module can override": at(3, "hook"),
      "virtual member where the export block defines it": at(14, "hook"),
      "member of a class with a base, which may override a virtual one": at(4, "quiet"),
      "member of a class with a base where the export block defines it": at(15, "quiet"),
      "member of a class template that befriends its template argument": at(5, "secret"),
      "member of that class template where the export block defines it": at(16, "secret"),
      "member after an access specifier under a conditional": at(11, "maybe"),
      "member after that conditional where the export block defines it": at(18, "maybe"),
      "public member between two private ones": at(13, "second"),
      "member of a class that befriends a template": at(22, "gated"),
      "member of that class where the export block defines it": at(24, "gated"),
    }),
  )("keeps the %s doubtful, with its rename unsafe", async (_name, site) => {
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp"));
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({
      safe: false,
      reasons: ["unresolved_reference"],
    });
  });

  it.each(
    Object.entries({
      "member of a class that befriends a class of its own module": at(6, "sealed"),
      "member of that class where the export block defines it": at(17, "sealed"),
      "member of a class that befriends a function of its own module": at(23, "own"),
      "member of that class where the export block defines it, too": at(25, "own"),
      "private member before a public one": at(13, "first"),
      "private member after a public one": at(13, "third"),
      "private member after a public one where the export block defines it": at(21, "third"),
    }),
  )("keeps the %s complete and safe to rename", async (_name, site) => {
    expect(await coverageAt(project.root, project.snapshot, site)).toEqual(UNDOUBTED);
    expect(await renameAt(project.root, project.snapshot, site)).toEqual({ safe: true, reasons: [] });
  });
});

describe("a definition in the implementation unit of a twice-declared C++ module", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-implementation-unit-", {
      "alpha.cppm": "export module shared;\nexport int greet();\n",
      "beta.cppm": "export module shared;\nexport int greet() { return 2; }\n",
      "impl.cpp": "module shared;\nint greet() { return 7; }\nint hidden() { return greet(); }\n",
      "main.cpp": "import shared;\nint use() { return greet(); }\n",
    });
  });

  it("keeps the implementation's references apart from its interface's even with an unresolved same-name call", async () => {
    useTypeScriptEngine("a C++ module that two files declare");
    const prototype = { file: "alpha.cppm", line: 2, token: "greet" };
    const definition = { file: "impl.cpp", line: 2, token: "greet" };
    expect(await coverageAt(project.root, project.snapshot, prototype)).toEqual(doubtedBy("main.cpp"));
    expect(await coverageAt(project.root, project.snapshot, definition)).toEqual(unaccountedAt(AMBIGUOUS_CALL));
    const answers = await probeAnswers(project.root, project.snapshot, {
      uses: [],
      declarations: [prototype, definition],
      rename: true,
    });
    // Each renames alone: the definition's edits stay in its own file, and the prototype's in the interface.
    expect(answers.references).toEqual([
      { coverage: "partial", sites: ["alpha.cppm:2:12"] },
      { coverage: "partial", sites: ["impl.cpp:2:5", "impl.cpp:3:23"], unaccountedOccurrence: AMBIGUOUS_CALL },
    ]);
    expect(answers.renames).toEqual([
      { safe: false, sites: ["alpha.cppm:2:12"] },
      { safe: false, sites: ["impl.cpp:2:5", "impl.cpp:3:23"] },
    ]);
  });
});
