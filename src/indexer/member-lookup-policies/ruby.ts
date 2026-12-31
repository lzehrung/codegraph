/** Ruby methods and generated accessors never name the local variables stored beside them. */
import path from "node:path";
import { rubyManifestUsesAutoloader } from "../../graphs/external/manifests.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { toRange } from "../../util/ast.js";
import {
  rubyReadsLocalAsOperand,
  rubyConstantArgument,
  rubyConstantPath,
  rubyDeclaredTypePath,
  rubyDeclaresLocalVariable,
  rubyIsBareRead,
  rubyLexicalHeaders,
  rubyMethodFamilyEvidence,
  rubyMethodFamilyLevel,
  rubyMethodIsPendingAt,
  rubyMethodNameLiteral,
  rubyMethodNameOwner,
  rubyMethodNameMayReferTo,
  rubyReferenceFamilyUnproven,
  rubyTypeNameMayReach,
  rubyTypeNameCall,
  rubyUnlistedLocalBinding,
  rubyUnplacedSelfCallMayReach,
} from "../../util/ruby-tree.js";
import {
  AMBIGUOUS_RECEIVER_MEMBER_REASON,
  UNPROVEN_RUBY_CLASS_BODY_METHOD_REASON,
  UNPROVEN_RUBY_SELF_METHOD_REASON,
} from "../ambiguous-resolution.js";
import { rubyLookupPath, rubyOpeningPath, rubyReference } from "../name-lookup-policies/ruby-constant-paths.js";
import type { ParsedFileContext } from "../parse-context.js";
import { ignoreQueryParseFailure } from "../parsed-cache.js";
import { localExportsByName, perIndexCache } from "../reference-query-index.js";
import { SymbolKind, type ProjectIndex, type Reference, type SymbolDef } from "../types.js";
import { rubyQualifiedOwner } from "./ruby-owner.js";
import type { MemberAccessRules, MemberLookupPolicy, MemberWalkRules } from "./types.js";

const NO_OWNER_REFINEMENTS = Promise.resolve();
const NO_CONSTRAINT_BASES = Promise.resolve([]);

// Ruby needs no overload, label, extension-part, or constraint refinements to the shared hierarchy walk.
const METHOD_WALK: MemberWalkRules = {
  spansHierarchy: false,
  memberVisible: (member) => member.kind !== SymbolKind.Variable,
  afterOwnerMatches: () => NO_OWNER_REFINEMENTS,
  selectionUse: (_visible, use) => use,
  hidesInherited: () => false,
  acceptsCall: () => true,
  fitsCall: () => true,
  standInAtFirstDeclaringLevel: false,
  partsShareBases: false,
  constraintBases: () => NO_CONSTRAINT_BASES,
};
const METHOD_WALK_RESULT = Promise.resolve(METHOD_WALK);
const METHOD_ACCESS: MemberAccessRules = {
  anyScope: false,
  use: "call",
  missReason: undefined,
  unnameableMember: (member) => (member.kind === SymbolKind.Variable ? AMBIGUOUS_RECEIVER_MEMBER_REASON : undefined),
};

/**
 * A call through a type's name (`Config.build`) runs the last class method of that name the type declares, as a later
 * `def` replaces an earlier one, or else its last instance method that something may hand to the type (`module_function`
 * or `extend self` in a module); an instance method of a class runs only on its instances, so the type name reaches none.
 * A local variable of the type's body or of one of its methods is no member. A call in the same file that runs while the
 * type body loads sees only the definitions before it.
 */
function typeNameMembers(
  candidates: readonly SymbolDef[],
  context: ParsedFileContext,
  sameFileUse: SyntaxNodeLike | undefined,
): readonly SymbolDef[] {
  const reachable: SymbolDef[] = [];
  let last: SymbolDef | undefined;
  let lastStart = -1;
  let lastClassMethod: SymbolDef | undefined;
  let lastClassMethodStart = -1;
  for (const candidate of candidates) {
    if (candidate.kind !== SymbolKind.Function) {
      reachable.push(candidate);
      continue;
    }
    const start = candidate.range.start.index;
    const end = candidate.range.end.index;
    if (start === undefined || end === undefined) return candidates;
    const declaration = context.tree.rootNode.descendantForIndex(start, end);
    const call = rubyTypeNameCall(declaration);
    if (call === "none") continue;
    reachable.push(candidate);
    if (sameFileUse && rubyMethodIsPendingAt(declaration, sameFileUse)) continue;
    if (start > lastStart) {
      last = candidate;
      lastStart = start;
    }
    if (start > lastClassMethodStart && call === "class-method") {
      lastClassMethod = candidate;
      lastClassMethodStart = start;
    }
  }
  const selected = lastClassMethod ?? last;
  return selected ? [selected] : reachable;
}

