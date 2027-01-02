import fsp from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  symbolId,
} from "../../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import type { BuildReport, ProjectIndex } from "../../src/indexer/types.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { expectReferenceDoubt, expectRenameDoubt } from "./coverage-witness.js";
import { byEngine } from "./engine.js";
import { mkTmpDir } from "./filesystem.js";
import { requestAt, siteOf, snapshotOf, type Site, writeFiles } from "./warm-builds.js";

type Target = {
  declaration: Site;
  reads: readonly Site[];
  importedAt?: Site;
  renameFrom?: Site;
  renameSafe?: boolean;
  partial?: true;
  doubt?: string;
};

type Fixture = {
  language: "python" | "kotlin" | "php" | "swift";
  file: string;
  files: Record<string, string>;
  labels: readonly (Site & { target?: Site })[];
  local: Target;
  imported: Target;
  parameters?: readonly Target[];
  namedCall: string;
  positionalCall: string;
};

const PYTHON_SOURCE = `from defs import shared

def g(dest=0, other=0, shared=0, acc=0):
    return dest + other + shared + acc

def use(rows):
    dest = rows
    assert g(dest=dest) == rows
    assert g(dest) == rows
    assert g(other=dest) == rows
    assert {dest: 'key'} == {rows: 'key'}
    assert g(**{'dest': dest}) == rows
    return dest

def label_only():
    return g(shared=1)

def value_only():
    return g(other=shared)

assert use(7) == 7

def rec(n, acc=0):
    if n == 0:
        return acc
    g(acc=acc)
    return rec(n - 1, acc=acc + n)

class Walk:
    def step(self, dest=None):
        g(dest=dest)
        return dest if dest else self.step(dest=1)

    @classmethod
    def make(cls, dest=None):
        return dest if dest else cls.make(dest=1)

def uncertain(uncertain, dest=None):
    return uncertain(dest=dest)

def tally(n, acc=0):
    acc = acc + n
    g(acc=acc)
    return tally(n - 1, acc=acc) if n else acc
`;

const KOTLIN_SOURCE = `package app

import defs.shared

fun g(dest: Int = 0, other: Int = 0, shared: Int = 0) = dest + other + shared

fun use(rows: Int): Int {
    val dest = rows
    g(dest /* label */ = dest)
    g(dest /* positional */)
    return g(other = dest)
}

fun label_only() = g(shared = 1)
fun value_only() = g(other = shared())

class Clock private constructor(val tick: Int) {
    constructor() : this(tick = 1)
    fun read() = tick + g(dest = tick)
}
data class Meter(val amount: Int, val step: Int = 1) {
    fun next() = copy(amount = amount + step)
    fun reset() = Meter(0, step = step)
}
annotation class Mark(val marker: Int)
@Mark(marker = 1)
class Marked

fun rec(n: Int, dest: Int = 0): Int {
    if (n == 0) return dest
    g(dest = dest)
    return rec(n - 1, dest /* recursive label */ = dest + n)
}

fun twice(dest: Int): Int = if (dest == 0) dest else twice(dest = dest - 1)
fun twice(dest: String): Int = dest.length

data class Outside(val width: Int)
fun outside(value: Outside) = value.copy(width = 1)
data class Extended(val height: Int)
fun Extended.changed() = copy(height = 1)
`;

const KOTLIN_CONSTRUCTORS = `package app

open class Parent(val level: Int)
interface Marker
class Child : Marker, Parent {
    constructor(seed: String) : super(level = seed.length)
}

class Relay private constructor(val initial: Long) {
    constructor(amount: Int, ready: Boolean = false) : this(initial = if (ready) amount.toLong() else 0L)
    constructor(text: String) : this(amount = text.length)
    fun restart() = Relay(amount = 1)
}
fun makeRelay(): Relay {
    val amount = 1
    return Relay(amount = amount)
}

class Ambiguous private constructor(val count: Int) {
    constructor(count: String) : this(count = count.length)
    constructor(seed: Boolean) : this(count = if (seed) 1 else 2)
}

class ByName private constructor(required: Boolean, val duration: Int) {
    constructor(duration: String, spare: String = "") : this(true, duration = duration.length)
    constructor(seed: Long) : this(required = true, duration = seed.toInt())
}

class ByArity private constructor(val limit: Int) {
    constructor(limit: String, ready: Boolean) : this(limit = if (ready) limit.length else 0)
    constructor(seed: Long) : this(limit = seed.toInt())
}
`;

