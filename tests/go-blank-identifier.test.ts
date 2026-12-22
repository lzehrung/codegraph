import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { findReferences, goToDefinition, listSymbols, symbolId } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { coldSnapshot, edges, requestAt, siteOf, writeFiles, type Site } from "./helpers/warm-builds.js";

const temps = createTempRootRegistry();
afterEach(() => temps.cleanup());

const BLANK = /(?<![\p{L}\p{N}_])_(?![\p{L}\p{N}_])/gu;
const BLANK_REASON = /blank identifier/u;

const DECLS = [
  "package p",
  "",
  "type I interface{ M() }",
  "",
  "type T struct {",
  "\t_    int",
  "\tkept int",
  "}",
  "",
  "func (T) M() {}",
  "",
  "var _ I = T{}",
  "var _ = map[string]T{}",
  "var _, other = 1, 2",
  "const _ = 5",
  "",
  "const (",
  "\t_ = iota",
  "\tA",
  ")",
  "",
  "type _ struct{}",
  "",
  "func _() { helper() }",
  "",
  "func helper() int { return 1 }",
  "",
  "var _ = helper()",
  "var _x, x_, __ = 1, 2, 3",
  "",
  "func (T) _() {}",
  "type _ = int",
  "",
].join("\n");

const USE = [
  "package p",
  "",
  "func g() (int, error) { return 0, nil }",
  "",
  "func f(_ int, x int) (_ int) {",
  "\t_ = x",
  "\t_, err := g()",
  "\t_ = err",
  "\tfor _, v := range []int{1} {",
  "\t\t_ = v",
  "\t}",
  "\tfn := func(_ int) {}",
  "\tfn(1)",
  "\treturn _x + x_ + __",
  "}",
  "",
  "func h(a, _ int) int { return a }",
  "",
  "func useNamed() int { return len(named) + other + A }",
  "",
  "func useKept(t T) int { return t.kept }",
  "",
  "func receive(ch <-chan int) bool {",
  "\tselect {",
  "\tcase _, ok := <-ch:",
  "\t\treturn ok",
  "\t}",
  "}",
  "",
].join("\n");

// A blank import keeps its package edge; its alias is not an identifier, so it is checked apart from the others.
const GENERIC = [
  "package p",
  "",
  'import _ "example.test/blank/q"',
  "",
  "func generic[_ any](x int) int { return x }",
  "",
  "type Box[_ any] struct{}",
  "",
  "func (_ Box[T]) size() int { return 0 }",
  "func (Box[_]) n() int { return 0 }",
  "",
].join("\n");

const FILES: Record<string, string> = {
  "go.mod": "module example.test/blank\n\ngo 1.22\n",
  "p/decls.go": DECLS,
  "p/use.go": USE,
  "p/generic.go": GENERIC,
  "q/other.go": "package q\n\nvar _ = 1\n\nfunc _() {}\n",
};

const EXTRA_FILE = "package p\n\nvar _ = 1\n\nfunc _() {}\n\ntype _ int\n";

type Request = { file: string; line: number; column: number };

async function blankRequests(root: string): Promise<Request[]> {
  const requests: Request[] = [];
  const files = (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith(".go")).sort();
  for (const name of files) {
    const lines = (await fs.readFile(path.join(root, name), "utf8")).split("\n");
    lines.forEach((text, at) => {
      if (text.startsWith("import _ ")) return;
      for (const match of text.matchAll(BLANK)) {
        requests.push({ file: path.join(root, name), line: at + 1, column: match.index + 1 });
      }
    });
  }
  return requests;
}

const where = (root: string, request: Request) => siteOf(root, request.file, { start: request, end: request });

type Answers = {
  blanks: string[];
  named: string[];
  symbols: string[];
  nodes: string[];
  edges: string[];
  moduleCalls: string[];
};

const NAMED_USES: Site[] = [
  { file: "p/use.go", line: 6, token: "x" },
  { file: "p/use.go", line: 7, token: "err", occurrence: 1 },
  { file: "p/use.go", line: 8, token: "err" },
  { file: "p/use.go", line: 10, token: "v" },
  { file: "p/use.go", line: 13, token: "fn" },
  { file: "p/use.go", line: 14, token: "_x" },
  { file: "p/use.go", line: 14, token: "x_" },
  { file: "p/use.go", line: 14, token: "__" },
  { file: "p/use.go", line: 19, token: "named" },
  { file: "p/use.go", line: 19, token: "other" },
  { file: "p/use.go", line: 19, token: "A" },
  { file: "p/use.go", line: 21, token: "kept" },
];

