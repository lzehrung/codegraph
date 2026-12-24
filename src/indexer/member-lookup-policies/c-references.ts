import { cFieldSelector } from "../../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import { cppMacroMayName, cppStarImportClosure } from "../navigation-cpp.js";
import { tryEnsureParsedContextForIndex } from "../parsed-cache.js";
import { reverseReachableModules } from "../reference-query-index.js";
import { SymbolKind, type ModuleIndex } from "../types.js";
import type { MemberLookupPolicy, ReceiverReferenceScan } from "./types.js";

function argumentCallee(node: SyntaxNodeLike): SyntaxNodeLike | null {
  if (node.type !== "identifier") return null;
  let list = node.parent;
  while (list?.type.endsWith("_expression")) list = list.parent;
  const call = list?.parent;
  return list?.type === "argument_list" && call?.type === "call_expression" ? call.childForFieldName("function") : null;
}

/** An unbound argument can be a macro's field spelling, but a real function takes expressions. */
export const cFieldArgumentUnproven: NonNullable<MemberLookupPolicy["unprovenReference"]> = (
  node,
  _reason,
  expected,
  { index, resolve, deps },
) => {
  const callee = expected.type === "field_identifier" ? argumentCallee(node) : null;
  if (!callee) return false;
  return resolve(callee).then(async (def) => {
    if (def?.kind !== SymbolKind.Function) return true;
    const parsed = await tryEnsureParsedContextForIndex(index, def.file);
    const parent = parsed && deps.nameNodeForDef(parsed, def)?.parent;
    return !parent || parent.type.startsWith("preproc_");
  });
};

const FIELD_REFERENCES: ReceiverReferenceScan = {
  additionalSites: {
    includes: (node) => cFieldSelector(node) || !!argumentCallee(node),
    unproven: cFieldSelector,
  },
  candidates(index, definition, _name, support) {
    const { modules } = reverseReachableModules(index, [definition.file], { throughImports: true });
    const names = [definition.localName];
    const keys = new Set<string>();
    for (const { file } of modules) {
      const key = fileIdentityKey(file);
      if (bloomFilterMayContainName(index.bloomFilters?.get(key), support, names)) keys.add(key);
    }
    return {
      keys,
      async findUnprovenFile() {
        // A macro in a sibling include can spell a field without spelling it in the caller.
        const name = support.normalizeIdentifier(definition.localName);
        const seen = new Set<ModuleIndex>();
        for (const module of modules) {
          for (const imported of cppStarImportClosure(index, module)) {
            if (seen.has(imported)) continue;
            seen.add(imported);
            const { file } = imported;
            if (!bloomFilterMayContainName(index.bloomFilters?.get(fileIdentityKey(file)), support, names)) continue;
            const parsed = await tryEnsureParsedContextForIndex(index, file);
            if (!parsed || cppMacroMayName(index, parsed, name)) return file;
          }
        }
      },
    };
  },
};

export const cFieldReferenceSyntax: NonNullable<MemberLookupPolicy["receiverReferenceSyntax"]> = (name) =>
  name.type === "field_identifier" ? FIELD_REFERENCES : undefined;
