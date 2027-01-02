import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, type BuildReport } from "../src/index.js";
import type { SymbolGraph } from "../src/graphs/symbol-graph.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { buildConsumerAgreementFixture, disposeConsumerAgreementFixture } from "./helpers/consumer-agreement.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";

const C = { language: "C", header: "api.h", source: "use.c" } as const;
const CPP = { language: "C++", header: "api.hpp", source: "use.cpp" } as const;
const cFamily = [C, CPP] as const;
type FixtureFiles = (typeof cFamily)[number];

function sources({ header, source }: FixtureFiles, declarations: string, consumer: string): Record<string, string> {
  return { [header]: declarations, [source]: `#include "${header}"\n${consumer}` };
}

function headerDependencies(graph: SymbolGraph, paths: Record<string, string>, files: FixtureFiles): string[] {
  const fromFile = paths[files.source]!;
  const toFile = paths[files.header]!;
  // The older reader also emits a uses edge for a call; both edges name the same dependency.
  const dependencies = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.label !== "uses" && edge.label !== "calls") continue;
    const from = graph.nodes.get(edge.from);
    const to = graph.nodes.get(edge.to);
    if (from?.file !== fromFile || to?.file !== toFile) continue;
    dependencies.add(`${from.name} -> ${to.name} (${to.kind})`);
  }
  return [...dependencies].sort();
}

async function expectColdDependencies(
  files: FixtureFiles,
  declarations: string,
  consumer: string,
  expected: readonly string[],
): Promise<void> {
  const fixture = await buildConsumerAgreementFixture("cg-c-family-names-", sources(files, declarations, consumer));
  try {
    expect(headerDependencies(fixture.graph, fixture.paths, files)).toEqual(expected);
  } finally {
    await disposeConsumerAgreementFixture(fixture);
  }
}

const recoveryCases = [
  {
    ...C,
    declarations: "#define CJSON_CDECL\nint add(int a, int b);\nint fn(void);\n",
    consumer: `int hooks(void) { void *(CJSON_CDECL *add)(int sz); return 0; }
int fields(void) { struct L { void (CJSON_CDECL *fn)(void *p); }; return 0; }
int clean_block(void) { int add(int a, int b); return 0; }
int clean_field(void) { struct L { int (*fn)(void); }; return 0; }
`,
    expected: byEngine(
      "a C declarator wrapped in a macro",
      [
        "fields -> CJSON_CDECL (variable)",
        "fields -> fn (function)",
        "hooks -> CJSON_CDECL (variable)",
        "hooks -> add (function)",
      ],
      ["fields -> CJSON_CDECL (variable)", "hooks -> CJSON_CDECL (variable)"],
    ),
  },
  {
    ...CPP,
    declarations: "#define V8_INLINE\nbool add(int x);\nconstexpr int bits() { return 2; }\n",
    consumer: `int block() { V8_INLINE bool add(int x); return 0; }
int widths() { struct L { unsigned : /* note */ bits(); }; return 0; }
int clean_block() { bool add(int x); return 0; }
int clean_field() { struct L { unsigned bits : 1; }; return 0; }
`,
    expected: ["block -> V8_INLINE (variable)", "block -> add (function)", "widths -> bits (function)"],
  },
] as const;

const cppCases = [
  {
    form: "using aliases",
    declarations: "int Alias();\nstruct Type {};\n",
    consumer: `int declare_alias() { using Alias = Type; return 0; }
int read_alias() { return Alias(); }
`,
    expected: ["declare_alias -> Type (class)", "read_alias -> Alias (function)"],
  },
  {
    form: "namespace aliases",
    declarations: "int NsAlias();\nnamespace real { int value(); }\n",
    consumer: `int declare_namespace() { namespace NsAlias = real; return 0; }
int read_namespace() { return NsAlias(); }
`,
    expected: ["declare_namespace -> real (class)", "read_namespace -> NsAlias (function)"],
  },
  {
    form: "parameter packs",
    declarations: "int pack();\nint operand();\n",
    consumer: `template <typename... Ts> int declare_pack(Ts... pack) { return operand(); }
int read_pack() { return pack(); }
`,
    expected: ["declare_pack -> operand (function)", "read_pack -> pack (function)"],
  },
] as const;

describe("C-family declaration-name uses", () => {
  it.each(recoveryCases)("keeps recovered declarations and fields in $language", async (files) => {
    useTypeScriptEngine("what a C or C++ function uses", /and fields in 'C\+\+'/u);
    const fixture = await buildConsumerAgreementFixture(
      "cg-c-family-recovery-",
      sources(files, files.declarations, files.consumer),
    );
    const disk = {
      cache: "disk",
      cacheDir: path.join(fixture.root, ".codegraph"),
      threads: 1,
      logLevel: "silent",
    } as const;
    try {
      await buildProjectIndex(fixture.root, disk);
      closeDiskCacheDatabase(fixture.root, disk);
      clearMemoryCache();
      const report: BuildReport = { timings: {} };
      const reopened = await buildProjectIndex(fixture.root, { ...disk, report });
      expect(report.files?.cached).toBe(2);
      const reopenedGraph = await buildSymbolGraphDetailed(reopened, { logLevel: "silent" });
      expect({
        cold: headerDependencies(fixture.graph, fixture.paths, files),
        reopened: headerDependencies(reopenedGraph, fixture.paths, files),
      }).toEqual({ cold: files.expected, reopened: files.expected });
    } finally {
      closeDiskCacheDatabase(fixture.root, disk);
      await disposeConsumerAgreementFixture(fixture);
    }
  });

  it.each(cppCases)("omits declared names in C++ $form, not operands", async ({ declarations, consumer, expected }) => {
    await expectColdDependencies(CPP, declarations, consumer, expected);
  });

  it.each(cFamily)("omits $language macro names and formals, not calls", async (files) => {
    await expectColdDependencies(
      files,
      "int defd(void);\nint fnmacro(int x);\nint formal(void);\nint operand(void);\n",
      `int read_macros(void) { return defd() + fnmacro(1) + formal(); }
int declare_macros(void) {
#define defd 1
#define fnmacro(formal) (formal)
  return operand();
}
`,
      [
        "declare_macros -> operand (function)",
        "read_macros -> defd (function)",
        "read_macros -> fnmacro (function)",
        "read_macros -> formal (function)",
      ],
    );
  });

  it.each(cFamily)("omits $language attributed declarator names, not initializers", async (files) => {
    await expectColdDependencies(
      files,
      "int attr(void);\nint operand(void);\n",
      `int declare_attr(void) { int attr [[maybe_unused]] = operand(); return 0; }
int read_attr(void) { return attr(); }
`,
      ["declare_attr -> operand (function)", "read_attr -> attr (function)"],
    );
  });

  it.each(cFamily)("omits $language array declarator names, not bounds", async (files) => {
    await expectColdDependencies(
      files,
      "int arrname(void);\nenum { Extent = 2 };\n",
      `int declare_array(void) { int arrname[Extent]; return 0; }
int read_arrname(void) { return arrname(); }
`,
      ["declare_array -> Extent (variable)", "read_arrname -> arrname (function)"],
    );
  });
});