const NAMED_DECLARATIONS: Site[] = [
  { file: "p/decls.go", line: 7, token: "kept" },
  { file: "p/decls.go", line: 14, token: "other" },
  { file: "p/decls.go", line: 19, token: "A" },
  { file: "p/decls.go", line: 26, token: "helper" },
];

async function answersFor(root: string, snapshot: AgentProjectSnapshot): Promise<Answers> {
  const { index, symbolGraph } = snapshot;
  const blanks: string[] = [];
  for (const request of await blankRequests(root)) {
    const goto = await goToDefinition(index, request);
    const refs = await findReferences(index, request);
    const reason = goto.status === "not_found" ? goto.reason : "";
    const blank = BLANK_REASON.test(reason) ? "blank" : reason;
    blanks.push(`${where(root, request)} goto=${goto.status}:${blank} refs=${refs.status}`);
  }
  const named: string[] = [];
  for (const use of NAMED_USES) {
    const request = await requestAt(root, use);
    const goto = await goToDefinition(index, request);
    named.push(
      `${where(root, request)} -> ${goto.status === "ok" ? siteOf(root, goto.definition.file, goto.definition.range) : goto.status}`,
    );
  }
  for (const declaration of NAMED_DECLARATIONS) {
    const request = await requestAt(root, declaration);
    const refs = await findReferences(index, request);
    if (refs.status !== "ok") {
      named.push(`${where(root, request)} refs=${refs.status}`);
      continue;
    }
    const rename = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(refs.definition),
      newName: "renamed",
    });
    named.push(
      `${where(root, request)} refs=${refs.referenceCoverage.state}:${refs.references
        .map((ref) => siteOf(root, ref.file, ref.range))
        .sort()
        .join(",")} rename=${rename.safe}`,
    );
  }
  const names = new Map([...symbolGraph.nodes].map(([id, node]) => [id, `${path.basename(node.file)}:${node.name}`]));
  const edges = symbolGraph.edges
    .filter((edge) => edge.label === "calls")
    .map((edge) => `${names.get(edge.from)} -> ${names.get(edge.to)}`)
    .sort();
  const moduleCalls = (symbolGraph.callerContextCalls ?? [])
    .map((call) => `${call.origin.kind}:${path.basename(call.origin.file)} -> ${names.get(call.to)}`)
    .sort();
  return {
    blanks,
    named,
    symbols: [...new Set(listSymbols(index).map((symbol) => symbol.name))].sort(),
    nodes: [...names.values()].sort(),
    edges,
    moduleCalls,
  };
}

