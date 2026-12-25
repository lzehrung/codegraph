import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { supportForFile } from "../src/languages.js";
import type { NativeBinding, NativeSyntaxTree } from "../src/native/contracts.js";
import { getNativeSyntaxTreeExecution } from "../src/native/execution.js";
import { loadBinding } from "../src/native/runtime.js";
import { createTreeOwner, moveSyntaxTreesOutOfTheAddon } from "../src/native/tree-shape.js";
import {
  resetWindowsProcessDrainForTests,
  wakesClosedTaskHandle,
  windowsProcessDrainIsRequired,
} from "../src/util/windows-process-drain.js";

const SOURCE = "export function add(left: number, right: number): number {\n  return left + right;\n}\n";

let binding: NativeBinding;

/** A tree as the addon returns it. */
function parse(): NativeSyntaxTree {
  if (!binding.parseSyntaxTree) throw new Error("The addon must parse syntax trees.");
  return binding.parseSyntaxTree(SOURCE, "ts");
}

function columns(tree: NativeSyntaxTree): Array<{ name: string; bytes: number }> {
  return Object.entries(tree).flatMap(([name, value]) =>
    ArrayBuffer.isView(value) ? [{ name, bytes: value.byteLength }] : [],
  );
}

describe("syntax trees in the addon's memory", () => {
  beforeEach(() => {
    const state = loadBinding();
    if (!state.loaded) throw new Error("The native addon is required.");
    binding = state.binding;
    // Loading the addon alone makes some Node releases wait; these tests look at the trees.
    resetWindowsProcessDrainForTests();
  });
  afterEach(() => resetWindowsProcessDrainForTests());

  it("moves every column out on Windows, so that the exit need not wait", () => {
    const tree = parse();
    const expected = structuredClone(tree);

    const owned = createTreeOwner("win32", 1024 * 1024)(tree);

    expect(owned).toEqual(expected);
    expect(columns(tree).filter(({ bytes }) => bytes)).toEqual([]);
    expect(windowsProcessDrainIsRequired()).toBe(false);
  });

  it("leaves a tree where it is past the budget, and makes the exit wait", () => {
    const first = parse();
    const second = parse();
    const expected = structuredClone(second);
    const size = columns(first).reduce((total, { bytes }) => total + bytes, 0);
    const take = createTreeOwner("win32", size + 1);

    take(first);
    expect(windowsProcessDrainIsRequired()).toBe(false);
    expect(take(second)).toBe(second);
    expect(second).toEqual(expected);
    expect(windowsProcessDrainIsRequired()).toBe(true);
  });

  it("does nothing off Windows", () => {
    const tree = parse();
    expect(createTreeOwner("linux", 1024 * 1024)(tree)).toBe(tree);
    expect(createTreeOwner("linux", 0)(tree)).toBe(tree);
    expect(windowsProcessDrainIsRequired()).toBe(false);
  });

  // Changes the module's state for the rest of this file, so it stays last.
  it("leaves a parsed tree in the addon's memory until a one-shot command asks to move them", () => {
    const support = supportForFile("add.ts")!;
    const kept = getNativeSyntaxTreeExecution(SOURCE, support).tree!;
    expect(columns(kept).every(({ bytes }) => bytes || !kept.nodeCount)).toBe(true);
    expect(windowsProcessDrainIsRequired()).toBe(true);

    resetWindowsProcessDrainForTests();
    moveSyntaxTreesOutOfTheAddon();
    const moved = getNativeSyntaxTreeExecution(SOURCE, support).tree!;

    expect(moved).toEqual(kept);
    // The moved tree needs no wait. Using the addon still does on the Node releases with the V8 task defect.
    expect(windowsProcessDrainIsRequired()).toBe(wakesClosedTaskHandle(process.versions.node));
  });
});
