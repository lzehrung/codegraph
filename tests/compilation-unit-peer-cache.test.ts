import path from "node:path";
import { describe, expect, it } from "vitest";

import { getCompilationUnitPeers } from "../src/indexer/compilation-units.js";
import type { ParsedFileContext } from "../src/indexer/parse-context.js";
import type { ModuleIndex } from "../src/indexer/types.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { makeTestProjectIndex } from "./helpers/narrow.js";

type Sources = Readonly<Record<string, string>>;

const ROOT = path.resolve("cg-unit-peer-cache").replace(/\\/g, "/");

const GO_PEERS: Sources = { "go/a.go": "package p\nfunc A() {}\n", "go/b.go": "package p\nfunc B() {}\n" };

const keyOf = (name: string): string => fileIdentityKey(`${ROOT}/${name}`);

function addFile(index: ReturnType<typeof makeTestProjectIndex>, name: string, source: string): void {
  const file = `${ROOT}/${name}`;
  index.byFile.set(fileIdentityKey(file), { file, exports: [], imports: [], locals: [] });
  index.parsed ??= new Map();
  index.parsed.set(fileIdentityKey(file), { source } as ParsedFileContext);
}

function stubIndex(files: Sources) {
  const byFile = new Map<string, ModuleIndex>();
  const index = makeTestProjectIndex({ byFile, parsed: new Map(), modules: byFile });
  for (const [name, source] of Object.entries(files)) addFile(index, name, source);
  return index;
}

function unitOf(index: ReturnType<typeof makeTestProjectIndex>, name: string) {
  const { files, complete } = getCompilationUnitPeers(index, `${ROOT}/${name}`);
  return { files: Array.from(files, (file) => file.slice(ROOT.length + 1)).sort(), complete };
}

describe("compilation-unit peer cache", () => {
  it("builds one per-index grouping and reuses it across file requests without quadratic module scans", () => {
    const files: Record<string, string> = { ...GO_PEERS, "go-other/c.go": "package p\nfunc C() {}\n" };
    for (let i = 0; i < 40; i += 1) {
      files[`swift/A${i}.swift`] = `func a${i}() {}\n`;
      files[`swift-other/B${i}.swift`] = `func b${i}() {}\n`;
    }
    const index = stubIndex(files);
    let visits = 0;
    const values = index.byFile.values.bind(index.byFile);
    index.byFile.values = () => values().map((module) => ((visits += 1), module));

    const names = Object.keys(files);
    for (const name of names) unitOf(index, name);
    // Requesting every file must not require one full module walk per file.
    expect(visits).toBe(names.length);

    const swift = names.filter((name) => name.startsWith("swift/")).sort();
    expect(unitOf(index, "swift/A0.swift")).toEqual({ files: swift, complete: false });
    expect(unitOf(index, "go/a.go")).toEqual({ files: Object.keys(GO_PEERS), complete: true });
  });

  it("reports partial coverage only when a file of the same directory is unreadable", () => {
    const index = stubIndex({ ...GO_PEERS, "go-other/c.go": "" });
    index.parsed?.delete(keyOf("go-other/c.go"));
    expect(unitOf(index, "go/a.go")).toEqual({ files: Object.keys(GO_PEERS), complete: true });

    const unread = stubIndex(GO_PEERS);
    unread.parsed?.delete(keyOf("go/b.go"));
    expect(unitOf(unread, "go/a.go")).toEqual({ files: ["go/a.go"], complete: false });
  });

  it("follows a warm index that gains, loses or remaps a file, without adopting another directory", () => {
    const index = stubIndex({ "go/a.go": GO_PEERS["go/a.go"]! });
    expect(unitOf(index, "go/a.go").files).toEqual(["go/a.go"]);

    addFile(index, "go/b.go", GO_PEERS["go/b.go"]!);
    addFile(index, "go-other/c.go", "package p\nfunc C() {}\n");
    addFile(index, "go/d.golang", "package p\nfunc D() {}\n");
    expect(unitOf(index, "go/a.go")).toEqual({ files: ["go/a.go", "go/b.go"], complete: true });

    index.languageExtensions = { ".golang": "go" };
    expect(unitOf(index, "go/a.go").files).toEqual(["go/a.go", "go/b.go", "go/d.golang"]);

    index.byFile.delete(keyOf("go/b.go"));
    expect(unitOf(index, "go/a.go").files).toEqual(["go/a.go", "go/d.golang"]);
  });

  it("vouches only for the file itself where the Rust engine knows the unit", () => {
    const index = stubIndex({ "src/A.java": "package p;\nclass A {}\n", "src/B.java": "package p;\nclass B {}\n" });
    expect(unitOf(index, "src/A.java")).toEqual({ files: ["src/A.java"], complete: false });
  });
});