const relatedOwners = perIndexCache((index) => {
  const table = localExportsByName(index);
  function* links() {
    for (const [owner, entries] of table) {
      for (const { entry } of entries) {
        const fact = entry.rubyConstant;
        if (!fact || fact.kind === "assignment") continue;
        for (const [bases, levels, kind] of [
          [[fact.superclass], "#.", "class"],
          [fact.mixins, "#", "module"],
          [fact.extensions, ".", "module"],
        ] as const) {
          for (const base of bases ?? []) {
            if (base === undefined) continue;
            const ref = base && rubyReference(base, fact.headers ?? [], table);
            const mixin = kind === "module";
            const scope = ref && mixin ? { ...ref, namespaces: [...ref.namespaces, owner] } : ref;
            const path = scope && rubyLookupPath(table, scope, undefined, mixin);
            if (path === owner) continue;
            const known =
              path && table.get(path)?.every(({ entry }) => !entry.rubyConstant || entry.rubyConstant.kind === kind);
            for (const level of levels) {
              const child = owner + level;
              const parent = known ? path + (mixin ? "#" : level) : undefined;
              yield [child, parent, true] as const;
              if (parent) yield [parent, child, false] as const;
            }
          }
        }
      }
    }
  }
  return Map.groupBy(links(), ([from]) => from);
});

function namesAutoloadedFile(index: ProjectIndex, node: SyntaxNodeLike, file: string): boolean {
  if (node.parent?.type !== "class" && node.parent?.type !== "module") return false;
  const name = (node.childForFieldName("name") ?? node).text;
  const stem = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase();
  if (path.basename(file) !== `${stem}.rb`) return false;
  const written = index.byFile
    .values()
    .some(({ imports }) => imports.some((binding) => binding.kind === "star" && binding.rubyLoadForm === "autoload"));
  return written || (!!index.projectRoot && rubyManifestUsesAutoloader(index.projectRoot));
}

