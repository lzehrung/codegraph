import { TS_SUPPORT } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { typescriptPropertySignatureOwner } from "../../languages/definitions/typescript-properties.js";
import type { DeclarationHooks, ModuleIndexHooks } from "../language-hook-types.js";
import { typescriptSplitMethodName } from "../ts-callables.js";
import { SymbolKind, type SymbolDef } from "../types.js";
import { typescriptInheritedMethodSyntax } from "./typescript-inherited-methods.js";

function mergeTypeScriptNamespaceDeclarations(items: SymbolDef[]): SymbolDef[] {
  const byName = new Map<string, SymbolDef[]>();
  for (const item of items) {
    const group = byName.get(item.localName);
    if (group) group.push(item);
    else byName.set(item.localName, [item]);
  }
  const out: SymbolDef[] = [];
  const rank = (k: SymbolKind): number => {
    if (k === SymbolKind.Class) return 5;
    if (k === SymbolKind.Interface) return 4;
    if (k === SymbolKind.TypeAlias) return 3;
    if (k === SymbolKind.Function) return 2;
    return 1;
  };
  for (const group of byName.values()) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    if (group.every((item) => item.kind === SymbolKind.Function)) {
      out.push(...group);
      continue;
    }
    const sorted = [...group].sort((a, b) => rank(b.kind) - rank(a.kind));
    out.push(sorted[0]!);
  }
  return out;
}

/** Owner of the identifier that is both a constructor binding and an instance field. */
export function typescriptParameterPropertyOwner(name: SyntaxNodeLike): SyntaxNodeLike | null {
  if (name.type !== "identifier") return null;
  const parameter = name.parent;
  if (parameter?.type !== "required_parameter" && parameter?.type !== "optional_parameter") return null;
  for (let index = 0; ; index++) {
    const child = parameter.child(index);
    if (!child || child.startIndex >= name.startIndex) return null;
    if (child.type === "accessibility_modifier" || child.type === "readonly" || child.type === "override_modifier") {
      break;
    }
  }
  if (parameter.childForFieldName("pattern")?.id !== name.id) return null;
  const parameters = parameter.parent;
  const method = parameters?.parent;
  if (parameters?.type !== "formal_parameters" || method?.type !== "method_definition") return null;
  const body = method.parent;
  if (body?.type !== "class_body") return null;
  const constructor = method.childForFieldName("name");
  if (
    constructor?.type !== "property_identifier" ||
    TS_SUPPORT.normalizeIdentifier(constructor.text) !== "constructor"
  ) {
    return null;
  }
  for (let index = 0; ; index++) {
    const child = method.child(index);
    if (!child || child.startIndex >= constructor.startIndex) return body.parent;
    // `static constructor` is a member named constructor, not the class's constructor.
    if (
      child.type === "static" ||
      child.type === "get" ||
      child.type === "set" ||
      child.type === "async" ||
      child.type === "*"
    ) {
      return null;
    }
  }
}

export const typescriptDeclarations: DeclarationHooks = {
  inheritedMethods: typescriptInheritedMethodSyntax,
  memberName: typescriptPropertySignatureOwner,
  mergeLocals: mergeTypeScriptNamespaceDeclarations,
  promotedProperties: { variable: (name) => (typescriptParameterPropertyOwner(name) ? name : null) },
  splitMethodName: typescriptSplitMethodName,
};
export const typescriptModule: ModuleIndexHooks = { tsconfigPaths: true };