const PHP_SOURCE = `<?php
use const Defs\\shared;

function g($dest = 0, $other = 0, $shared = 0) { return $dest + $other + $shared; }
function useValue($rows) {
    $dest = $rows;
    g(dest: $dest);
    g($dest);
    return g(other: $dest);
}
function label_only() { return g(shared: 1); }
function value_only() { return new Foo(shared: shared); }

class Foo {
    public function __construct($shared = 0) {}
    public static function make($shared = 0) { return new Foo(shared: $shared); }
    public function method($shared = 0) { return $shared; }
}

#[\\Attribute]
class Attr { public function __construct($shared = 0) {} }

function constructor_label() { return new Foo(shared: 1); }
function static_label() { return Foo::make(shared: 2); }
function method_label(Foo $foo) { return $foo->method(shared: 3); }
#[Attr(shared: 4)]
function attribute_label() {}
`;

const SWIFT_SOURCE = `import Foundation
struct Dest {}
func g(_ positional: Int = 0, dest: Int = 0, other: Int = 0, Dest: Int = 0) -> Int { positional + dest + other + Dest }
func finish(first: () -> Void, Dest: () -> Void) {}
@objc class Objective: NSObject {
    @objc func hit(Dest: Int) {}
}

func use(_ rows: Int) -> Int {
    let dest = rows
    _ = g(dest: dest)
    _ = g(dest)
    _ = Box()[Dest: dest]
    return g(other: dest)
}

func label_only() -> Int { g(Dest: 1) }
func trailing_label() { finish { } Dest: { } }
func selector_label() { _ = #selector(Objective.hit(Dest:)) }

struct Box {
    typealias Dest = Int
    subscript(Dest value: Int) -> Int { value }
}
`;

