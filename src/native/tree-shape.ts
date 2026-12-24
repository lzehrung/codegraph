import { markWindowsProcessDrainRequired } from "../util/windows-process-drain.js";
import type { NativeSyntaxTree } from "./contracts.js";

/**
 * Version cited when the installed binary does not export `extractLanguage`.
 *
 * Not a floor for the projected syntax tree. The `isMissing` column is newer than
 * this, so a shape mismatch must not advertise it as sufficient.
 */
export const REQUIRED_NATIVE_EXTRACTION_VERSION = "1.10.0";

/**
 * Cheap structural probe: only the columnar shape carries typed-array columns.
 * Checks `kindIds` is specifically a `Uint32Array` rather than any ArrayBuffer view --
 * `ArrayBuffer.isView` also accepts a `DataView`, which does not support indexed
 * access the way the columns do -- and that `nodeCount` is present, since the legacy
 * shape has no such field. `isMissing` must be a `Uint8Array` of that length; columnar
 * binaries from before that column are the same mismatch.
 */
export function isColumnarSyntaxTree(tree: unknown): tree is NativeSyntaxTree {
  if (typeof tree !== "object" || tree === null) return false;
  const candidate = tree as NativeSyntaxTree;
  return (
    typeof candidate.nodeCount === "number" &&
    candidate.kindIds instanceof Uint32Array &&
    candidate.isMissing instanceof Uint8Array &&
    candidate.isMissing.length === candidate.nodeCount
  );
}

export function nativeShapeMismatchMessage(): string {
  return (
    "The @lzehrung/codegraph-native version that ships with your Codegraph release is required; " +
    "the installed native binary returns the legacy syntax-tree shape without required projected syntax-tree columns. Reinstall the native package."
  );
}

/**
 * A binary from before query sets takes the query text on every extraction call. This build registers the queries once
 * and passes an id, so it cannot call such a binary.
 */
export function nativeQuerySetsUnavailableMessage(): string {
  return (
    "The @lzehrung/codegraph-native version that ships with your Codegraph release is required; " +
    "the installed native binary does not provide registerQuerySet and takes query text on every call. Reinstall the native package."
  );
}

const UINT32_COLUMNS = [
  "kindIds",
  "startRow",
  "startColumn",
  "startIndex",
  "endRow",
  "endColumn",
  "endIndex",
  "childOffsets",
  "childIds",
  "childFieldNameIds",
  "namedChildOffsets",
  "namedChildIds",
] as const satisfies ReadonlyArray<keyof NativeSyntaxTree>;

/** At most what a process can move in the 100 ms that its exit otherwise waits. */
const OWNED_TREE_BYTES = 32 * 1024 * 1024;

type Column = Uint32Array | Int32Array | Uint8Array;

/** A copy of `column` in memory that V8 owns. The addon's memory is released at once, on this thread. */
function takeColumn<T extends Column>(column: T): T;
function takeColumn(column: Column): Column {
  const owned = column.slice();
  if (column.buffer instanceof ArrayBuffer) column.buffer.transfer(0);
  return owned;
}

function byteLength(tree: NativeSyntaxTree): number {
  let bytes = tree.parentIds.byteLength + tree.named.byteLength + tree.isMissing.byteLength;
  for (const name of UINT32_COLUMNS) bytes += tree[name].byteLength;
  return bytes;
}

/**
 * Moves trees out of the addon's memory. V8 frees that memory on a thread of its own, which can abort a process that is
 * exiting on Windows (`windows-process-drain.ts`), so a process that holds any waits before it exits. A command that
 * parses a few files need not wait. For one that parses many, moving every tree would cost more than the wait: past
 * `budget` bytes a tree stays where it is.
 */
export function createTreeOwner(
  platform: NodeJS.Platform,
  budget: number,
): (tree: NativeSyntaxTree) => NativeSyntaxTree {
  let remaining = budget;
  return (tree) => {
    if (platform !== "win32") return tree;
    remaining -= byteLength(tree);
    if (remaining < 0) return leaveTree(tree);
    const owned = {
      ...tree,
      parentIds: takeColumn(tree.parentIds),
      named: takeColumn(tree.named),
      isMissing: takeColumn(tree.isMissing),
    };
    for (const name of UINT32_COLUMNS) owned[name] = takeColumn(tree[name]);
    return owned;
  };
}

/** Keeps a tree in the addon's memory, so the process waits before it exits. */
function leaveTree(tree: NativeSyntaxTree): NativeSyntaxTree {
  markWindowsProcessDrainRequired();
  return tree;
}

let ownTree = leaveTree;

/**
 * For a process that runs one command and exits: from here on, `takeSyntaxTree` moves trees out of the addon's memory.
 * Every other process leaves them there. A server, a watcher or a library caller may run for hours and would pay for
 * every copy to save one wait at its exit.
 */
export function moveSyntaxTreesOutOfTheAddon(): void {
  ownTree = createTreeOwner(process.platform, OWNED_TREE_BYTES);
}

/** For every tree that the addon returns on the main thread. */
export function takeSyntaxTree(tree: NativeSyntaxTree): NativeSyntaxTree {
  return ownTree(tree);
}