export const rubyMemberLookupPolicy: MemberLookupPolicy = {
  separateMemberScopes: true,
  selection: { firstDeclarationWins: true },
  receiverResolution: {
    syntax: { superCallType: "super" },
    access: { constantPaths: true, typeFileMembers: true },
  },
  ownerResolution: {
    lookup: { hierarchy: true },
    qualified: rubyQualifiedOwner,
    heritage: { constantPathType: "scope_resolution" },
  },
  typeNameMembers,
  typeNameMayReachFileMember: rubyTypeNameMayReach,
  memberAccessRules: () => METHOD_ACCESS,
  memberWalk: () => METHOD_WALK_RESULT,
  unprovenMembersRespectReceiverProof: true,
  referenceFamilyUnproven: rubyReferenceFamilyUnproven,
  async findUnprovenReferenceFile(index, definition, declaration, { sup }, hasReference, deps, isRename) {
    if (isRename && namesAutoloadedFile(index, declaration, definition.file)) return definition.file;
    if (rubyUnlistedLocalBinding(declaration, (node) => hasReference(definition.file, toRange(node)))) {
      return definition.file;
    }
    const level = definition.kind === SymbolKind.Function && rubyMethodFamilyLevel(declaration);
    if (!level) return;
    const headers = rubyLexicalHeaders(declaration);
    const header = headers.pop();
    if (!header) return;
    const table = localExportsByName(index);
    const owner = rubyOpeningPath(headers, header, table);
    const start = owner + (level === "class" ? "." : "#");
    const links = relatedOwners(index);
    if (!links.has(start)) return;
    const name = sup.normalizeIdentifier(definition.localName);
    const shared = new Set<string>();
    const checked = new Set([start]);
    for (const direction of ["ancestors", "descendants", "shared"] as const) {
      const upwards = direction === "ancestors";
      const siblings = direction === "shared";
      const seen = siblings ? shared : new Set([start]);
      for (const path of seen) {
        for (const [, related, above] of links.get(path) ?? []) {
          if (above !== upwards) continue;
          if (related) seen.add(related);
          else if (isRename) return definition.file;
        }
        if (checked.has(path)) continue;
        checked.add(path);
        let doubt: Pick<Reference, "file" | "range"> | undefined;
        for (const { entry } of table.get(path.slice(0, -1)) ?? []) {
          if (!entry.rubyConstant || entry.rubyConstant.kind === "assignment") continue;
          const ref = await deps.keywordClassRefFromDef(index, entry.target).catch(ignoreQueryParseFailure);
          if (!ref) return entry.target.file;
          const evidence = rubyMethodFamilyEvidence(
            ref.container.childForFieldName("body"),
            name,
            path.endsWith(".") ? "class" : "instance",
            sup.normalizeIdentifier,
            (token) => {
              if (siblings) return true;
              const listed = hasReference(ref.file, toRange(token));
              // Editing a listed template call still breaks other overrides it can dispatch to.
              if (listed && isRename && upwards) shared.add(path);
              return listed;
            },
          );
          if (evidence.declaration) {
            if (isRename) return { file: ref.file, range: toRange(evidence.declaration) };
            doubt = undefined;
            break;
          }
          if (evidence.use) doubt ??= { file: ref.file, range: toRange(evidence.use) };
        }
        if (doubt) return doubt;
      }
    }
  },
  unprovenReferenceCandidate(node, declaration) {
    if (rubyMethodNameLiteral(node)) {
      if (declaration.type === "constant" || declaration.type === "scope_resolution")
        return !!rubyConstantArgument(node);
      if (rubyDeclaresLocalVariable(declaration) || !rubyMethodNameOwner(node)) return false;
      return rubyMethodNameMayReferTo(declaration, node);
    }
    if (!rubyDeclaresLocalVariable(declaration)) return true;
    const call = node.parent;
    const methodToken = call?.type === "call" && call.childForFieldName("method")?.id === node.id;
    return !methodToken || rubyReadsLocalAsOperand(node, declaration);
  },
  unprovenReference(node, reason, declaration, { definition, index, sameFile }) {
    if (declaration.type === "constant" || declaration.type === "scope_resolution") {
      const dynamic = rubyMethodNameLiteral(node) && rubyConstantArgument(node);
      if (!dynamic) return false;
      const receiver = dynamic.childForFieldName("receiver");
      const owner = dynamic.parent?.type === "body_statement" && dynamic.parent.parent;
      const method = dynamic.childForFieldName("method")?.text;
      if (
        !receiver &&
        owner &&
        (owner.type === "class" || owner.type === "module") &&
        (method === "private_constant" || method === "public_constant" || method === "deprecate_constant")
      ) {
        const table = localExportsByName(index);
        const target = rubyOpeningPath(rubyLexicalHeaders(declaration), rubyConstantPath(declaration), table);
        const scope = rubyOpeningPath(
          rubyLexicalHeaders(owner),
          rubyConstantPath(owner.childForFieldName("name")),
          table,
        );
        return !scope || !target || target === `${scope}::${definition.localName}`;
      }
      if (receiver?.type !== "constant" || receiver.text === "Object") return true;
      const path = rubyDeclaredTypePath(declaration);
      return !path || !path.includes("::") || path.includes(`${receiver.text}::`);
    }
    if (rubyDeclaresLocalVariable(declaration)) return rubyReadsLocalAsOperand(node, declaration);
    let owner = declaration.parent;
    if (owner?.type === "setter" || owner?.type === "string") owner = owner.parent;
    const ordinaryMethod = owner?.type === "method" || owner?.type === "singleton_method";
    // A generated accessor's indexed declaration is its attr_* argument.
    const generatedMethod = owner?.type === "argument_list" && owner.parent?.type === "call";
    if (!ordinaryMethod && !generatedMethod) return false;
    if (rubyMethodNameLiteral(node)) return !!rubyMethodNameOwner(node);
    if (reason === AMBIGUOUS_RECEIVER_MEMBER_REASON) return true;
    // A call that no method of its own type proves may still run a top-level method, or one of a base or mixin.
    const unplacedSelfCall =
      reason === UNPROVEN_RUBY_CLASS_BODY_METHOD_REASON || reason === UNPROVEN_RUBY_SELF_METHOD_REASON;
    if (unplacedSelfCall || (!sameFile && rubyIsBareRead(node))) return rubyUnplacedSelfCallMayReach(declaration, node);
    const call = node.parent;
    if (call?.type !== "call" || call.childForFieldName("method")?.id !== node.id) return false;
    return !!call.childForFieldName("receiver");
  },
};
