import { declaresMembers, memberContainerDef } from "../../graphs/symbol-graph-detailed/receiver-calls.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { typescriptPropertySignatureOwner } from "../../languages/definitions/typescript-properties.js";
import { fileIdentityKey } from "../../util/paths.js";
import { typescriptParameterPropertyOwner } from "../index-language-policies/typescript-index.js";
import { typescriptCallableContainerKeyForNode } from "../ts-callables.js";
import type { ProjectIndex, SymbolDef } from "../types.js";
import { SymbolKind } from "../types.js";
import type { MemberLookupDeps, MemberLookupPolicy, OwnerHooks } from "./types.js";

export const javascriptOwnerResolution: OwnerHooks = { lookup: { hierarchy: true } };
export const typescriptOwnerResolution: OwnerHooks = {
  structuralPropertyOwner: typescriptPropertySignatureOwner,
  structuralPropertyMayBeGlobal(owner) {
    for (let scope = owner.parent; scope; scope = scope.parent) {
      if (scope.type === "export_statement") return false;
      if (
        scope.type === "ambient_declaration" &&
        scope.namedChildren.some((child) => child.type === "statement_block")
      ) {
        return true;
      }
      if (scope.type === "program") {
        return !scope.namedChildren.some(
          (child) => child.type === "import_statement" || child.type === "export_statement",
        );
      }
    }
    return false;
  },
  possibleStructuralImplementation(name) {
    if (classFieldOwner(name)) return true;
    const declaration = name.parent;
    const owner = declaration?.parent?.type;
    if (declaration?.type === "pair") {
      return owner === "object" && declaration.childForFieldName("key")?.id === name.id;
    }
    if (declaration?.type !== "method_definition" && declaration?.type !== "abstract_method_signature") return false;
    return (owner === "class_body" || owner === "object") && declaration.childForFieldName("name")?.id === name.id;
  },
  structuralRenameCollision(modules, def, newName, support) {
    const key = support.normalizeIdentifier(newName);
    if (key === support.normalizeIdentifier(def.localName)) return;
    // A structural peer or a derived type can already use the new name.
    for (const module of modules) {
      const collision = module.locals.find(
        (local) => local.isMember && support.normalizeIdentifier(local.localName) === key,
      );
      if (collision) return collision;
    }
  },
  positionedTypeName: "type_identifier",
  unrepresentedHeritageAlias: (declaration) =>
    declaration.type === "type_alias_declaration" && declaration.childForFieldName("value")?.type !== "object_type",
  *otherParts(locals, container, { sup, tree }) {
    if (container.type !== "interface_declaration") return;
    const name = container.childForFieldName("name");
    if (!name) return;
    const key = sup.normalizeIdentifier(name.text);
    const scope = typescriptCallableContainerKeyForNode(name);
    for (const local of locals) {
      if (!declaresMembers(local) || sup.normalizeIdentifier(local.localName) !== key) continue;
      const start = local.range.start.index;
      if (start === undefined || start === name.startIndex) continue;
      const other = tree.rootNode.descendantForIndex(start, local.range.end.index ?? start);
      if (other.parent?.type === container.type && typescriptCallableContainerKeyForNode(other) === scope) {
        yield other.parent;
      }
    }
  },
  inheritsMember(root, ancestor, memberName) {
    if (root.type === ancestor.type || root.type === "interface_declaration") return true;
    const name = memberName();
    return !name || !typescriptPropertySignatureOwner(name);
  },
  mergedInterfaceExport(name, locals, parsed) {
    const key = parsed.sup.normalizeIdentifier(name);
    let representative: SymbolDef | undefined;
    for (const local of locals) {
      if (parsed.sup.normalizeIdentifier(local.localName) !== key) continue;
      const start = local.range.start.index;
      if (start === undefined) continue;
      const declaration = parsed.tree.rootNode.descendantForIndex(start, local.range.end.index ?? start).parent;
      if (declaration?.type !== "interface_declaration") continue;
      const parent = declaration.parent;
      if (
        parent?.type !== "export_statement" ||
        parent.parent?.type !== "program" ||
        parent.child(1)?.type === "default"
      ) {
        continue;
      }
      if (representative) return representative;
      representative = local;
    }
    return undefined;
  },
  inheritedMethodFamily: "typescript",
  lookup: { hierarchy: true, namespaceContainers: { internal_module: true, module: true } },
  declaredPropertyOwner,
};

function declaredPropertyOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  return typescriptPropertySignatureOwner(name) ?? classFieldOwner(name);
}

function classFieldOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const field = name.parent;
  if (field?.type !== "public_field_definition") return typescriptParameterPropertyOwner(name);
  if (field.childForFieldName("name")?.id !== name.id || field.parent?.type !== "class_body") return null;
  return field.parent.parent;
}

function instanceFieldOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  const owner = classFieldOwner(name);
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
    if (definition.kind === SymbolKind.Variable && typescriptPropertySignatureOwner(name)) return !!candidatePromoted;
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