describe("the Go blank identifier", () => {
  it("binds nothing: no target, no references, no symbol, no graph node, and no edge", async () => {
    const root = await temps.create("go-blank-");
    await writeFiles(root, FILES);
    const snapshot = await coldSnapshot(root);
    const answers = await answersFor(root, snapshot);

    const sites = await blankRequests(root);
    // Blank declarations and uses, including methods, type aliases, receiver type parameters, and select receives.
    expect(sites).toHaveLength(27);
    expect(answers.blanks).toHaveLength(sites.length);
    for (const answer of answers.blanks) expect(answer).toMatch(/ goto=not_found:blank refs=not_found$/u);

    // Names that merely contain an underscore still bind, and the declarations beside a blank keep their references.
    expect(answers.named).toEqual([
      "p/use.go:6:6 -> p/use.go:5:15",
      "p/use.go:7:5 -> p/use.go:7:5",
      "p/use.go:8:6 -> p/use.go:7:5",
      "p/use.go:10:7 -> p/use.go:9:9",
      "p/use.go:13:2 -> p/use.go:12:2",
      "p/use.go:14:9 -> p/decls.go:29:5",
      "p/use.go:14:14 -> p/decls.go:29:9",
      "p/use.go:14:19 -> p/decls.go:29:13",
      "p/use.go:19:34 -> not_found",
      "p/use.go:19:43 -> p/decls.go:14:8",
      "p/use.go:19:51 -> p/decls.go:19:2",
      "p/use.go:21:34 -> p/decls.go:7:2",
      "p/decls.go:7:2 refs=complete:p/decls.go:7:2,p/use.go:21:34 rename=true",
      "p/decls.go:14:8 refs=complete:p/decls.go:14:8,p/use.go:19:43 rename=true",
      "p/decls.go:19:2 refs=complete:p/decls.go:19:2,p/use.go:19:51 rename=true",
      "p/decls.go:26:6 refs=complete:p/decls.go:24:12,p/decls.go:26:6,p/decls.go:28:9 rename=true",
    ]);

    expect(answers.symbols).not.toContain("_");
    expect(answers.symbols).toEqual(expect.arrayContaining(["T", "I", "M", "kept", "other", "A", "helper", "f", "g"]));
    expect(answers.nodes.filter((name) => name.endsWith(":_"))).toEqual([]);
    // A call written in `func _` runs nowhere, and a module-level `var _ = helper()` belongs to its file, not to `_`.
    expect(answers.edges.filter((edge) => edge.includes(":_"))).toEqual([]);
    expect(answers.moduleCalls).toEqual(["module:decls.go -> decls.go:helper"]);

    // A blank import still reaches its package for the file graph but binds no name.
    const blankImport = await requestAt(root, { file: "p/generic.go", line: 3, token: "_" });
    expect(await goToDefinition(snapshot.index, blankImport)).toMatchObject({ status: "not_found" });
    expect(edges(snapshot.index, root)).toContain("p/generic.go -> q/other.go");

    for (const index of snapshot.index.byFile.values()) {
      expect(index.locals.filter((local) => local.localName === "_")).toEqual([]);
      expect(index.exports.filter((entry) => entry.type === "local" && entry.exportedAs === "_")).toEqual([]);
    }
  });

  it("keeps cold, memory, disk, and reopened disk answers equal as a name replaces a blank and returns", async () => {
    const root = await temps.create("go-blank-warm-");
    const cacheDir = await temps.create("go-blank-warm-data-");
    await writeFiles(root, FILES);
    const options = { threads: 1, cacheStrict: true, logLevel: "silent" } as const;
    const sessionFor = (cache: "memory" | "disk") =>
      createAgentSession({ root, buildOptions: { ...options, cache, cacheDir }, freshness: { policy: "manual" } });
    const memory = sessionFor("memory");
    let disk = sessionFor("disk");
    const check = async (named: boolean): Promise<Answers> => {
      const cold = await answersFor(root, await coldSnapshot(root, options));
      for (const session of [memory, disk]) {
        session.invalidate();
        expect(await answersFor(root, await session.loadProject())).toEqual(cold);
      }
      disk.invalidate();
      closeDiskCacheDatabase(root, { cacheDir });
      disk = sessionFor("disk");
      expect(await answersFor(root, await disk.loadProject())).toEqual(cold);
      expect(cold.blanks.every((answer) => / goto=not_found:blank refs=not_found$/u.test(answer))).toBe(true);
      expect(cold.symbols.includes("named")).toBe(named);
      return cold;
    };
    const declsFile = path.join(root, "p/decls.go");
    const extraFile = path.join(root, "p/extra.go");
    try {
      const before = await check(false);
      expect(before.named).toContain("p/use.go:19:34 -> not_found");

      // A name takes the place of a blank: its use resolves and its references and rename follow.
      await fs.writeFile(declsFile, DECLS.replace("var _ = map[string]T{}", "var named = map[string]T{}"));
      const named = await check(true);
      expect(named.named).toContain("p/use.go:19:34 -> p/decls.go:13:5");
      expect(named.blanks.length).toBe(before.blanks.length - 1);

      // Another blank in the same package, and one in another file, cannot answer for any name or any blank.
      await fs.writeFile(extraFile, EXTRA_FILE);
      const extra = await check(true);
      expect(extra.named).toEqual(named.named);
      expect(extra.blanks.length).toBe(named.blanks.length + 3);

      await fs.writeFile(declsFile, DECLS);
      await check(false);
      await fs.rm(extraFile);
      const restored = await check(false);
      expect(restored).toEqual(before);
    } finally {
      memory.invalidate();
      disk.invalidate();
      closeDiskCacheDatabase(root, { cacheDir });
      clearMemoryCache();
    }
  });
});
