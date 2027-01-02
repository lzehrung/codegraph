/**
 * Per-language additions to member navigation (`../navigation-goto.ts`) and to the detailed graph's call edges for
 * resolved member calls. A rule that depends on one language belongs in its policy here, never in a branch on the
 * language id inside a consumer, so go-to-definition, references, and the graph answer the same way. A language
 * without special rules has an empty policy.
 */
import { engineFileOf } from "../../engine/view.js";
import { externalSupertypeRenames, outsideContract } from "./external-supertype-rename.js";
import { phpMemberLookupPolicy } from "./php.js";
import { swiftMemberLookupPolicy } from "./swift.js";
import { outsideSupertype } from "./typescript-supertypes.js";
import { goCallableDeclarationPairs } from "./go-owner.js";
import { graphRulesFor } from "./graph-rules.js";
import { SymbolKind } from "../types.js";
import type { MemberLookupPolicy } from "./types.js";

export type {
  MemberCallEdge,
  MemberOwnerRef,
  RenameLinkageGraph,
  MemberUse,
  MemberLookupDeps,
  MemberWalkOwner,
  MemberWalkRules,
  MemberAccessRules,
  MemberLookupPolicy,
} from "./types.js";

const NO_POLICY: MemberLookupPolicy = {};
// A project can have common and target-specific Kotlin source without declaring its compiler target here.

/** A Go type satisfies an interface without naming it, also one of another module. */
const interfaceContract: MemberLookupPolicy["engineContract"] = (_index, target, { obstacles }) => {
  const isOfType = target.isMember || obstacles.some(({ neededBy }) => !!neededBy);
  const reason =
    "Go interface satisfaction is implicit; renaming this method may change which types satisfy an interface.";
  return Promise.resolve(target.kind === SymbolKind.Function && isOfType ? reason : undefined);
};

/** Names the outside type that a class or an interface around the member extends. */
const supertypeContract: MemberLookupPolicy["engineContract"] = async (index, target, { obstacles, isOpen }) => {
  const isNeeded = isOpen || obstacles.some(({ neededBy }) => neededBy === "outside type");
  if (!isNeeded || !target.isMember || target.localName === "constructor") return undefined;
  const base = await outsideSupertype(index, target);
  return base && outsideContract(base);
};

export const MEMBER_LOOKUP_POLICIES: Readonly<Record<string, MemberLookupPolicy>> = {
  c: { engineFindsRelatives: true },
  csharp: { engineFindsRelatives: true },
  cpp: { engineFindsRelatives: true },
  go: { callableDeclarationPairs: goCallableDeclarationPairs, engineContract: interfaceContract },
  js: { engineFindsRelatives: true, engineContract: supertypeContract },
  ts: { engineFindsRelatives: true, engineContract: supertypeContract },
  tsx: { engineFindsRelatives: true, engineContract: supertypeContract },
  kotlin: { engineFindsRelatives: true },
  java: { engineFindsRelatives: true },
  php: {
    ...phpMemberLookupPolicy,
    renameCompanions(args) {
      if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
      return externalSupertypeRenames.php(args);
    },
    engineFindsRelatives: true,
    graph: graphRulesFor("php"),
  },
  python: { engineFindsRelatives: true },
  ruby: { engineContract: supertypeContract },
  rust: { engineFindsRelatives: true },
  swift: { ...swiftMemberLookupPolicy, graph: graphRulesFor("swift") },
};

export function memberLookupPolicyFor(languageId: string): MemberLookupPolicy {
  return MEMBER_LOOKUP_POLICIES[languageId] ?? NO_POLICY;
}

/** The language policy's superset key for normalized member names. */
export function memberNameKeyFor(support: { readonly id: string }): MemberLookupPolicy["memberNameKey"] {
  return MEMBER_LOOKUP_POLICIES[support.id]?.memberNameKey;
}
