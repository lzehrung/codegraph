import {
  noteRubyConstantMixins,
  rubyConstantPath,
  rubyLexicalHeaders,
  type RubyConstantDeclaration,
} from "../../util/ruby-tree.js";
import type { DeclarationHooks } from "../language-hook-types.js";
import { rubyOpeningPath } from "../name-lookup-policies/ruby-constant-paths.js";

/** The source spelling of an opening is local. A qualified opening's root can be declared in another file. */
export const rubyDeclarations: DeclarationHooks = {
  qualifyExport(node, _source, entry) {
    if (node.parent?.type === "scope_resolution") node = node.parent;
    const owner = node.parent;
    if (!owner || (node.type !== "constant" && node.type !== "scope_resolution")) return;
    const kind = owner.type;
    if (kind !== "class" && kind !== "module" && kind !== "assignment") return;
    const written = rubyConstantPath(node);
    const headers = rubyLexicalHeaders(node);
    const name = rubyOpeningPath(headers, written);
    if (!name) return;
    entry.exportedAs = name;
    const rubyConstant: RubyConstantDeclaration = { kind };
    const superclass = owner.childForFieldName("superclass");
    if (superclass) rubyConstant.superclass = rubyConstantPath(superclass.namedChildren[0]);
    noteRubyConstantMixins(owner, rubyConstant);
    if (headers.length && (written.includes("::") || headers.some((s, i) => i && s.includes("::")))) {
      rubyConstant.opening = written;
    }
    if (headers.length && (superclass || rubyConstant.mixins || rubyConstant.extensions || rubyConstant.opening))
      rubyConstant.headers = headers;
    entry.rubyConstant = rubyConstant;
  },
};
