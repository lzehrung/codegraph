import type { LanguageSupport } from "../../languages.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import type { SymbolDef } from "../../indexer/types.js";
import { sliceText } from "../../util/ast.js";
import {
  collectMemberAccessChain,
  memberAccessTraversalTypes,
  memberExpressionTypeFor,
  memberPropertyIdentifierTypes,
} from "../../util/member-access.js";
import { isIdentifierType } from "./ast.js";

export type MemberChainResolver = {
  memberExpressionType: string;
  propertyIdentifierTypes: string[];
  optionalMemberTypes: Set<string>;
  resolveMemberChainTarget: (chainNode: SyntaxNodeLike) => SymbolDef | null;
};

export function createMemberChainResolver(args: {
  sup: LanguageSupport;
  source: string;
  aliasToTargetModule: Map<string, string>;
  /** The key the alias map is stored under; a use-site spelling must go through it. */
  aliasKey: (name: string) => string;
  resolveMemberPathFromModule: (startFile: string, names: string[]) => SymbolDef | null;
  resolveNamespaceAlias?: (alias: string, useNode: SyntaxNodeLike) => string | undefined;
  resolveLiteralNamespace?: (object: SyntaxNodeLike) => string | undefined;
}): MemberChainResolver {
  const memberExpressionType = memberExpressionTypeFor(args.sup);
  const propertyIdentifierTypes = memberPropertyIdentifierTypes(args.sup);
  const optionalMemberTypes = memberAccessTraversalTypes(args.sup);

  const resolveMemberChainTarget = (chainNode: SyntaxNodeLike): SymbolDef | null => {
    const chain = collectMemberAccessChain({
      sup: args.sup,
      source: args.source,
      chainNode,
    });
    if (!chain) return null;
    let targetFile: string | undefined;
    if (isIdentifierType(args.sup, chain.base.type)) {
      const alias = sliceText(chain.base, args.source);
      targetFile = args.resolveNamespaceAlias
        ? args.resolveNamespaceAlias(alias, chain.base)
        : args.aliasToTargetModule.get(args.aliasKey(alias));
    } else {
      targetFile = args.resolveLiteralNamespace?.(chain.base);
    }
    if (!targetFile) return null;
    return args.resolveMemberPathFromModule(targetFile, chain.names);
  };

  return {
    memberExpressionType,
    propertyIdentifierTypes,
    optionalMemberTypes,
    resolveMemberChainTarget,
  };
}
