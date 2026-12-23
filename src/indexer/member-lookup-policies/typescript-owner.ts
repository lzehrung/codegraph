import { memberContainerDef } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { typescriptParameterPropertyOwner } from "../index-language-policies/typescript-index.js";
import type { ProjectIndex } from "../types.js";
import type { MemberLookupDeps, MemberLookupPolicy, OwnerHooks } from "./types.js";

export const javascriptOwnerResolution: OwnerHooks = { lookup: { hierarchy: true } };
export const typescriptOwnerResolution: OwnerHooks = {
  inheritedMethodFamily: "typescript",
  lookup: { hierarchy: true, namespaceContainers: { internal_module: true, module: true } },
  declaredPropertyOwner,
};

function declaredPropertyOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const field = name.parent;
  if (field?.type !== "public_field_definition") return typescriptParameterPropertyOwner(name);
  if (field.childForFieldName("name")?.id !== name.id || field.parent?.type !== "class_body") return null;
  return field.parent.parent;
}

function instanceFieldOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const owner = declaredPropertyOwner(name);
  if (!owner || name.parent?.type !== "public_field_definition") return owner;
  for (let modifier = name.previousSibling; modifier; modifier = modifier.previousSibling) {
    if (modifier.type === "static") return null;
  }
  return owner;
}

function mayInheritField(
  index: ProjectIndex,
  file: string,
  owner: SyntaxNodeLike,
  baseFile: string,
  base: SyntaxNodeLike,
  declarationReaches: MemberLookupDeps["declarationReaches"],
): boolean | Promise<boolean> {
  const heritage = owner.namedChildren.find((child) => child.type === "class_heritage");
  if (!heritage?.namedChildren.some((child) => child.type === "extends_clause")) return false;
  const module = index.byFile.get(fileIdentityKey(file));
  const derived = module && memberContainerDef(module, owner);
  if (!derived) return true;
  const reached = declarationReaches(index, derived, { file: baseFile, containerStart: base.startIndex }, true);
  return reached.then((result) => result !== "no");
}

export const typescriptPropertyReferences: Pick<
  MemberLookupPolicy,
  "referenceFamilyUnproven" | "unprovenDeclarationCounterpart"
> = {
  referenceFamilyUnproven(name) {
    return (
      !!typescriptParameterPropertyOwner(name) &&
      !!name.parent?.namedChildren.some((child) => child.type === "override_modifier")
    );
  },
  unprovenDeclarationCounterpart(index, file, node, definition, name, { declarationReaches }) {
    if (!definition.isMember) return false;
    const promoted = typescriptParameterPropertyOwner(name);
    const candidatePromoted = typescriptParameterPropertyOwner(node);
    if (!promoted && !candidatePromoted) return false;
    const owner = promoted ?? instanceFieldOwner(name);
    const candidate = candidatePromoted ?? instanceFieldOwner(node);
    if (!owner || !candidate || owner === candidate) return false;
    // The ordinary reference walk does not link field redeclarations. A candidate that may
    // share the field's inheritance chain stays out of the edits and prevents a safe rename.
    const reached = mayInheritField(index, definition.file, owner, file, candidate, declarationReaches);
    if (reached instanceof Promise) {
      return reached.then(
        (related) => related || mayInheritField(index, file, candidate, definition.file, owner, declarationReaches),
      );
    }
    return reached || mayInheritField(index, file, candidate, definition.file, owner, declarationReaches);
  },
};