const PHP_LABELS = [
  {
    file: "Main.php",
    line: 7,
    token: "dest",
    target: { file: "Main.php", line: 4, token: "$dest" },
  },
  {
    file: "Main.php",
    line: 11,
    token: "shared",
    target: { file: "Main.php", line: 4, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 12,
    token: "shared",
    target: { file: "Main.php", line: 15, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 16,
    token: "shared",
    occurrence: 2,
    target: { file: "Main.php", line: 15, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 23,
    token: "shared",
    target: { file: "Main.php", line: 15, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 24,
    token: "shared",
    target: { file: "Main.php", line: 16, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 25,
    token: "shared",
    target: { file: "Main.php", line: 17, token: "$shared" },
  },
  {
    file: "Main.php",
    line: 26,
    token: "shared",
    target: { file: "Main.php", line: 21, token: "$shared" },
  },
];

export const KEYWORD_ARGUMENT_FIXTURES: Record<Fixture["language"], Fixture> = {
  python: {
    language: "python",
    file: "main.py",
    files: { "main.py": PYTHON_SOURCE, "defs.py": "shared = 7\n" },
    labels: [
      { file: "main.py", line: 8, token: "dest", target: { file: "main.py", line: 3, token: "dest" } },
      { file: "main.py", line: 16, token: "shared", target: { file: "main.py", line: 3, token: "shared" } },
      { file: "main.py", line: 26, token: "acc", target: { file: "main.py", line: 3, token: "acc" } },
      { file: "main.py", line: 31, token: "dest", target: { file: "main.py", line: 3, token: "dest" } },
      { file: "main.py", line: 39, token: "dest" },
      { file: "main.py", line: 43, token: "acc", target: { file: "main.py", line: 3, token: "acc" } },
    ],
    local: {
      declaration: { file: "main.py", line: 7, token: "dest" },
      reads: [
        { file: "main.py", line: 8, token: "dest", occurrence: 2 },
        { file: "main.py", line: 9, token: "dest" },
        { file: "main.py", line: 10, token: "dest" },
        { file: "main.py", line: 11, token: "dest" },
        { file: "main.py", line: 12, token: "dest", occurrence: 2 },
        { file: "main.py", line: 13, token: "dest" },
      ],
      renameSafe: true,
    },
    imported: {
      declaration: { file: "defs.py", line: 1, token: "shared" },
      reads: [{ file: "main.py", line: 19, token: "shared" }],
      importedAt: { file: "main.py", line: 1, token: "shared" },
    },
    parameters: [
      {
        declaration: { file: "main.py", line: 23, token: "acc" },
        reads: [
          { file: "main.py", line: 25, token: "acc" },
          { file: "main.py", line: 26, token: "acc", occurrence: 2 },
          { file: "main.py", line: 27, token: "acc" },
          { file: "main.py", line: 27, token: "acc", occurrence: 2 },
        ],
      },
      {
        declaration: { file: "main.py", line: 30, token: "dest" },
        reads: [
          { file: "main.py", line: 31, token: "dest", occurrence: 2 },
          { file: "main.py", line: 32, token: "dest" },
          { file: "main.py", line: 32, token: "dest", occurrence: 2 },
          { file: "main.py", line: 32, token: "dest", occurrence: 3 },
        ],
      },
      {
        declaration: { file: "main.py", line: 35, token: "dest" },
        reads: [
          { file: "main.py", line: 36, token: "dest" },
          { file: "main.py", line: 36, token: "dest", occurrence: 2 },
          { file: "main.py", line: 36, token: "dest", occurrence: 3 },
        ],
      },
      {
        declaration: { file: "main.py", line: 38, token: "dest" },
        reads: [{ file: "main.py", line: 39, token: "dest", occurrence: 2 }],
        doubt: "main.py:39:22",
      },
      {
        declaration: { file: "main.py", line: 41, token: "acc" },
        reads: [
          { file: "main.py", line: 42, token: "acc" },
          { file: "main.py", line: 42, token: "acc", occurrence: 2 },
          { file: "main.py", line: 43, token: "acc", occurrence: 2 },
          { file: "main.py", line: 44, token: "acc" },
          { file: "main.py", line: 44, token: "acc", occurrence: 2 },
          { file: "main.py", line: 44, token: "acc", occurrence: 3 },
        ],
        renameFrom: { file: "main.py", line: 42, token: "acc" },
        renameSafe: false,
      },
    ],
    namedCall: "g(dest=dest)",
    positionalCall: "g(dest)",
  },
  kotlin: {
    language: "kotlin",
    file: "Main.kt",
    files: {
      "Main.kt": KOTLIN_SOURCE,
      "Constructors.kt": KOTLIN_CONSTRUCTORS,
      "defs/Defs.kt": `package defs

fun shared() = 7
class Decoy(val tick: Int, val amount: Int, val step: Int, val marker: Int, val width: Int, val height: Int)
class Factory(val metric: Int, val flag: Boolean)
`,
      "Factory.kt": `package app
import defs.Factory

fun Factory(metric: Int = 0, spare: Int = 0): Factory {
    return Factory(metric = metric, flag = true)
}
`,
    },
    labels: [
      { file: "Main.kt", line: 9, token: "dest", target: { file: "Main.kt", line: 5, token: "dest" } },
      { file: "Main.kt", line: 14, token: "shared", target: { file: "Main.kt", line: 5, token: "shared" } },
      { file: "Main.kt", line: 19, token: "dest", target: { file: "Main.kt", line: 5, token: "dest" } },
      { file: "Main.kt", line: 31, token: "dest", target: { file: "Main.kt", line: 5, token: "dest" } },
      { file: "Main.kt", line: 35, token: "dest", occurrence: 4 },
      { file: "Factory.kt", line: 5, token: "metric", target: { file: "defs/Defs.kt", line: 5, token: "metric" } },
      { file: "Factory.kt", line: 5, token: "flag", target: { file: "defs/Defs.kt", line: 5, token: "flag" } },
      {
        file: "Constructors.kt",
        line: 21,
        token: "count",
        target: { file: "Constructors.kt", line: 19, token: "count" },
      },
    ],
    local: {
      declaration: { file: "Main.kt", line: 8, token: "dest" },
      reads: [
        { file: "Main.kt", line: 9, token: "dest", occurrence: 2 },
        { file: "Main.kt", line: 10, token: "dest" },
        { file: "Main.kt", line: 11, token: "dest" },
      ],
      renameSafe: true,
    },
    imported: {
      declaration: { file: "defs/Defs.kt", line: 3, token: "shared" },
      reads: [{ file: "Main.kt", line: 15, token: "shared" }],
      importedAt: { file: "Main.kt", line: 3, token: "shared" },
      renameSafe: true,
    },
    parameters: [
      {
        declaration: { file: "Main.kt", line: 17, token: "tick" },
        reads: [
          { file: "Main.kt", line: 18, token: "tick" },
          { file: "Main.kt", line: 19, token: "tick" },
          { file: "Main.kt", line: 19, token: "tick", occurrence: 2 },
        ],
        renameSafe: true,
      },
      {
        declaration: { file: "Main.kt", line: 21, token: "amount" },
        reads: [
          { file: "Main.kt", line: 22, token: "amount" },
          { file: "Main.kt", line: 22, token: "amount", occurrence: 2 },
        ],
        ...byEngine(
          "a constructor in Kotlin",
          { renameSafe: false, doubt: "Constructors.kt:11:38" },
          { renameSafe: true },
        ),
      },
      {
        declaration: { file: "Main.kt", line: 21, token: "step" },
        reads: [
          { file: "Main.kt", line: 22, token: "step" },
          { file: "Main.kt", line: 23, token: "step" },
          { file: "Main.kt", line: 23, token: "step", occurrence: 2 },
        ],
        renameSafe: true,
      },
      {
        declaration: { file: "Main.kt", line: 25, token: "marker" },
        reads: [{ file: "Main.kt", line: 26, token: "marker" }],
        renameSafe: true,
      },
      {
        declaration: { file: "Main.kt", line: 29, token: "dest" },
        reads: [
          { file: "Main.kt", line: 30, token: "dest" },
          { file: "Main.kt", line: 31, token: "dest", occurrence: 2 },
          { file: "Main.kt", line: 32, token: "dest" },
          { file: "Main.kt", line: 32, token: "dest", occurrence: 2 },
        ],
        renameSafe: true,
      },
      {
        declaration: { file: "Main.kt", line: 35, token: "dest" },
        reads: [
          { file: "Main.kt", line: 35, token: "dest", occurrence: 2 },
          { file: "Main.kt", line: 35, token: "dest", occurrence: 3 },
          { file: "Main.kt", line: 35, token: "dest", occurrence: 5 },
        ],
        ...byEngine("a Java or Kotlin call among overloads", { partial: true as const }, { doubt: "Main.kt:35:60" }),
        renameSafe: false,
      },
      {
        declaration: { file: "Main.kt", line: 38, token: "width" },
        reads: [{ file: "Main.kt", line: 39, token: "width" }],
        renameSafe: true,
      },
      {
        declaration: { file: "Main.kt", line: 40, token: "height" },
        reads: [{ file: "Main.kt", line: 41, token: "height" }],
        renameSafe: true,
      },
      {
        declaration: { file: "Factory.kt", line: 4, token: "metric" },
        reads: [{ file: "Factory.kt", line: 5, token: "metric", occurrence: 2 }],
        ...byEngine("a constructor in Kotlin", { renameSafe: false, doubt: "Factory.kt:5:20" }, { renameSafe: true }),
      },
      {
        declaration: { file: "Constructors.kt", line: 3, token: "level" },
        reads: [{ file: "Constructors.kt", line: 6, token: "level" }],
        renameSafe: true,
      },
      {
        declaration: { file: "Constructors.kt", line: 9, token: "initial" },
        reads: [{ file: "Constructors.kt", line: 10, token: "initial" }],
        renameSafe: true,
      },
      {
        declaration: { file: "Constructors.kt", line: 10, token: "amount" },
        reads: [
          { file: "Constructors.kt", line: 10, token: "amount", occurrence: 2 },
          { file: "Constructors.kt", line: 11, token: "amount" },
          { file: "Constructors.kt", line: 12, token: "amount" },
          { file: "Constructors.kt", line: 16, token: "amount" },
        ],
        renameSafe: true,
      },
      {
        declaration: { file: "Constructors.kt", line: 15, token: "amount" },
        reads: [{ file: "Constructors.kt", line: 16, token: "amount", occurrence: 2 }],
        renameSafe: true,
      },
      {
        declaration: { file: "Constructors.kt", line: 19, token: "count" },
        ...byEngine(
          "a constructor in Kotlin",
          {
            reads: [{ file: "Constructors.kt", line: 20, token: "count", occurrence: 2 }],
            partial: true as const,
            renameSafe: false,
          },
          {
            reads: [
              { file: "Constructors.kt", line: 20, token: "count", occurrence: 2 },
              { file: "Constructors.kt", line: 21, token: "count" },
            ],
            renameSafe: true,
          },
        ),
      },
      {
        declaration: { file: "Constructors.kt", line: 20, token: "count" },
        reads: [{ file: "Constructors.kt", line: 20, token: "count", occurrence: 3 }],
        ...byEngine("a constructor in Kotlin", { partial: true as const, renameSafe: false }, { renameSafe: true }),
      },
      {
        declaration: { file: "Constructors.kt", line: 24, token: "duration" },
        reads: [
          { file: "Constructors.kt", line: 25, token: "duration", occurrence: 2 },
          { file: "Constructors.kt", line: 26, token: "duration" },
        ],
        renameSafe: true,
      },
      {
        declaration: { file: "Constructors.kt", line: 29, token: "limit" },
        reads: [
          { file: "Constructors.kt", line: 30, token: "limit", occurrence: 2 },
          { file: "Constructors.kt", line: 31, token: "limit" },
        ],
        renameSafe: true,
      },
    ],
    namedCall: "g(dest /* label */ = dest)",
    positionalCall: "g(dest)",
  },
  php: {
    language: "php",
    file: "Main.php",
    files: { "Main.php": PHP_SOURCE, "Defs.php": "<?php\nnamespace Defs;\nconst shared = 7;\n" },
    labels: byEngine(
      "an argument that PHP passes by name",
      PHP_LABELS.map(({ target: _target, ...label }) => label),
      PHP_LABELS,
    ),
    local: {
      declaration: { file: "Main.php", line: 6, token: "$dest" },
      reads: [
        { file: "Main.php", line: 7, token: "$dest" },
        { file: "Main.php", line: 8, token: "$dest" },
        { file: "Main.php", line: 9, token: "$dest" },
      ],
    },
    imported: {
      declaration: { file: "Defs.php", line: 3, token: "shared" },
      reads: [{ file: "Main.php", line: 12, token: "shared", occurrence: 2 }],
      importedAt: { file: "Main.php", line: 2, token: "shared" },
      renameSafe: true,
    },
    namedCall: "g(dest: $dest)",
    positionalCall: "g($dest)",
  },
  swift: {
    language: "swift",
    file: "Main.swift",
    files: { "Main.swift": SWIFT_SOURCE, "Use.swift": "func value_only() -> Dest { Dest() }\n" },
    labels: [
      { file: "Main.swift", line: 11, token: "dest" },
      { file: "Main.swift", line: 17, token: "Dest" },
      { file: "Main.swift", line: 18, token: "Dest" },
      { file: "Main.swift", line: 19, token: "Dest" },
      { file: "Main.swift", line: 13, token: "Dest" },
    ],
    local: {
      declaration: { file: "Main.swift", line: 10, token: "dest" },
      reads: [
        { file: "Main.swift", line: 11, token: "dest", occurrence: 2 },
        { file: "Main.swift", line: 12, token: "dest" },
        { file: "Main.swift", line: 13, token: "dest" },
        { file: "Main.swift", line: 14, token: "dest" },
      ],
      renameSafe: true,
    },
    imported: {
      declaration: { file: "Main.swift", line: 2, token: "Dest" },
      reads: [
        { file: "Use.swift", line: 1, token: "Dest" },
        { file: "Use.swift", line: 1, token: "Dest", occurrence: 2 },
      ],
      renameSafe: true,
    },
    namedCall: "g(dest: dest)",
    positionalCall: "g(dest)",
  },
};

function targetsOf(fixture: Fixture): Target[] {
  return [fixture.local, fixture.imported, ...(fixture.parameters ?? [])];
}

async function positionOf(root: string, site: Site): Promise<string> {
  const { line, column } = await requestAt(root, site);
  return `${site.file}:${line}:${column}`;
}

export async function expectKeywordArgumentGoto(root: string, index: ProjectIndex, fixture: Fixture): Promise<void> {
  for (const label of fixture.labels) {
    const answer = await goToDefinition(index, await requestAt(root, label));
    const isKotlin = fixture.language === "kotlin";
    const target = isKotlin ? byEngine("a Java or Kotlin call among overloads", undefined, label.target) : label.target;
    if (target) {
      expect(answer.status === "ok" && siteOf(root, answer.definition.file, answer.definition.range)).toBe(
        await positionOf(root, target),
      );
    } else {
      const opened =
        answer.status === "ok" ? ` opens ${siteOf(root, answer.definition.file, answer.definition.range)}` : "";
      expect(answer.status, `${await positionOf(root, label)}${opened}`).toBe("not_found");
    }
  }
  for (const target of targetsOf(fixture)) {
    const expected = await positionOf(root, target.declaration);
    for (const read of target.reads) {
      const answer = await goToDefinition(index, await requestAt(root, read));
      expect(answer.status === "ok" && siteOf(root, answer.definition.file, answer.definition.range)).toBe(expected);
    }
  }
}

async function referencePositions(root: string, target: Target): Promise<string[]> {
  const sites = [target.declaration, ...target.reads];
  if (target.importedAt) sites.push(target.importedAt);
  return (await Promise.all(sites.map((site) => positionOf(root, site)))).sort();
}

export async function expectKeywordArgumentReferences(
  root: string,
  index: ProjectIndex,
  fixture: Fixture,
): Promise<void> {
  for (const target of targetsOf(fixture)) {
    const answer = await findReferences(index, await requestAt(root, target.declaration));
    expect(answer.status).toBe("ok");
    if (answer.status !== "ok") return;
    if (target.partial) {
      expect(answer.referenceCoverage.state, await positionOf(root, target.declaration)).toBe("partial");
      expect(answer.referenceCoverage.reasons).toContain("strategy_unavailable");
    } else if (target.doubt) {
      expectReferenceDoubt(answer.referenceCoverage, root, target.doubt);
    } else {
      expect(answer.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    }
    expect(answer.references.map((ref) => siteOf(root, ref.file, ref.range)).sort()).toEqual(
      await referencePositions(root, target),
    );
  }
}

async function expectKeywordArgumentRename(snapshot: AgentProjectSnapshot, fixture: Fixture): Promise<void> {
  const { root, index } = snapshot;
  for (const target of targetsOf(fixture)) {
    if (target.renameSafe === undefined) continue;
    const request = await requestAt(root, target.renameFrom ?? target.declaration);
    const answer = target.renameFrom ? await findReferences(index, request) : await goToDefinition(index, request);
    expect(answer.status).toBe("ok");
    if (answer.status !== "ok") return;
    const preview = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(answer.definition),
      newName: "relocated",
    });
    if (target.doubt) expectRenameDoubt(preview, target.doubt);
    else expect(preview.safe).toBe(target.renameSafe);
    expect(preview.edits.map((edit) => siteOf(root, path.resolve(root, edit.file), edit.range)).sort()).toEqual(
      await referencePositions(root, target),
    );
    const renamedByFile = new Map<string, string>();
    for (const edit of preview.edits.toReversed()) {
      const source = renamedByFile.get(edit.file) ?? fixture.files[edit.file]!;
      const { start, end } = edit.range;
      expect(source.slice(start.index, end.index)).toBe(edit.oldText);
      renamedByFile.set(edit.file, source.slice(0, start.index) + edit.newText + source.slice(end.index));
    }
    const updated = renamedByFile.get(fixture.file);
    const original = fixture.files[fixture.file]!;
    if (target === fixture.local) {
      const callLine = fixture.local.reads[0]!.line - 1;
      if (original.split("\n")[callLine]?.includes(fixture.namedCall)) {
        expect(updated?.split("\n")[callLine]).toContain(fixture.namedCall.replace(/\bdest\)$/, "relocated)"));
      }
    } else if (target.partial) {
      expect(preview.unsafeSites.some((site) => site.reason === "unresolved_reference")).toBe(true);
    }
  }
}

function expectKeywordArgumentEdges(snapshot: AgentProjectSnapshot, fixture: Fixture): void {
  const graph = snapshot.symbolGraph;
  const declaration = fixture.imported.declaration;
  const decoyFile = fileIdentityKey(path.resolve(snapshot.root, declaration.file));
  const callers: Readonly<Record<string, true>> = {
    label_only: true,
    value_only: true,
    rec: true,
    step: true,
    use: true,
    trailing_label: true,
    selector_label: true,
    constructor_label: true,
    static_label: true,
    method_label: true,
    attribute_label: true,
  };
  const uses = graph.edges.flatMap((edge) => {
    if (edge.label !== "uses") return [];
    const from = graph.nodes.get(edge.from)?.name;
    const to = graph.nodes.get(edge.to);
    if (!from || !Object.hasOwn(callers, from) || to?.name !== declaration.token) return [];
    if (fileIdentityKey(to.file) !== decoyFile) return [];
    return [from];
  });
  if (fixture.language === "swift") {
    expect(uses).toEqual([]);
    expect(
      graph.edges.some(
        (edge) =>
          edge.label === "instantiates" &&
          graph.nodes.get(edge.from)?.name === "value_only" &&
          graph.nodes.get(edge.to)?.name === "Dest",
      ),
    ).toBe(true);
  } else {
    expect(uses).toEqual(fixture.imported.reads.length ? ["value_only"] : []);
  }
}

export async function withKeywordArgumentProject(
  fixture: Fixture,
  check: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkTmpDir(`cg-${fixture.language}-keyword-labels-`);
  try {
    await writeFiles(root, fixture.files);
    await check(root);
  } finally {
    closeDiskCacheDatabase(root);
    await fsp.rm(root, { recursive: true, force: true });
  }
}

export async function expectKeywordArgumentConsumers(
  root: string,
  index: ProjectIndex,
  fixture: Fixture,
): Promise<void> {
  for (const mod of index.byFile.values()) {
    expect(mod.nativeOutcome).toBe("used");
    expect(mod.parseErrorRanges).toEqual([]);
  }
  await expectKeywordArgumentGoto(root, index, fixture);
  await expectKeywordArgumentReferences(root, index, fixture);
  const snapshot = await snapshotOf(root, index);
  await expectKeywordArgumentRename(snapshot, fixture);
  expectKeywordArgumentEdges(snapshot, fixture);
}

export async function expectKeywordArgumentCacheTransitions(fixture: Fixture): Promise<void> {
  for (const cache of ["memory", "disk"] as const) {
    await withKeywordArgumentProject(fixture, async (root) => {
      const file = path.join(root, fixture.file);
      const movedName = `moved${path.extname(file)}`;
      const movedFile = path.join(root, movedName);
      const initial = fixture.files[fixture.file]!;
      const options = { threads: 1, logLevel: "silent" } as const;
      const check = async (current: Fixture | undefined, cached: boolean): Promise<void> => {
        const report: BuildReport = { timings: {} };
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        const warm = await buildProjectIndexIncremental(root, { ...options, cache, report });
        if (cached) expect(report.files?.cached).toBeGreaterThan(0);
        const indexes = [cold, warm];
        if (cache === "disk") {
          clearMemoryCache();
          closeDiskCacheDatabase(root);
          const reopenedReport: BuildReport = { timings: {} };
          indexes.push(await buildProjectIndex(root, { ...options, cache, report: reopenedReport }));
          expect(reopenedReport.files?.cached).toBe(cold.byFile.size);
        }
        for (const index of indexes) {
          if (current) await expectKeywordArgumentConsumers(root, index, current);
          else expect(index.byFile.size).toBe(Object.keys(fixture.files).length - 1);
        }
      };
      await check(fixture, false);
      const { importedAt, reads: importedReads, ...imported } = fixture.imported;
      if (importedAt) {
        const lines = initial.split("\n");
        lines[importedAt.line - 1] = "";
        const withoutImport = lines.join("\n");
        const isPhpInRust = fixture.language === "php" && byEngine("a PHP constant of another namespace", false, true);
        const isNameless = fixture.language === "python" || isPhpInRust;
        await fsp.writeFile(file, withoutImport);
        await check(
          {
            ...fixture,
            files: { ...fixture.files, [fixture.file]: withoutImport },
            labels: [...fixture.labels, ...importedReads],
            imported: {
              ...imported,
              reads: [],
              // In Python and PHP the name means nothing any more. Elsewhere another file can still declare it.
              ...(isNameless ? {} : { doubt: await positionOf(root, importedReads[0]!) }),
            },
          },
          true,
        );
        await fsp.writeFile(file, initial);
        await check(fixture, true);
      }

      const localSites = [fixture.local.declaration, ...fixture.local.reads];
      const newToken = fixture.local.declaration.token.startsWith("$") ? "$selected" : "selected";
      const lines = initial.split("\n");
      for (const site of localSites) {
        const { column } = await requestAt(root, site);
        const line = lines[site.line - 1]!;
        const offset = column - 1;
        lines[site.line - 1] = line.slice(0, offset) + newToken + line.slice(offset + site.token.length);
      }
      const renamed = lines.join("\n");
      await fsp.writeFile(file, renamed);
      const renamedSite = (site: Site): Site => ({ file: site.file, line: site.line, token: newToken });
      await check(
        {
          ...fixture,
          files: { ...fixture.files, [fixture.file]: renamed },
          local: {
            ...fixture.local,
            declaration: renamedSite(fixture.local.declaration),
            reads: fixture.local.reads.map(renamedSite),
          },
        },
        true,
      );
      await fsp.writeFile(file, initial);
      await check(fixture, true);

      const edited = initial.replace(fixture.namedCall, fixture.positionalCall);
      await fsp.writeFile(file, edited);
      await check(
        {
          ...fixture,
          files: { ...fixture.files, [fixture.file]: edited },
          labels: fixture.labels.slice(1),
          local: {
            ...fixture.local,
            reads: [{ ...fixture.local.reads[0]!, occurrence: 1 }, ...fixture.local.reads.slice(1)],
          },
        },
        true,
      );
      await fsp.rename(file, movedFile);
      const movedSite = (site: Site): Site => (site.file === fixture.file ? { ...site, file: movedName } : site);
      const movedTarget = (target: Target): Target => ({
        ...target,
        declaration: movedSite(target.declaration),
        ...(target.doubt ? { doubt: target.doubt.replace(fixture.file, movedName) } : {}),
        reads: target.reads.map(movedSite),
        ...(target.importedAt ? { importedAt: movedSite(target.importedAt) } : {}),
        ...(target.renameFrom ? { renameFrom: movedSite(target.renameFrom) } : {}),
      });
      const { [fixture.file]: _source, ...otherFiles } = fixture.files;
      await check(
        {
          ...fixture,
          file: movedName,
          files: { ...otherFiles, [movedName]: edited },
          labels: fixture.labels.slice(1).map((site) => ({
            ...movedSite(site),
            ...(site.target ? { target: movedSite(site.target) } : {}),
          })),
          local: {
            ...fixture.local,
            declaration: movedSite(fixture.local.declaration),
            reads: [
              { ...movedSite(fixture.local.reads[0]!), occurrence: 1 },
              ...fixture.local.reads.slice(1).map(movedSite),
            ],
          },
          imported: movedTarget(fixture.imported),
          ...(fixture.parameters ? { parameters: fixture.parameters.map(movedTarget) } : {}),
        },
        true,
      );
      await fsp.rename(movedFile, file);
      await fsp.writeFile(file, initial);
      await check(fixture, true);
      await fsp.rm(file);
      await check(undefined, true);
      await fsp.writeFile(file, initial);
      await check(fixture, true);
    });
  }
}
