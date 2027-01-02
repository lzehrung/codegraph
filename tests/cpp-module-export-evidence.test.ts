import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import type { AgentProjectSnapshot } from "../src/agent/session.js";
import { UNDOUBTED, coverageAt, doubtedBy, renameAt } from "./helpers/cpp-ambiguous-module.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, writeFiles, type Site } from "./helpers/warm-builds.js";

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
  const snapshot = await coldSnapshot(root);
  return { root, snapshot };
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

/** What an importer of `shared` can name: the module, and each declaration the unit exports. */
const EXPORTED = {
  "function with a local": at(3, "with_local"),
  "function with a parameter": at(4, "with_parameter"),
  class: at(6, "Widget"),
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
};

describe("which declarations of a twice-declared C++ module an import can name", () => {
  let project: Project;
  beforeAll(async () => {
    project = await openProject("cg-cpp-module-export-evidence-", FILES);
  });

  it.each(Object.entries(EXPORTED))(
    "makes the references of the exported %s partial and its rename unsafe",
    async (_name, site) => {
      expect(await coverageAt(project.root, project.snapshot, site)).toEqual(doubtedBy("main.cpp", "second.hpp"));
      expect(await renameAt(project.root, project.snapshot, site)).toEqual({
        safe: false,
        reasons: ["unresolved_reference"],
      });
    },
  );

  it.each(Object.entries({ ...SPELLED_LIKE_AN_EXPORT, ...PRIVATE }))(
    "lists every reference of the %s and calls its rename safe",
    async (_name, site) => {
      expect(await coverageAt(project.root, project.snapshot, site)).toEqual(UNDOUBTED);
      expect(await renameAt(project.root, project.snapshot, site)).toEqual({ safe: true, reasons: [] });
    },
  );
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

  it.each([
    { name: "member of a class nested in an exported class", site: { file: "alpha.cppm", line: 10, token: "deep" } },
    { name: "namespace function", site: { file: "alpha.cppm", line: 12, token: "run" } },
    {
      name: "namespace function defined outside its export block",
      site: { file: "alpha.cppm", line: 13, token: "run" },
    },
  ])("keeps the $name doubtful", async ({ site }) => {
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
      "exported namespace under an #if": at(21, "make"),
      "function whose body holds a conditional": at(14, "with_local"),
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
      "function under an #if that no export covers": at(4, "hidden"),
      "static function under an #if": at(12, "internal"),
      "local that an #if guards inside an exported function": at(16, "greet"),
    }),
  )("keeps the %s complete and safe to rename", async (_name, site) => {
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
});
