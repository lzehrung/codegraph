import path from "node:path";
import type { SyntaxNodeLike } from "../languages/types.js";
import { compareCodeUnits } from "../util/collections.js";
import { fileIdentityKey } from "../util/paths.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "./types.js";

const BUILD_TAG = /^\/\/go:build (!?[\w.]+)$/u;

/** Only an exact, single leading //go:build literal proves a complementary alternative. */
export function goSingleBuildTag(root: SyntaxNodeLike): string | undefined {
  let tag: string | undefined;
  for (let offset = 0, child = root.child(0); child; child = root.child(++offset)) {
    if (child.type === "package_clause") return tag;
    if (child.type !== "comment") return;
    const text = child.text.replace(/\r$/u, "");
    if (/^\/\/[ \t]*\+build\b/u.test(text)) return;
    if (!text.startsWith("//go:build")) continue;
    if (tag) return;
    tag = BUILD_TAG.exec(text)?.[1];
    if (!tag) return;
  }
}

export function goBuildTagsOppose(left: string | undefined, right: string | undefined): boolean {
  return !!left && !!right && (left === `!${right}` || right === `!${left}`);
}

/** The same base receiver name owns `T`, `*T` and `T[P]` methods. */
export function goMethodReceiverName(method: SyntaxNodeLike): SyntaxNodeLike | null {
  const parameter = method
    .childForFieldName("receiver")
    ?.namedChildren.find((child) => child.type === "parameter_declaration");
  let type = parameter?.childForFieldName("type") ?? null;
  while (type) {
    if (type.type === "type_identifier") return type;
    if (type.type === "generic_type") type = type.childForFieldName("type");
    else if (type.type === "pointer_type" || type.type === "parenthesized_type") type = type.namedChildren[0] ?? null;
    else return null;
  }
  return null;
}

export function isGoPackageFunction(definition: SymbolDef): boolean {
  return (
    definition.kind === SymbolKind.Function &&
    definition.callable?.kind === "function" &&
    !definition.isMember &&
    !definition.functionScoped &&
    definition.localName !== "init" &&
    definition.localName !== "_"
  );
}

export function isGoPackageVariable(definition: SymbolDef): boolean {
  return definition.kind === SymbolKind.Variable && !definition.isMember && !definition.functionScoped;
}

/** The candidates already share a Go declaration name and package (and receiver, for methods). */
export function goBuildTagPair(
  index: ProjectIndex,
  candidates: readonly SymbolDef[],
): readonly [representative: SymbolDef, alternate: SymbolDef] | undefined {
  const first = candidates[0];
  const second = candidates[1];
  if (candidates.length !== 2 || !first || !second) return;
  const firstKey = fileIdentityKey(first.file);
  const secondKey = fileIdentityKey(second.file);
  if (firstKey === secondKey) return;
  const left = index.byFile.get(firstKey);
  const right = index.byFile.get(secondKey);
  if (!goBuildTagsOppose(left?.goBuildTag, right?.goBuildTag)) return;
  // Use lexical Go filename order, without choosing an active build variant.
  return compareCodeUnits(path.basename(first.file), path.basename(second.file)) <= 0
    ? [first, second]
    : [second, first];
}
