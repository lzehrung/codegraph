import { filterEarlierReplacedMembers, isGeneratedMember } from "../../languages/generated-members.js";
import type { NameResolution } from "../../indexer/name-resolution-types.js";
import type { ParsedFileProvider } from "../../indexer/parsed-cache.js";
import type { ParsedFileContext } from "../../indexer/parse-context.js";
import type { ReceiverSyntaxContext } from "../../indexer/member-lookup-policies/types.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../../indexer/types.js";

import { getCompilationUnitPeers } from "../../indexer/compilation-units.js";
import {
  isExportedDeclaration,
  isSwiftCrossFileHiddenSharedOwnerMember,
  isSwiftFileHiddenSharedOwnerMember,
} from "../../indexer/declaration-visibility.js";
import { goMethodReceiverName } from "../../indexer/go-build-tags.js";
import {
  cppCallIsInFunctionBody,
  cppLocalQualifiedMemberContainer,
  cppParameterDeclarationName,
  cppQualifiedCalleeName,
  resolveCppQualifiedMemberContainer,
} from "../../indexer/navigation-cpp.js";
import { resolveCppPositionedType } from "../../indexer/name-lookup-policies/c-family.js";
import {
  cppQualifiedInstanceOwner,
  csharpAliasAt,
  resolveCsharpQualifiedReceiverType,
  findTypeScriptNamespaceMemberCandidates,
  innermostNamespaceImport,
  isDirectKeywordMemberDeclaration,
  memberAcceptsCallAt,
  memberLookupDeps,
  qualifiedBaseNames,
  pythonSignatureReceiverTypeAtUse,
  resolvePhpObjectCreationTarget,
  resolveQualifiedMemberContainer,
  resolveSharedOwnerContainers,
  resolveSwiftAliasContainer,
  resolveSwiftAliasHeritage,
  supportsDeclaredFieldChains,
  writtenReceiverSharesTypeName,
  type SharedOwnerContainer,
} from "../../indexer/navigation-goto.js";
import {
  readRubyConstantReference,
  resolveRubyConstantReference,
} from "../../indexer/name-lookup-policies/ruby-constants.js";
import type { DeclaredReturnResolver } from "../../indexer/navigation.js";
import { csharpQualifiedNameNode, findClosestScopeBinding } from "../../indexer/scope-lookup.js";
import { bindsTypeParameter } from "../../indexer/type-parameters.js";
import type { ScopeIndex } from "../../indexer/scope-types.js";
import { csharpTypeOnlyName, isDeclaredNameNode, scopeNodesFor } from "../../indexer/scope-nodes.js";
import {
  findPhpImportAlias,
  inferPhpQualifiedReferenceImportType,
  isPhpQualifiedReferenceNode,
  phpTraitMethodIsAbstract,
  phpUnresolvedTraitMemberNames,
} from "../../indexer/navigation-php.js";
import { phpOwnerComposesUnprovenTrait, resolvePhpExplicitImport } from "../../indexer/php-namespace-symbols.js";
import {
  cjsRequireValueBinding,
  moduleLocalDefinitionsNamed,
  resolveImportTypeMember,
} from "../../indexer/navigation-resolve.js";
import { resolveEcmaPrivateName, selectMember } from "../../indexer/member-selection.js";
import type { MemberCallEdge } from "../../indexer/member-lookup-policies/index.js";
import type { GraphHooks, MemberLookupPolicy, OwnerHooks } from "../../indexer/member-lookup-policies/types.js";
import { kotlinThisNeedsScopeProof } from "../../indexer/kotlin-lambda-receiver.js";
import { kotlinHasTrailingLambda } from "../../indexer/kotlin-call-compatibility.js";
import { effectiveExplicitBinding } from "../../indexer/star-import-precedence.js";
import { isSwiftExtensionContainer } from "../../indexer/member-lookup-policies/swift-owner.js";
import { selectCsharpPartialRepresentative } from "../../indexer/member-lookup-policies/csharp-owner.js";
import { kotlinMayNameClassBare } from "../../indexer/member-lookup-policies/kotlin-owner.js";
import { supportForFileWithoutHeaderSample, type LanguageSupport } from "../../languages.js";
import { isModuleNameCandidate } from "../../indexer/name-lookup-policies/imports.js";
import { isJsTsLanguage } from "../../languages/js-family.js";
import {
  getCallArgumentCount,
  memberLookupBinding,
  type GraphParameterShapes,
} from "../../languages/callable-arity.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { isCommentNode, sliceText, toRange } from "../../util/ast.js";
import { rustStructFieldOwner } from "../../indexer/scope-binding-policies/rust-pattern-syntax.js";
import { rustImplTarget, rustModuleBase } from "../../indexer/member-lookup-policies/rust-receiver.js";
import {
  collectMemberAccessChain,
  getMemberAccessParts,
  invokedMemberName,
  isMemberAccessNode,
  isReceiverNameNode,
  isQualifiedTypeSuffix,
  kotlinQualifiedExpression,
  memberExpressionTypeFor,
  rustTokenTreeHoldsExpressions,
  rustTokenTreeNameFollowsSeparator,
} from "../../util/member-access.js";
import {
  rubyBareCallReaches,
  rubyBlockMayRebindSelf,
  rubyCallDependsOnSelf,
  rubyIsBareRead,
  rubyIsOperatorOnLocal,
  rubyFileMayHandModuleMethods,
  rubyModuleCallReachesInstanceMethod,
  rubyDeclaredTypePath,
  rubyModuleFunctionDeclaredAt,
  rubyNamesLocalVariable,
  rubyOtherFileMethodReaches,
} from "../../util/ruby-tree.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { isSwiftQualifiedTypeSuffix, isSwiftSubscriptAccess } from "../../util/swift-tree.js";
import { isJvmLanguage } from "../../util/syntax-tree.js";
import {
  MEMBER_ACCESS_ROWS,
  type ReceiverAncestorClause,
  type ReceiverAncestorEmbed,
  type ReceiverAncestryRelation,
} from "../../util/member-access-tables.js";
import { localExportsNamed } from "../../indexer/reference-query-index.js";
import { fileIdentityKey } from "../../util/paths.js";
import { defNodeId, type SymbolGraph } from "../symbol-graph.js";
import {
  declarationMemberArity,
  DETAILED_CALL_NODE_TYPES,
  findFirstNodeByType,
  isIdentifierType,
  type CallerContextSyntaxRules,
  type DetailedClassNode,
  type DetailedDeclarationPassResult,
  type DetailedFunctionNode,
} from "./ast.js";
import type { FileUnitWriter } from "./file-units.js";
import {
  CALL_ARGUMENT_NODE_TYPES,
  classifyReceiver,
  constructionTypeName,
  declarationIsStaticEquivalent,
  declarationNodeIsStatic,
  cppQualifiedNameSegments,
  declaredSupertypeKind,
  declaresMembers,
  isAnonymousMemberContainer,
  isNonBaseHeritageArgument,
  isUnprovenHeritageExpression,
  kotlinExtensionReceiverTypeNode,
  memberContainerDef,
  nearestMemberContainer,
  receiverSyntaxDeps,
  receiverCallAccess,
  supportsReceiverMemberOverloads,
  type ReceiverCallAccess,
  type MemberArityRange,
  type ReceiverProof,
  importTypeQuerySpecifier,
} from "./receiver-calls.js";
import {
  cppOutOfLineOwnerPath,
  cppOutOfLineMemberDeclarationNode,
} from "../../indexer/member-lookup-policies/cpp-receiver.js";
import type { ReceiverBinding, ReceiverMemberScope } from "./receiver-types.js";

type EdgePassContext = ReceiverSyntaxContext & {
  index: ProjectIndex;
  sup: LanguageSupport;
  memberNamePattern: RegExp | undefined;
  source: string;
  tree: SyntaxTreeLike;
  moduleEntry: ModuleIndex;
  scopeIndex: ScopeIndex;
  callableBindingGroups: GraphHooks["callableBindingGroups"];
  namedNodeTypes: GraphHooks["namedNodeTypes"];
  abstractMemberOwnerType: string | undefined;
  memberVisibility: GraphHooks["memberVisibility"];
  ignoredBaseSpecifierTypes: GraphHooks["ignoredBaseSpecifierTypes"];
  preservedBaseSpecifierTypes: GraphHooks["preservedBaseSpecifierTypes"];
  invalidClassHeritage: GraphHooks["invalidClassHeritage"];
  callableNameForm: GraphHooks["callableNameForm"];
  scopePathType: GraphHooks["scopePathType"];
  membersNeedReceiver: GraphHooks["membersNeedReceiver"];
  memberOwnerSyntax: GraphHooks["memberOwnerSyntax"];
  qualifiedTypeChains: GraphHooks["qualifiedTypeChains"];
  namespaceDeclarationMembers: GraphHooks["namespaceDeclarationMembers"];
  positionedAliasProof: GraphHooks["positionedAliasProof"];
  typeCallsInstantiate: GraphHooks["typeCallsInstantiate"];
  memberReadSelector: GraphHooks["memberReadSelector"];
  memberCallEdge: MemberLookupPolicy["callEdge"];
  dottedCallsUseMemberLookup: MemberLookupPolicy["dottedCallsUseMemberLookup"];
  graphDeclarationParameters: GraphParameterShapes | undefined;
  /**
   * The file's unit: every node, edge, and side-table fact the passes produce goes into it, and its reads answer from
   * the base graph plus this unit's own writes.
   */
  unit: FileUnitWriter;
  membersOnly: boolean;
  memberExpressionType: string;
  propertyIdentifierTypes: string[];
  optionalMemberTypes: Set<string>;
  aliasToTargetDef: Map<string, SymbolDef>;
  aliasToTargetModule: Map<string, string>;
  /** The key both alias tables above are stored under; a use-site spelling must go through it. */
  aliasKey: (name: string) => string;
  /** Whether the two alias tables above, built for the whole file, answer for `name` at `node`. */
  aliasTableAnswers: (name: string, node: SyntaxNodeLike, positionedResolution?: NameResolution | null) => boolean;
  resolveIdentifier: (name: string, node: SyntaxNodeLike, resolution?: NameResolution | null) => SymbolDef | null;
  /** The shared lookup's raw answer, including steps deferred to async member lookup. */
  resolveName: (name: string, node: SyntaxNodeLike, skipKotlinQualifiedExpression?: boolean) => NameResolution | null;
  /** Runs deferred steps with the graph's rules; returns an indexed target or null. */
  settleName: (name: string, node: SyntaxNodeLike, resolution: NameResolution | null) => Promise<SymbolDef | null>;
  /** Whether a text-indexed import alias remains visible after lexical scope lookup. */
  moduleAliasIsUnshadowed: (name: string, node: SyntaxNodeLike) => boolean;
  resolveExportFrom: (file: string, exportedName: string) => SymbolDef | null;
  resolveMemberChainTarget: (chainNode: SyntaxNodeLike) => SymbolDef | null;
  resolveMemberAccessTarget: (node: SyntaxNodeLike, onBoundExtension?: () => void) => Promise<SymbolDef | null>;
  resolveWrittenOwner: (
    receiver: SyntaxNodeLike,
    node: SyntaxNodeLike,
    construction?: SyntaxNodeLike,
  ) => Promise<SymbolDef | null | undefined>;
  resolveDeclaredReturn: DeclaredReturnResolver;
  /** Whether a C++ definition declares a class, struct, or union (not a namespace). */
  cppDeclaresClass: (def: SymbolDef) => boolean;
  /**
   * Memoized shared-owner peer defs, keyed by owner file and container span. The map is
   * shared across the per-file passes, so the owner file must stay in the key: two files
   * can declare same-spanned containers (identical partial bodies) whose peer sets differ.
   */
  sharedOwnerPeers: Map<string, Promise<SharedOwnerPeer[]>>;
  /** Loads syntax needed to recover declaration metadata for cross-file member definitions. */
  loadParsedFile: (file: string) => Promise<ParsedFileContext | null>;
  /** Whether some function of the project that is not a member of a type has exactly this name. */
  mayNameFreeFunction: (name: string) => boolean;
  /** Files the shared name lookup reads synchronously for this module, such as `using static` targets. */
  parsedFiles: ParsedFileProvider;
};

function ensureNode(context: EdgePassContext, def: SymbolDef): string {
  return context.unit.ensureNode(def);
}
function markImplementationTarget(
  context: EdgePassContext,
  id: string,
  declarationNode: SyntaxNodeLike,
  declarationSource: string,
  def: SymbolDef,
): void {
  const declaration = sliceText(declarationNode, declarationSource);
  const nameIndex = declaration.indexOf(def.localName);
  const prefix = nameIndex >= 0 ? declaration.slice(0, nameIndex) : declaration;
  if (!/\b(?:abstract|virtual|override)\b/.test(prefix)) return;
  context.unit.markImplementationTarget(id);
}
function markMemberArity(context: EdgePassContext, id: string, declarationNode: SyntaxNodeLike): void {
  const arity = declarationMemberArity(declarationNode, context.graphDeclarationParameters);
  if (arity === undefined) return;
  context.unit.setMemberArity(id, arity);
}

function mergeCppCallableShapes(...defs: Array<SymbolDef | undefined>): MemberArityRange | undefined {
  let merged: MemberArityRange | undefined;
  for (const def of defs) {
    const arity = def?.callable?.arity;
    if (!arity) continue;
    if (!merged) {
      merged = { min: arity.minArgs, max: arity.maxArgs };
      continue;
    }
    merged.min = Math.min(merged.min, arity.minArgs);
    if (merged.max === null || arity.maxArgs === null) merged.max = null;
    else merged.max = Math.max(merged.max, arity.maxArgs);
  }
  return merged;
}

/** The member call form determines whether a declared receiver takes an argument. */
function acceptedMemberArityRange(context: EdgePassContext, def: SymbolDef): MemberArityRange | undefined {
  if (!supportsReceiverMemberOverloads(context.sup.id)) return undefined;
  const callable = def.callable;
  const range =
    memberLookupBinding(context.sup.id) === "unbound" ? (callable?.unboundArity ?? callable?.arity) : callable?.arity;
  return range ? { min: range.minArgs, max: range.maxArgs } : undefined;
}

function recordMemberLookupIdentity(
  context: EdgePassContext,
  definitionId: string,
  memberId: string,
  memberScope: ReceiverMemberScope,
  arityRange: MemberArityRange | undefined,
): void {
  context.unit.setReceiverMemberScope(definitionId, memberScope);
  if (memberId !== definitionId) context.unit.setReceiverMemberScope(memberId, memberScope);
  if (!arityRange) return;
  context.unit.setReceiverMemberArity(definitionId, arityRange);
  if (memberId !== definitionId) context.unit.setReceiverMemberArity(memberId, arityRange);
}

function recordDefEdge(
  context: EdgePassContext,
  fromId: string,
  target: SymbolDef,
  label: string,
  siteNode?: SyntaxNodeLike,
): void {
  // A recovered C++ initializer (`FMT_CONSTEXPR T(const U& v) : value(v) {}`) can parse as a call outside any function
  // body. Such a call never calls a data member.
  const cppDataMember = !!context.scopePathType && target.isMember && target.kind === SymbolKind.Variable;
  if (label === "calls" && cppDataMember && siteNode && !cppCallIsInFunctionBody(siteNode)) return;
  const toId = ensureNode(context, target);
  context.unit.recordEdge(
    fromId,
    toId,
    label,
    siteNode ? { file: context.moduleEntry.file, range: toRange(siteNode) } : undefined,
  );
}

function tryResolveChain(context: EdgePassContext, node: SyntaxNodeLike, fromId?: string, label = "uses"): boolean {
  const targetDef = context.resolveMemberChainTarget(node);
  if (targetDef && fromId) {
    recordDefEdge(context, fromId, targetDef, label, node);
    return true;
  }
  return !!targetDef;
}

/** Records an edge for a resolvable target node. Returns whether a target was resolved. */
function tryResolveNode(
  context: EdgePassContext,
  node: SyntaxNodeLike,
  fromId: string,
  label: string,
  resolution?: NameResolution | null,
): boolean {
  const scopePathType = context.scopePathType;
  if (scopePathType && node.type === scopePathType) {
    const name = cppQualifiedNameSegments(node, context.source).join("::");
    const target = context.resolveIdentifier(name, node);
    if (target) {
      recordDefEdge(context, fromId, target, label, node);
      return true;
    }
    return false;
  }
  if (
    isIdentifierType(context.sup, node.type) ||
    node.type === "type_identifier" ||
    context.namedNodeTypes?.[node.type]
  ) {
    const name = sliceText(node, context.source);
    const target = context.resolveIdentifier(name, node, resolution);
    if (target) {
      // A member that needs a receiver (Zig `Self.helper()`) is never the call of an unqualified identifier, even
      // inside its own struct.
      if (label === "calls" && context.membersNeedReceiver && target.isMember) return false;
      recordDefEdge(context, fromId, target, label, node);
      return true;
    }
  }
  if (context.optionalMemberTypes.has(node.type)) {
    return tryResolveChain(context, node, fromId, label);
  }
  return false;
}

/**
 * Rust macro arguments stay unparsed token trees, so `println!("{}", greet())` never forms a
 * call node even though goto resolves the identifier. An `identifier` directly followed by a
 * `(` group is a call in the argument list, resolved like a bare call. The macro's own name
 * sits outside the token tree and is never a call; a `!` gap marks a nested macro invocation,
 * and a `.` or `::` gap marks a member or path receiver that raw tokens cannot prove, matching
 * navigation's refusals inside token trees.
 */
function recordRustMacroArgumentCalls(context: EdgePassContext, tokenTree: SyntaxNodeLike, fromId: string): void {
  if (!rustTokenTreeHoldsExpressions(tokenTree)) return;
  const children = tokenTree.namedChildren;
  for (let index = 0; index + 1 < children.length; index += 1) {
    const name = children[index]!;
    const args = children[index + 1]!;
    if (name.type !== "identifier" || args.type !== "token_tree") continue;
    if (!args.text.startsWith("(")) continue;
    if (context.source.slice(name.endIndex, args.startIndex).trim()) continue;
    if (rustTokenTreeNameFollowsSeparator(name)) continue;
    tryResolveNode(context, name, fromId, "calls");
  }
}

/** A crate-qualified call can use this file's root function only when the crate owner and binding are proven. */
function rustCrateRootCall(
  context: EdgePassContext,
  access: ReceiverCallAccess,
  fromId: string,
): false | (() => Promise<void>) {
  if (access.accessNode.type !== "scoped_identifier" || access.receiver.type !== "crate") return false;
  if (!context.index.projectRoot) return false;
  const name = sliceText(access.property, context.source);
  const binding = findClosestScopeBinding(context.scopeIndex, name, access.property, context.sup);
  const declaration = binding?.node?.parent;
  if (binding?.kind !== "function" || declaration?.parent?.id !== context.tree.rootNode.id) return false;
  const target = context.resolveIdentifier(name, access.property);
  if (!target || target.kind !== SymbolKind.Function || target.range.start.index !== binding.def?.start.index) {
    return false;
  }
  return async () => {
    const crateRoot = await rustModuleBase(context.index, context.moduleEntry.file, "crate");
    if (crateRoot && fileIdentityKey(crateRoot) === fileIdentityKey(context.moduleEntry.file)) {
      recordDefEdge(context, fromId, target, "calls", access.property);
    }
  };
}

function getCallTarget(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const explicitTarget =
    node.childForFieldName("function") ??
    node.childForFieldName("callee") ??
    node.childForFieldName("name") ??
    node.childForFieldName("method") ??
    node.childForFieldName("member") ??
    node.childForFieldName("expression");
  // tree-sitter-typescript parses `await f<T>(x)` as a call whose callee is `await f`; the awaited
  // value is the call's result, so the callee is `f`.
  if (explicitTarget?.type === "await_expression" && node.childForFieldName("type_arguments")) {
    return explicitTarget.namedChildren[0] ?? null;
  }
  if (explicitTarget) return explicitTarget;
  // Kotlin and Swift calls name no callee field, so the sole non-argument child is it.
  const nonArgumentChildren = node.namedChildren.filter(
    (child) => !CALL_ARGUMENT_NODE_TYPES[child.type] && !isCommentNode(child),
  );
  return nonArgumentChildren.length === 1 ? (nonArgumentChildren[0] ?? null) : null;
}

function getNewTarget(node: SyntaxNodeLike): SyntaxNodeLike | null {
  const field =
    node.childForFieldName("constructor") ?? node.childForFieldName("type") ?? node.childForFieldName("name");
  if (field) return field;
  // PHP `new Base()` has no type field; the type is a `name` / `qualified_name` child and
  // `child(0)` is the `new` keyword, which is not a type.
  const namedType = node.namedChildren.find(
    (child) =>
      child.type === "type_identifier" ||
      child.type === "name" ||
      child.type === "qualified_name" ||
      child.type === "relative_name",
  );
  return namedType ?? node.child(0);
}

export function emitPythonDecoratorEdges(context: EdgePassContext, rootNode: SyntaxNodeLike): void {
  const addDecoratorUses = (node: SyntaxNodeLike): void => {
    if (node.type === "decorated_definition") {
      const fn = node.namedChildren.find((child) => child.type === "function_definition");
      if (fn) addDecoratorUses(fn);
      for (const decoratorChild of node.namedChildren) {
        if (decoratorChild.type !== "decorator") continue;
        const nameNode = fn?.childForFieldName("name");
        if (!nameNode) continue;
        const name = sliceText(nameNode, context.source);
        // A decorated function is a function: an earlier variable of the same name (a loop variable) is not it.
        const def = context.moduleEntry.locals.find(
          (local) => local.kind === SymbolKind.Function && local.localName === name,
        );
        if (!def) continue;
        const fromId = ensureNode(context, def);
        const expr =
          decoratorChild.childForFieldName?.("name") ?? decoratorChild.namedChildren?.[0] ?? decoratorChild.child(1);
        if (expr) tryResolveNode(context, expr, fromId, "decorates");
      }
    } else if (node.type === "function_definition") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const name = sliceText(nameNode, context.source);
        const def = context.moduleEntry.locals.find(
          (local) => local.kind === SymbolKind.Function && local.localName === name,
        );
        if (def) {
          const fromId = ensureNode(context, def);
          let prev = node.previousSibling;
          while (prev) {
            if (prev.type === "decorated_definition") {
              for (const decoratorChild of prev.namedChildren) {
                if (decoratorChild.type === "decorator") {
                  const expr =
                    decoratorChild.childForFieldName?.("name") ??
                    decoratorChild.namedChildren?.[0] ??
                    decoratorChild.child(1);
                  if (expr) tryResolveNode(context, expr, fromId, "decorates");
                } else if (decoratorChild.type === "attribute") {
                  tryResolveNode(context, decoratorChild, fromId, "decorates");
                }
              }
            } else if (prev.type === "decorator") {
              const expr = prev.childForFieldName?.("name") ?? prev.namedChildren?.[0] ?? prev.child(1);
              if (expr) tryResolveNode(context, expr, fromId, "decorates");
            }
            prev = prev.previousSibling;
          }
        }
      }
    }
    for (const child of node.namedChildren) addDecoratorUses(child);
  };

  addDecoratorUses(rootNode);
}

/** Whether a function declaration can participate in class member lookup and ownership. */
function isClassMemberFunction(fn: DetailedFunctionNode): boolean {
  return fn.node.type !== "local_function_statement";
}

export async function emitMemberOwnershipEdges(
  context: EdgePassContext,
  functionNodes: DetailedFunctionNode[],
  classNodes: DetailedClassNode[],
  parsed: ParsedFileContext,
): Promise<void> {
  const owners = context.policy?.ownerResolution;
  const propertyOwner = owners?.structuralPropertyOwner;
  if (propertyOwner) {
    let ownerByStart: Map<number, SymbolDef> | undefined;
    for (const property of context.moduleEntry.locals) {
      const start = property.range.start.index;
      if (!property.isMember || property.kind !== SymbolKind.Variable || start === undefined) continue;
      const name = context.tree.rootNode.descendantForIndex(start, property.range.end.index ?? start);
      const owner = propertyOwner(name);
      if (!owner) continue;
      ownerByStart ??= new Map(classNodes.map(({ node, def }) => [node.startIndex, def]));
      const definition = ownerByStart.get(owner.startIndex);
      if (!definition) continue;
      const id = ensureNode(context, property);
      recordDefEdge(context, id, definition, "member_of");
      // An unproven callable property still declares the name. Let member selection stop here;
      // the existing invocation check decides whether the selected member can get a call edge.
      context.unit.setReceiverProperty(id, { ownerId: defNodeId(definition), invocationArity: undefined });
      context.unit.setReceiverMemberScope(id, "instance");
      if (!owners.otherParts) continue;
      const sameName = moduleLocalDefinitionsNamed(context.index, definition.file, definition.localName);
      for (const part of owners.otherParts(sameName, owner, parsed)) {
        const peer = ownerByStart.get(part.startIndex);
        if (peer) context.unit.addSharedOwnerAccessibleMembers(defNodeId(peer), [id]);
      }
    }
  }
  const abstractMemberOwnerType = context.abstractMemberOwnerType;
  const memberVisibility = context.memberVisibility;
  const mergeCallableDeclarations = context.callableBindingGroups === "equivalent-signature";
  for (const fn of functionNodes) {
    const owner = await memberOwner(context, fn, classNodes);
    if (!owner) continue;
    const outOfLineDeclaration = owner.cppOutOfLine
      ? await cppOutOfLineMemberDeclaration(context, fn, owner.def)
      : null;
    const definitionId = ensureNode(context, fn.def);
    let memberDef = fn.def;
    if (outOfLineDeclaration) {
      const declarationModule = context.index.byFile.get(fileIdentityKey(owner.def.file));
      const declarationDef = declarationModule?.locals.find(
        (candidate) =>
          candidate.localName === fn.def.localName &&
          candidate.kind === fn.def.kind &&
          candidate.range.start.index === outOfLineDeclaration.nameNode.startIndex &&
          candidate.range.end.index === outOfLineDeclaration.nameNode.endIndex,
      );
      if (declarationDef) memberDef = declarationDef;
    }
    const memberId = ensureNode(context, memberDef);
    if (
      abstractMemberOwnerType &&
      owner.container?.type === abstractMemberOwnerType &&
      phpTraitMethodIsAbstract(fn.node)
    ) {
      context.unit.addPhpAbstractTraitMember(memberId);
    }
    if (definitionId !== memberId) context.unit.setNodeAlias(definitionId, memberId);
    if (memberVisibility) {
      const declarationNode = outOfLineDeclaration?.node ?? fn.node;
      const hidden =
        memberVisibility === "file-hidden"
          ? isSwiftFileHiddenSharedOwnerMember(context.sup.id, declarationNode)
          : !isExportedDeclaration(context.sup.id, declarationNode);
      if (hidden) {
        context.unit.addFileHiddenMember(memberId);
        if (definitionId !== memberId) context.unit.addFileHiddenMember(definitionId);
      }
    }
    markImplementationTarget(
      context,
      memberId,
      outOfLineDeclaration?.node ?? fn.modifierNode ?? fn.node,
      outOfLineDeclaration?.source ?? context.source,
      fn.def,
    );
    const arityNode = outOfLineDeclaration?.node ?? fn.node;
    // Keep call arity below, but do not give a Go interface requirement an implementation identity based on arity.
    if (arityNode.type !== "method_elem") {
      markMemberArity(context, definitionId, arityNode);
      if (memberId !== definitionId) markMemberArity(context, memberId, arityNode);
    }
    const memberScope = memberScopeForDefinition(context, fn, owner.cppOutOfLine, outOfLineDeclaration);
    const outOfLineMember = outOfLineDeclaration ? memberDef : undefined;
    const arityRange = mergeCallableDeclarations
      ? mergeCppCallableShapes(fn.def, outOfLineMember)
      : acceptedMemberArityRange(context, memberDef);
    recordMemberLookupIdentity(context, definitionId, memberId, memberScope, arityRange);
    recordDefEdge(context, definitionId, owner.def, "member_of");
    await emitSharedOwnerMembershipEdges(context, owner, definitionId, fn.node);
  }
}

/** Owner def of a shared-owner container, matched by its declaration name range. */
function sharedOwnerPeerDef(peer: SharedOwnerContainer, callerFile?: string): SharedOwnerPeer | null {
  const nameNode = peer.container.childForFieldName("name");
  if (!nameNode) return null;
  const def = peer.module.locals.find(
    (local) => declaresMembers(local) && local.range.start.index === nameNode.startIndex,
  );
  if (!def) return null;
  if (!callerFile) return { def, isExtension: isSwiftExtensionContainer(peer.container, peer.context.source) };
  const visibleMemberIds: string[] = [];
  for (const local of peer.module.locals) {
    const start = local.range.start.index;
    if (start === undefined || start < peer.container.startIndex || start >= peer.container.endIndex) continue;
    const name = peer.context.tree.rootNode.descendantForIndex(start, start);
    if (!isDirectKeywordMemberDeclaration(name, peer.container, peer.context.sup.id)) continue;
    if (isSwiftCrossFileHiddenSharedOwnerMember("swift", callerFile, peer.file, name)) continue;
    visibleMemberIds.push(defNodeId(local));
  }
  return { def, isExtension: isSwiftExtensionContainer(peer.container, peer.context.source), visibleMemberIds };
}

/**
 * C# partial declarations and unconstrained Swift extensions share type membership
 * across proven peers. Constrained Swift extensions instead retain their own members
 * and record only the peer members their lexical owner can use. This keeps unproven
 * receivers from inheriting constrained members while preserving calls inside the
 * extension. Same-named types in other namespaces or paths remain separate.
 */
async function emitSharedOwnerMembershipEdges(
  context: EdgePassContext,
  owner: MemberOwner,
  definitionId: string,
  memberNode: SyntaxNodeLike,
): Promise<void> {
  const container = owner.container;
  if (!container) return;
  const shared = context.policy?.ownerResolution?.shared;
  if (!shared) return;
  const isExtension = !!shared.isExtension?.(container, context.source);
  // Swift base types already own their full member set; only extensions and C#
  // partials reach across owner declarations. Non-partial C# containers resolve
  // to no peers inside the shared-owner relation.
  // Constrained extensions can use nominal members but cannot donate their own
  // members to every instance of the nominal type without proving the where clause.
  const constrained = !!shared.isConstrainedExtension?.(container, context.source);
  if (constrained && context.unit.hasSharedOwnerAccessibleMembers(defNodeId(owner.def))) return;
  const cacheKey = `${fileIdentityKey(context.moduleEntry.file)}\u0000${container.startIndex}\u0000${container.endIndex}`;
  let peers = context.sharedOwnerPeers.get(cacheKey);
  if (!peers) {
    peers = resolveSharedOwnerContainers({
      index: context.index,
      ownerFile: context.moduleEntry.file,
      ownerContainer: container,
      ownerSource: context.source,
      languageId: context.sup.id,
    }).then((resolved) =>
      resolved
        .map((peer) => sharedOwnerPeerDef(peer, constrained ? context.moduleEntry.file : undefined))
        .filter((peer): peer is SharedOwnerPeer => !!peer),
    );
    context.sharedOwnerPeers.set(cacheKey, peers);
  }
  const peerDefs = await peers;
  if (constrained) {
    const memberIds = peerDefs.flatMap((peer) => peer.visibleMemberIds ?? []);
    context.unit.addSharedOwnerAccessibleMembers(defNodeId(owner.def), memberIds);
    return;
  }
  for (const peer of peerDefs) {
    if (isSwiftCrossFileHiddenSharedOwnerMember(context.sup.id, peer.def.file, context.moduleEntry.file, memberNode)) {
      continue;
    }
    recordDefEdge(context, definitionId, peer.def, "member_of");
  }
  if (isExtension) {
    const anchor = peerDefs.find((peer) => !peer.isExtension);
    context.unit.setSharedOwnerAnchor(defNodeId(owner.def), defNodeId(anchor ? anchor.def : owner.def));
    return;
  }
  if (shared.declarationsAreEquivalent && peerDefs.length) {
    const representative = selectCsharpPartialRepresentative([owner.def, ...peerDefs.map((peer) => peer.def)]);
    context.unit.setSharedOwnerAnchor(defNodeId(owner.def), defNodeId(representative));
  }
}

function memberScopeForDefinition(
  context: EdgePassContext,
  fn: DetailedFunctionNode,
  cppOutOfLine: boolean,
  outOfLineDeclaration: MemberDeclarationSource | null,
): ReceiverMemberScope {
  if (outOfLineDeclaration) {
    return declarationNodeIsStatic(outOfLineDeclaration.node, outOfLineDeclaration.source) ? "static" : "instance";
  }
  if (cppOutOfLine) return "any";
  // Kotlin has no `static` keyword; a member of a `companion object` or a named `object`
  // declaration is the language's static-equivalent mechanism (reachable as `Outer.member()`).
  if (declarationIsStaticEquivalent(context.sup.id, fn.node)) return "static";
  let declarationNode = fn.node;
  if (fn.modifierNode?.type === "public_field_definition") {
    declarationNode = fn.modifierNode;
  } else if (fn.node.parent?.type === "public_field_definition" || fn.node.parent?.type === "field_definition") {
    declarationNode = fn.node.parent;
  }
  return declarationNodeIsStatic(declarationNode, context.source) ? "static" : "instance";
}

type MemberOwner = { def: SymbolDef; container: SyntaxNodeLike | null; cppOutOfLine: boolean };

/** Peer owner defs sharing one type identity, with the container's Swift extension kind. */
export type SharedOwnerPeer = { def: SymbolDef; isExtension: boolean; visibleMemberIds?: string[] };

/** Lexical type body, named Go receiver type, or named C++ out-of-line owner. */
async function memberOwner(
  context: EdgePassContext,
  fn: DetailedFunctionNode,
  classNodes: DetailedClassNode[],
): Promise<MemberOwner | null> {
  if (!isClassMemberFunction(fn)) return null;
  const ownerSyntax = context.memberOwnerSyntax;
  if (ownerSyntax === "receiver-parameter") {
    if (fn.node.type === "method_declaration") {
      const def = goMethodReceiverTypeDef(context, fn.node);
      return def ? { def, container: null, cppOutOfLine: false } : null;
    }
    if (fn.node.type === "method_elem") {
      const body = fn.node.parent;
      const container = body?.parent;
      // An interface nested in a signature or struct field does not belong to the enclosing named type.
      if (body?.type !== "interface_type" || container?.type !== "type_spec") return null;
      const def = memberContainerDef(context.moduleEntry, container);
      return def ? { def, container, cppOutOfLine: false } : null;
    }
  }
  const owners = classNodes
    .filter(
      (candidate) => candidate.node.startIndex <= fn.node.startIndex && candidate.node.endIndex >= fn.node.endIndex,
    )
    .sort((left, right) => left.node.endIndex - left.node.startIndex - (right.node.endIndex - right.node.startIndex));
  if (owners[0]?.def) {
    if (!isDirectKeywordMemberDeclaration(fn.node, owners[0].node, context.sup.id)) return null;
    return { def: owners[0].def, container: owners[0].node, cppOutOfLine: false };
  }
  if (ownerSyntax === "qualified-declarator") {
    const ownerPath = cppOutOfLineOwnerPath(fn.node, context.source, context.sup, receiverSyntaxDeps);
    const def = ownerPath
      ? await resolveCppQualifiedMemberContainer(context.index, context.moduleEntry, ownerPath, context.loadParsedFile)
      : null;
    return def ? { def, container: null, cppOutOfLine: true } : null;
  }
  if (ownerSyntax === "extension-receiver") {
    // `fun Widget.describe()` is a top-level declaration outside Widget's own body, so it is
    // never one of `owners` above; its receiver-type prefix is the only proof of ownership.
    const receiverTypeNode = kotlinExtensionReceiverTypeNode(fn.node, context.sup);
    if (!receiverTypeNode) return null;
    const def = resolveNamedType(context, sliceText(receiverTypeNode, context.source), receiverTypeNode);
    return def ? { def, container: null, cppOutOfLine: false } : null;
  }
  if (ownerSyntax === "impl-self-type") {
    // A Rust impl method sits beside its self type, not inside it (like Go's receiver type);
    // the `impl` block's self type is the owner, and only direct impl members count.
    const container = nearestMemberContainer(fn.node);
    if (
      !container ||
      container.type !== "impl_item" ||
      !isDirectKeywordMemberDeclaration(fn.node, container, context.sup.id)
    ) {
      return null;
    }
    const def = (await rustImplTarget(context.index, context.moduleEntry, context, container))?.def;
    return def ? { def, container, cppOutOfLine: false } : null;
  }
  if (ownerSyntax !== "assigned-struct") return null;
  const container = nearestMemberContainer(fn.node);
  if (container?.type !== "struct_declaration") return null;
  const name = container.parent?.namedChildren.find((child) => child.type === "identifier");
  const def = name ? resolveNamedType(context, sliceText(name, context.source), name) : null;
  return def ? { def, container, cppOutOfLine: false } : null;
}

type MemberDeclarationSource = { node: SyntaxNodeLike; nameNode: SyntaxNodeLike; source: string };

async function cppOutOfLineMemberDeclaration(
  context: EdgePassContext,
  fn: DetailedFunctionNode,
  ownerDef: SymbolDef,
): Promise<MemberDeclarationSource | null> {
  const parsed = await context.loadParsedFile(ownerDef.file);
  const startIndex = ownerDef.range.start.index;
  const endIndex = ownerDef.range.end.index;
  if (!parsed || startIndex === undefined || endIndex === undefined) return null;
  const ownerNameNode = parsed.tree.rootNode.descendantForIndex(startIndex, endIndex);
  const declaration = cppOutOfLineMemberDeclarationNode(
    fn.node,
    fn.def.localName,
    ownerNameNode,
    parsed.source,
    context.sup,
    receiverSyntaxDeps,
  );
  return declaration ? { node: declaration.node, nameNode: declaration.nameNode, source: parsed.source } : null;
}

/** Receiver type of `func (b *T) M()` / `func (b T) M()`, unwrapped through pointers. */
function goMethodReceiverTypeDef(context: EdgePassContext, methodNode: SyntaxNodeLike): SymbolDef | null {
  const namedType = goMethodReceiverName(methodNode);
  if (!namedType) return null;
  const target = context.resolveIdentifier(sliceText(namedType, context.source), namedType);
  return target && declaresMembers(target) ? target : null;
}

/** Type-like defs only, so a PHP `use function` alias cannot steal `Example::m()`. */
function resolveNamedType(context: EdgePassContext, name: string, node: SyntaxNodeLike): SymbolDef | null {
  const construction = context.policy?.receiverResolution?.construction;
  const namespaceQualifiedTypes = !!construction?.namespaceQualifiedTypes;
  if (namespaceQualifiedTypes && csharpQualifiedNameNode(node)) {
    return resolveCsharpQualifiedReceiverType(
      context.index,
      context.moduleEntry,
      node,
      context.source,
      context.scopeIndex,
      context.parsedFiles,
    );
  }
  // A Go composite literal or Zig struct initializer can name a qualified cross-file type
  // (`pkg.Type{}` / `ns.Type{}`); the receiver's typeName is then dotted text, not one
  // identifier, so resolve the chain directly instead of treating it as a plain name.
  if (context.qualifiedTypeChains && context.optionalMemberTypes.has(node.type)) {
    const qualified = context.resolveMemberChainTarget(node);
    return qualified && declaresMembers(qualified) ? qualified : null;
  }
  // A type parameter shadows a same-named class, and it declares no members.
  if (bindsTypeParameter(name, node, context.source, context.sup)) return null;
  if (context.policy?.receiverResolution?.access?.positionedImports) {
    const signature = pythonSignatureReceiverTypeAtUse(
      context.index,
      context.moduleEntry,
      node,
      context.source,
      context.tree,
      context.sup,
      context.scopeIndex,
      name,
    );
    if (signature) {
      if (signature.status !== "ok") return null;
      return declaresMembers(signature.definition) ? signature.definition : null;
    }
  }
  const target = context.resolveIdentifier(name, node);
  if (target && declaresMembers(target)) return target;
  // Namespace-aware type roots, including C# generic arity, are settled by the shared positioned lookup.
  if (namespaceQualifiedTypes || context.policy?.receiverResolution?.access?.constantPaths) return null;
  // Some grammars do not yield a lexical binding at a written type; try a unique nominal declaration.
  const normalized = context.sup.normalizeIdentifier(name);
  const typed = context.moduleEntry.locals.filter(
    (local) => context.sup.normalizeIdentifier(local.localName) === normalized && declaresMembers(local),
  );
  if (typed.length === 1) return typed[0]!;
  const imported = context.aliasToTargetDef.get(context.aliasKey(name));
  if (imported && context.aliasTableAnswers(name, node) && declaresMembers(imported)) return imported;
  return null;
}

/**
 * Zig's static-receiver call form (`module.Type.member()`): the receiver is itself a qualified
 * member-access node naming a type through another file's export (`counter.Counter` in
 * `counter.Counter.zero()`). `classifyReceiver` only proves an identifier or keyword receiver,
 * so this resolves the receiver's own chain directly and defers the member lookup through the
 * same cross-file receiver-call pipeline every other member call uses.
 */
function recordZigQualifiedTypeReceiverCall(
  context: EdgePassContext,
  node: SyntaxNodeLike,
  access: ReceiverCallAccess,
  fromId: string,
): boolean {
  const typeDef = context.resolveMemberChainTarget(access.receiver);
  if (!typeDef || !declaresMembers(typeDef)) return false;
  const memberName = sliceText(access.property, context.source);
  if (!memberName) return false;
  const argumentCount = supportsReceiverMemberOverloads(context.sup.id)
    ? getCallArgumentCount({ languageId: context.sup.id, source: context.source, call: node })
    : null;
  context.unit.addReceiverCall({
    callerId: fromId,
    ownerId: ensureNode(context, typeDef),
    viaSupertypes: false,
    memberName,
    argumentCount,
    site: { file: context.moduleEntry.file, range: toRange(access.property) },
    memberScope: "any",
  });
  return true;
}

/**
 * Collection can attach an arrow to any same-name local when the binding site is
 * not that local (`obj.helper = () => 1` beside `const helper = 1`). Prove that
 * this function is the value of `fn.def` itself: the declarator name is that
 * definition, or an identifier assignment resolves to it. Member and pattern
 * left-hand sides do not prove a local binding.
 */
function provesCallableBinding(context: EdgePassContext, fn: DetailedFunctionNode): boolean {
  const parent = fn.node.parent;
  if (!parent) return false;
  const start = fn.def.range.start.index;
  const end = fn.def.range.end.index;
  if (start === undefined || end === undefined) return false;

  const sameNodeRange = (candidate: SyntaxNodeLike | null): boolean =>
    !!candidate && candidate.startIndex === fn.node.startIndex && candidate.endIndex === fn.node.endIndex;
  if (
    (parent.type === "variable_declarator" ||
      parent.type === "public_field_definition" ||
      parent.type === "field_definition") &&
    sameNodeRange(parent.childForFieldName("value"))
  ) {
    const bindingName = parent.childForFieldName("name") ?? parent.childForFieldName("property");
    return (
      !!bindingName &&
      (isIdentifierType(context.sup, bindingName.type) || context.propertyIdentifierTypes.includes(bindingName.type)) &&
      bindingName.startIndex === start &&
      bindingName.endIndex === end
    );
  }

  if (parent.type === "assignment_expression" && sameNodeRange(parent.childForFieldName("right"))) {
    const left = parent.childForFieldName("left");
    if (!left || !isIdentifierType(context.sup, left.type)) return false;
    const resolved = context.resolveIdentifier(sliceText(left, context.source), left);
    return !!resolved && defNodeId(resolved) === defNodeId(fn.def);
  }

  return false;
}

/**
 * Whether a resolved member can be a `calls` target: a function, or a binding of this file that the declaration pass
 * proved holds a function. A plain value (`export const value = 1`) is not, and neither is a function-valued binding of
 * another file, which only that file's own unit proves. A JS/TS class is not callable without `new`; construction is an
 * `instantiates` edge instead.
 */
function isCallTarget(context: EdgePassContext, def: SymbolDef): boolean {
  return def.kind === SymbolKind.Function || context.unit.definitionIsProvenCallable(def);
}

/** The edge a resolved dotted member call records, or null when its target cannot be the callee. */
async function dottedCallEdge(
  context: EdgePassContext,
  member: SymbolDef,
  callee: SyntaxNodeLike,
): Promise<MemberCallEdge | null> {
  const callEdge = context.memberCallEdge;
  if (callEdge) return await callEdge(context.index, member, callee, context.source, memberLookupDeps);
  // The graph records no edge for a call its target cannot accept, as for other member calls.
  return memberAcceptsCallAt(context.index, member, callee, context.source, context.sup.id) ? "calls" : null;
}

/**
 * A member of a proven same-file TS namespace receiver, selected with navigation's container and
 * overload rules. `undefined` means the receiver is not such a namespace.
 */
function resolveTypeScriptNamespaceMember(
  context: EdgePassContext,
  call: SyntaxNodeLike,
  receiverNode: SyntaxNodeLike,
  property: SyntaxNodeLike,
): SymbolDef | null | undefined {
  if (!context.namespaceDeclarationMembers || !isIdentifierType(context.sup, receiverNode.type)) return undefined;
  const receiver = context.resolveIdentifier(sliceText(receiverNode, context.source), receiverNode);
  if (!receiver || fileIdentityKey(receiver.file) !== fileIdentityKey(context.moduleEntry.file)) return undefined;
  const member = sliceText(property, context.source);
  const candidates = findTypeScriptNamespaceMemberCandidates(context.moduleEntry.locals, member, receiver, context);
  if (!candidates.length) return undefined;
  const selected = selectMember(
    [receiver],
    {
      ownerKey: (def) => def.callable?.owner ?? fileIdentityKey(def.file),
      members: () => candidates,
      supertypes: () => [],
      name: (def) => def.localName,
      key: (def) => def.callable?.key ?? `${fileIdentityKey(def.file)}:${def.range.start.index}`,
      callable: (def) => def.callable,
      scope: () => "any",
      visible: () => true,
    },
    {
      name: member,
      argumentCount: getCallArgumentCount({ languageId: context.sup.id, source: context.source, call }),
      scope: "any",
      useFile: context.moduleEntry.file,
    },
  );
  return selected.status === "unique" ? selected.member : null;
}

function recordTypeScriptNamespaceCall(
  context: EdgePassContext,
  call: SyntaxNodeLike,
  access: ReceiverCallAccess,
  fromId: string,
): boolean {
  const selected = resolveTypeScriptNamespaceMember(context, call, access.receiver, access.property);
  if (selected === undefined) return false;
  if (selected && isCallTarget(context, selected)) recordDefEdge(context, fromId, selected, "calls", access.property);
  return true;
}

/** `new N.C()` on a same-file TS namespace constructs the namespace's class. */
function recordTypeScriptNamespaceConstruction(
  context: EdgePassContext,
  node: SyntaxNodeLike,
  target: SyntaxNodeLike,
  fromId: string,
): boolean {
  if (!isMemberAccessNode(context.sup, target)) return false;
  const { object, property } = getMemberAccessParts(context.sup, target);
  if (!object || !property) return false;
  const selected = resolveTypeScriptNamespaceMember(context, node, object, property);
  if (selected === undefined) return false;
  if (selected?.kind === SymbolKind.Class) recordDefEdge(context, fromId, selected, "instantiates", property);
  return true;
}

/** A member call on a `typeof import("spec")` binding names that module's export. */
function recordImportTypeCall(
  context: EdgePassContext,
  access: ReceiverCallAccess,
  fromId: string,
  proof: ReceiverBinding,
): boolean {
  if (!isJsTsLanguage(context.sup.id)) return false;
  const importType = proof.kind === "named-type" ? proof.typeNode : null;
  const specifier = importType?.type === "type_query" ? importTypeQuerySpecifier(importType) : null;
  if (!specifier) return false;
  const member = sliceText(access.property, context.source);
  const target = resolveImportTypeMember(context.index, context.moduleEntry.file, specifier, member);
  if (target && isCallTarget(context, target)) recordDefEdge(context, fromId, target, "calls", access.property);
  return true;
}

/** Swift `Foo()` / `Worker(name:)` is construction. Record `instantiates` and skip the call path. */
function recordSwiftCapitalizedConstruction(context: EdgePassContext, node: SyntaxNodeLike, fromId: string): boolean {
  const constructed = constructionTypeName(node, context.source, context.sup, context);
  if (!constructed) return false;
  if (isMemberAccessNode(context.sup, constructed)) return false;
  const name = sliceText(constructed, context.source);
  // An inherited method can share a type's name; a deferred member lookup decides after the walk.
  if (context.resolveName(name, constructed)?.status === "deferred") return false;
  const target = context.resolveIdentifier(name, constructed);
  if (!target || !declaresMembers(target)) return false;
  recordDefEdge(context, fromId, target, "instantiates", constructed);
  return true;
}

function recordGoBuiltinConstruction(
  context: EdgePassContext,
  node: SyntaxNodeLike,
  fromId: string,
): boolean | undefined {
  const callTarget = getCallTarget(node);
  const calleeName =
    callTarget && isIdentifierType(context.sup, callTarget.type) ? sliceText(callTarget, context.source) : null;
  if (calleeName !== "new" && calleeName !== "make") return undefined;
  const argList = node.childForFieldName("arguments") ?? node.childForFieldName("argument_list");
  const typeNode = argList?.namedChildren?.find((child) => child.type === "type_identifier") ?? null;
  if (typeNode) tryResolveNode(context, typeNode, fromId, "instantiates");
  return false;
}

function recordRubySuper(
  context: EdgePassContext,
  fn: DetailedFunctionNode,
  superNode: SyntaxNodeLike,
  fromId: string,
): void {
  const container = nearestMemberContainer(fn.node);
  if (!container || container.type !== "class") return;
  const owner = memberContainerDef(context.moduleEntry, container);
  if (!owner) return;
  context.unit.addReceiverCall({
    callerId: fromId,
    ownerId: ensureNode(context, owner),
    viaSupertypes: true,
    memberName: fn.def.localName,
    argumentCount: null,
    site: { file: context.moduleEntry.file, range: toRange(superNode) },
    memberScope: "any",
  });
}

/**
 * A Ruby call records its own edge, and the walk goes on into its receiver, arguments, and block: the calls nested in
 * them (`sink(tick())`, `[1].each { tick }`) are calls of the same method.
 */
function recordRubyCall(
  context: EdgePassContext,
  node: SyntaxNodeLike,
  fromId: string,
  resolveCallTarget: (node: SyntaxNodeLike, callee: SyntaxNodeLike | null, fromId: string) => void,
): boolean | undefined {
  if (node.type !== "call") return undefined;
  const methodNode = node.childForFieldName("method");
  const receiverNode = node.childForFieldName("receiver");
  if (receiverNode && methodNode && sliceText(methodNode, context.source) === "new") {
    tryResolveNode(context, receiverNode, fromId, "instantiates");
    return true;
  }
  if (methodNode?.type === "super") return true;
  if (methodNode) {
    // `c0&mask` is an operator on the local `c0` that the parser took for a call.
    if (!receiverNode && rubyIsOperatorOnLocal(methodNode, context.source)) return true;
    resolveCallTarget(node, methodNode, fromId);
    return true;
  }
  const callee = getCallTarget(node);
  if (callee?.type === "super") return true;
  resolveCallTarget(node, callee, fromId);
  return true;
}

/** The declaration a definition of the walked file names, read from that file's tree. */
function sameFileDeclaration(context: EdgePassContext, def: SymbolDef): SyntaxNodeLike | null {
  const start = def.range.start.index;
  const end = def.range.end.index;
  if (start === undefined || end === undefined) return null;
  if (fileIdentityKey(def.file) !== fileIdentityKey(context.moduleEntry.file)) return null;
  return context.tree.rootNode.descendantForIndex(start, end);
}

/** Whether another indexed file opens the constant path of the class or module declared at `typeName`. */
function rubyTypeOpenedElsewhere(context: EdgePassContext, typeName: SyntaxNodeLike): boolean {
  const path = rubyDeclaredTypePath(typeName);
  if (path === null) return true;
  const fileKey = fileIdentityKey(context.moduleEntry.file);
  return localExportsNamed(context.index, path).some(({ module }) => fileIdentityKey(module.file) !== fileKey);
}

/**
 * A call on a constant naming a module of this file whose body hands the module its own instance methods
 * (`module_function`, `extend self`), and that declares no method of the module itself of that name (`Tools.calculate`),
 * can only run an instance method, which the receiver lookup of the module's own methods misses. Navigation resolves the
 * call after the walk, and it is recorded when the method found is one that module declares and hands to itself. A
 * module that another file opens may get a method of its own of that name there, so its calls record none.
 */
function recordRubyModuleFunctionCall(
  context: EdgePassContext,
  access: ReceiverCallAccess,
  fromId: string,
): false | (() => Promise<void>) {
  const receiver = access.receiver;
  if (receiver.type !== "constant" || !rubyFileMayHandModuleMethods(context.tree.rootNode)) return false;
  const owner = context.resolveIdentifier(sliceText(receiver, context.source), receiver);
  const typeName = owner ? sameFileDeclaration(context, owner) : null;
  const member = invokedMemberName(context.sup, access.property, context.source);
  if (!typeName || !member || !rubyModuleCallReachesInstanceMethod(typeName, member)) return false;
  if (rubyTypeOpenedElsewhere(context, typeName)) return false;
  return async () => {
    const target = await context.resolveMemberAccessTarget(access.property);
    const declaration = target?.kind === SymbolKind.Function ? sameFileDeclaration(context, target) : null;
    if (!target || !declaration || !rubyModuleFunctionDeclaredAt(typeName, declaration)) return;
    const edge = await dottedCallEdge(context, target, access.accessNode);
    if (edge) recordDefEdge(context, fromId, target, edge, access.property);
  };
}

const fileFunctionNamesByContext = new WeakMap<EdgePassContext, ReadonlySet<string>>();

/**
 * Whether a bare name can reach a function this pass records a call to: one this file declares, or a top-level function
 * of another file. A method of another file's type is no target of a bare name, so a name only such methods carry costs
 * no lookup.
 */
function bareNameMayCall(context: EdgePassContext, name: string): boolean {
  let fileNames = fileFunctionNamesByContext.get(context);
  if (!fileNames) {
    fileNames = new Set(
      context.moduleEntry.locals.filter((local) => local.kind === SymbolKind.Function).map((local) => local.localName),
    );
    fileFunctionNamesByContext.set(context, fileNames);
  }
  return fileNames.has(name) || context.mayNameFreeFunction(name);
}

type CrossFileBareCall = { fromId: string; node: SyntaxNodeLike; target: SymbolDef };
const crossFileBareCallsByContext = new WeakMap<EdgePassContext, CrossFileBareCall[]>();

/**
 * Records the bare calls to a method of another file once its declaration shows the call reaches it: a top-level
 * method, or a method of a module or class the type around the call names as a superclass or mixin. A module that no
 * type around the call includes is no target of a bare name, though it is a function of the project.
 */
async function recordCrossFileBareCalls(context: EdgePassContext): Promise<void> {
  for (const { fromId, node, target } of crossFileBareCallsByContext.get(context) ?? []) {
    const start = target.range.start.index;
    const end = target.range.end.index;
    if (start === undefined || end === undefined) continue;
    const parsed = await context.loadParsedFile(target.file);
    const declaration = parsed?.tree.rootNode.descendantForIndex(start, end);
    if (!declaration) continue;
    if (!rubyOtherFileMethodReaches(declaration, node) || !rubyBareCallReaches(declaration, node)) continue;
    recordDefEdge(context, fromId, target, "calls", node);
  }
}

/**
 * A bare name that is no local is a call of a method of `self`, with no receiver, arguments, or parentheses
 * (`sink(num)`, `puts num`, `[1].each { tick }`). The shared lookup decides whether the name is a local or a method, as
 * navigation does; the call is recorded only where `self` has the method it finds (an instance method from an instance
 * method, a singleton method from a singleton method), and for a method of another file only a top-level one.
 */
function recordRubyBareCall(context: EdgePassContext, node: SyntaxNodeLike, fromId: string): void {
  const name = sliceText(node, context.source);
  if (!bareNameMayCall(context, name) || !rubyIsBareRead(node)) return;
  // A name the syntax binds as a local never names a method, so the lookup below would reject it.
  if (rubyNamesLocalVariable(node)) return;
  const target = context.resolveIdentifier(name, node);
  if (target?.kind !== SymbolKind.Function) return;
  const start = target.range.start.index;
  const end = target.range.end.index;
  if (fileIdentityKey(target.file) === fileIdentityKey(context.moduleEntry.file)) {
    if (start === undefined || end === undefined) return;
    if (!rubyBareCallReaches(context.tree.rootNode.descendantForIndex(start, end), node)) return;
  } else if (target.isMember) {
    return;
  } else {
    const pending = crossFileBareCallsByContext.get(context) ?? [];
    pending.push({ fromId, node, target });
    crossFileBareCallsByContext.set(context, pending);
    return;
  }
  recordDefEdge(context, fromId, target, "calls", node);
}

/**
 * Records what a Ruby function body names by position: a bare read of a method, and `super`. Inside a block that may run
 * with another `self` (`mock_app do ... end`) a call that depends on `self` names nothing this file shows, so only the
 * calls on a constant, a local, or another call are walked on and recorded.
 */
function rubyNodeVisitor(context: EdgePassContext, fn?: DetailedFunctionNode): NodeVisitor {
  // Where the outermost block that may rebind `self` ends, while the walk, which goes in source order, is inside it.
  let reboundEnd = -1;
  return (node, fromId) => {
    const type = node.type;
    if (reboundEnd >= 0 && node.startIndex >= reboundEnd) reboundEnd = -1;
    const rebound = reboundEnd >= 0;
    if (type === "identifier") {
      if (!rebound) recordRubyBareCall(context, node, fromId);
      return undefined;
    }
    if (type === "block" || type === "do_block") {
      if (!rebound && rubyBlockMayRebindSelf(node, context.tree.rootNode)) reboundEnd = node.endIndex;
      return undefined;
    }
    if (type === "super") {
      if (!rebound && fn) recordRubySuper(context, fn, node, fromId);
      return true;
    }
    return rebound && type === "call" && rubyCallDependsOnSelf(node) ? true : undefined;
  };
}

type NodeVisitor = (node: SyntaxNodeLike, fromId: string) => boolean | undefined;

type SpecializedEdgePassRow = CallerContextSyntaxRules & {
  /**
   * Whether a call through a receiver can reach no target, so the receiver is not proven: Ruby has no method of that
   * name in the project, and a deferred candidate for a name no function carries is dropped after the walk anyway.
   */
  skipsReceiverCall?: (context: EdgePassContext, access: ReceiverCallAccess) => boolean;
  beforeModule?: (context: EdgePassContext, rootNode: SyntaxNodeLike) => void;
  afterModule?: (context: EdgePassContext, rootNode: SyntaxNodeLike) => void | Promise<void>;
  /**
   * Called per named body or per file's unowned sites, so a language can keep state in source order.
   * The visitor sees the current origin; a boolean result decides whether children record their own calls.
   * An undefined result leaves that decision to the common walker.
   */
  nodeVisitor?: (context: EdgePassContext, fn?: DetailedFunctionNode) => NodeVisitor;
  onReceiverCall?: (
    context: EdgePassContext,
    access: ReceiverCallAccess,
    fromId: string,
    hasLexicalBinding: (callee: SyntaxNodeLike) => boolean,
    call: SyntaxNodeLike,
  ) => boolean | (() => Promise<void>);
  onCall?: (
    context: EdgePassContext,
    node: SyntaxNodeLike,
    fromId: string,
    resolveCallTarget: (node: SyntaxNodeLike, callee: SyntaxNodeLike | null, fromId: string) => void,
  ) => boolean | undefined;
};

/** Specialized syntax stays with its language; the common walker only dispatches these hooks. */
export const SPECIALIZED_EDGE_PASSES: Readonly<Record<string, SpecializedEdgePassRow>> = {
  python: { beforeModule: emitPythonDecoratorEdges },
  rust: {
    unownedCallVisitorTypes: new Set(["token_tree"]),
    afterModule: emitRustImplEdges,
    onReceiverCall: rustCrateRootCall,
    skipsReceiverCall(context, access) {
      return !context.unit.mayNameCallable(invokedMemberName(context.sup, access.property, context.source));
    },
    nodeVisitor(context) {
      return (node, fromId) => {
        if (node.type === "token_tree") recordRustMacroArgumentCalls(context, node, fromId);
        return undefined;
      };
    },
  },
  go: {
    onCall: recordGoBuiltinConstruction,
    skipsReceiverCall(context, access) {
      return !context.unit.mayNameCallable(invokedMemberName(context.sup, access.property, context.source));
    },
  },
  ruby: {
    additionalCallerScope(node) {
      if (node.type !== "block" && node.type !== "do_block") return undefined;
      // A lambda's block belongs to the lambda scope, which includes the parameters.
      return node.parent?.type === "lambda" ? undefined : "block";
    },
    unownedCallVisitorTypes: new Set(["identifier", "block", "do_block"]),
    afterModule: recordCrossFileBareCalls,
    ownCallSkippedChild(parent) {
      return parent.type === "call" ? parent.childForFieldName("receiver") : null;
    },
    skipsReceiverCall(context, access) {
      return !context.unit.mayNameCallable(invokedMemberName(context.sup, access.property, context.source));
    },
    nodeVisitor: rubyNodeVisitor,
    onReceiverCall: recordRubyModuleFunctionCall,
    onCall: recordRubyCall,
  },
  swift: {
    onCall(context, node, fromId) {
      // A subscript read (`items[key]`) is not a call; the nodes inside it are still walked.
      if (isSwiftSubscriptAccess(node)) return true;
      return recordSwiftCapitalizedConstruction(context, node, fromId) ? true : undefined;
    },
  },
  zig: {
    additionalCallerScope: (node) => (node.type === "test_declaration" ? "block" : undefined),
    onReceiverCall(context, access, fromId, _hasLexicalBinding, call) {
      return (
        context.optionalMemberTypes.has(access.receiver.type) &&
        recordZigQualifiedTypeReceiverCall(context, call, access, fromId)
      );
    },
  },
};

export async function emitFunctionBodyEdges(
  context: EdgePassContext,
  { functionNodes, namedBodies, unownedCallSites }: DetailedDeclarationPassResult,
): Promise<void> {
  const scopeRow = scopeNodesFor(context.sup.id);
  const isAliasDeclarationName = context.policy?.graph?.declarationShapes?.isAliasDeclarationName;
  const specialized = SPECIALIZED_EDGE_PASSES[context.sup.id];
  const memberNamePattern = context.memberNamePattern;
  const caseInsensitiveCallableNames = context.callableNameForm === "case-folded";
  const normalizeCallableName = context.callableNameForm === "normalized" ? context.sup.normalizeIdentifier : undefined;
  const dottedCallsUseMemberLookup = context.dottedCallsUseMemberLookup;
  // The rules the walk reads, selected once for the module's language.
  const receiverRules = context.policy?.receiverResolution;
  const accessRules = receiverRules?.access;
  const namespaceScopes = !!accessRules?.namespaceScopes;
  const dottedImports = !!accessRules?.dottedImports;
  const classAttributeMembers = !!accessRules?.classAttributeMembers;
  const trailingLambdaCalls = !!receiverRules?.trailingLambdaCalls;
  const invokableProperties = !!receiverRules?.callablePropertyArity;
  const lambdaReceiverThis = !!receiverRules?.lambdaReceiverThis;
  const roleQualifiedImports = !!context.policy?.roleQualifiedImports;
  const phpAliasNames = roleQualifiedImports ? new Set<string>() : undefined;
  if (phpAliasNames) {
    for (const binding of context.moduleEntry.imports) {
      if (binding.kind === "named" && binding.mechanism === "php") {
        phpAliasNames.add(foldPhpIdentifierCase(binding.local));
      }
    }
  }
  // A qualified type that the JVM type-name lookup decides is a receiver only member access lookup proves, and that
  // lookup or the namespace-aware lookup decides the qualified types a construction names.
  const qualifiedConstructionReceivers = !!accessRules?.qualifiedTypeNames;
  const qualifiedConstructionLookup =
    qualifiedConstructionReceivers || !!receiverRules?.construction?.namespaceQualifiedTypes;
  const qualifiedExpressionType = context.access?.qualifiedAccess?.expressionType;
  const jvmQualifiedTypes = isJvmLanguage(context.sup.id);
  const positionedAliasProof = context.positionedAliasProof;
  const typeScopedCalls = !!context.scopePathType;
  let deferredSpecializedCalls: Array<() => Promise<void>> | undefined;
  const qualifiedConstructionTargets: Array<{
    fromId: string;
    member: SyntaxNodeLike;
    target: SyntaxNodeLike;
  }> = [];
  // Calls whose target navigation's member-access resolution decides after the walk, so both consumers agree:
  // C# calls through a dotted receiver (`P.Mix.M()`, `Imported.Outer.Inner.M()`), and `this`/`super` calls in an
  // unnamed type body (`new Base() { ... }`), which no declaration owns for the deferred hierarchy lookup.
  const dottedReceiverCalls: Array<{ fromId: string; access: ReceiverCallAccess }> = [];
  const { memberReadSelector } = context;
  let memberReads: { fromId: string; node: SyntaxNodeLike }[] | undefined;
  // An arrow field declared later becomes known callable when its own body is visited.
  const pendingPrivateCalls: Array<{ fromId: string; member: SymbolDef; access: ReceiverCallAccess }> = [];
  const newNodeTypes: Record<string, true> = {
    new_expression: true,
    object_creation_expression: true,
    struct_expression: true,
    composite_literal: true,
    // tree-sitter-zig's own struct-literal node, e.g. `Widget{}` or a qualified `ns.Widget{}`.
    struct_initializer: true,
  };
  // Receiver typing and lexical member lookup are initialized only for receiver calls.
  const receiverProofs = new Map<string, ReceiverProof>();
  // Several member calls can read the same local result. All such reads share this unit's recorded dependencies.
  let returnOwners: Map<string, SymbolDef | null> | undefined;
  const hasLexicalBinding = (callee: SyntaxNodeLike): boolean =>
    !!findClosestScopeBinding(context.scopeIndex, sliceText(callee, context.source), callee, context.sup);
  let membersByContainer: Map<number, DetailedFunctionNode[]> | undefined;
  const lexicalMembers = (container: SyntaxNodeLike): DetailedFunctionNode[] => {
    if (!membersByContainer) {
      membersByContainer = new Map();
      for (const candidate of functionNodes) {
        if (!isClassMemberFunction(candidate)) continue;
        const owner = nearestMemberContainer(candidate.node);
        if (!owner || !isDirectKeywordMemberDeclaration(candidate.node, owner, context.sup.id)) continue;
        const members = membersByContainer.get(owner.startIndex);
        if (members) members.push(candidate);
        else membersByContainer.set(owner.startIndex, [candidate]);
      }
    }
    return membersByContainer.get(container.startIndex) ?? [];
  };
  /** Whether the type that `this`/`super` at `site` name is an unnamed body, which has no declaration to read. */
  const receiverOwnerIsUnnamed = (site: SyntaxNodeLike): boolean => {
    const container = nearestMemberContainer(site);
    if (!container || !isAnonymousMemberContainer(context.sup.id, container)) return false;
    return !memberContainerDef(context.moduleEntry, container);
  };

  // Named bodies retain their existing resolution order, then the unowned call syntax is replayed.
  for (let position = 0; position <= functionNodes.length; position += 1) {
    const fn = functionNodes[position];
    if (!fn && !unownedCallSites) break;
    const root = fn?.node ?? context.tree.rootNode;
    const rootId = fn ? ensureNode(context, fn.def) : undefined;
    let receiverScopeStart: number | undefined;
    const seenAliases = new Set<string>();
    // Calls whose target needs an async member lookup (C++ out-of-line owner members, included
    // C/C++ declarations of one callable); settled after the walk.
    const deferredCalls: Array<{ fromId: string; callee: SyntaxNodeLike; name: string; resolution: NameResolution }> =
      [];
    const deferredAliasUses: Array<{
      node: SyntaxNodeLike;
      name: string;
      resolution: NameResolution;
      target: SymbolDef;
    }> = [];
    const qualifiedCppCalls: Array<{
      fromId: string;
      node: SyntaxNodeLike;
      access: ReceiverCallAccess;
      target: SymbolDef | null;
      ownerPath: string[];
      localOwner?: SymbolDef;
      instanceOnly?: true;
    }> = [];

    const recordAliasUse = (node: SyntaxNodeLike, fromId: string): void => {
      if (context.membersOnly || !isIdentifierType(context.sup, node.type)) return;
      if (!isAliasDeclarationName && isDeclaredNameNode(context.sup, scopeRow, node)) return;
      const name = sliceText(node, context.source);
      if (phpAliasNames) {
        const parent = node.parent;
        if (
          isPhpQualifiedReferenceNode(parent) ||
          (parent?.type === "namespace_name" && isPhpQualifiedReferenceNode(parent.parent))
        ) {
          return;
        }
        const qualifiedPath = isPhpQualifiedReferenceNode(node);
        const folded = foldPhpIdentifierCase(name);
        if (!qualifiedPath && !phpAliasNames.has(folded)) return;
        // Resolve the occurrence's namespace; a plain-name map cannot distinguish PHP roles.
        const importType = inferPhpQualifiedReferenceImportType(node) ?? "const";
        const aliasName = importType === "const" ? name : folded;
        const seenKey = `${importType}:${aliasName}`;
        if (seenAliases.has(seenKey) || scopeRow.nonLexicalUse?.(node)) return;
        seenAliases.add(seenKey);
        // Resolve the whole path once, never one of its segments as a stand-alone alias.
        if (qualifiedPath) {
          const qualified = context.resolveIdentifier(name, node);
          if (qualified) recordDefEdge(context, fromId, qualified, "uses");
          return;
        }
        // The import's target is the declaration goto and the other edges bind, a require included.
        const phpImport = findPhpImportAlias(context.moduleEntry.imports, name, importType);
        const target = phpImport ? resolvePhpExplicitImport(context.index, phpImport, importType) : null;
        if (target) recordDefEdge(context, fromId, target, "uses");
        return;
      }
      const qualifiedType = isQualifiedTypeSuffix(context.access?.qualifiedAccess, node);
      if (qualifiedType && receiverRules?.resolveAccess) {
        // The positioned type path can reach a different declaration than the file's alias table.
        (deferredSpecializedCalls ??= []).push(async () => {
          const target = await context.resolveMemberAccessTarget(node);
          if (target) recordDefEdge(context, fromId, target, "uses");
        });
        return;
      }
      const nameKey = context.aliasKey(name);
      const tableDef = context.aliasToTargetDef.get(nameKey);
      let qualifiedExpression = false;
      let valueReceiver = false;
      if (qualifiedExpressionType && node.parent?.type === qualifiedExpressionType) {
        const first = name[0];
        const capitalized = !!first && first === first.toUpperCase() && first !== first.toLowerCase();
        const importedName = !!tableDef || context.aliasToTargetModule.has(nameKey);
        const expression =
          importedName || capitalized ? kotlinQualifiedExpression(context.sup, context.access, node) : null;
        if (expression) {
          const chain = collectMemberAccessChain({ sup: context.sup, source: context.source, chainNode: expression });
          if (chain) {
            const base = chain.base;
            if (!isReceiverNameNode(context.sup, base.type) || sliceText(base, context.source) === "this") {
              valueReceiver = true;
            } else {
              const binding = findClosestScopeBinding(
                context.scopeIndex,
                sliceText(base, context.source),
                base,
                context.sup,
              );
              valueReceiver = binding?.kind === "local" || binding?.kind === "param" || binding?.kind === "function";
            }
          }
          valueReceiver &&= tableDef?.kind === SymbolKind.Function;
          qualifiedExpression = !valueReceiver;
        }
      }
      const resolvableQualifiedType = qualifiedType && (jvmQualifiedTypes || !!tableDef);
      if (resolvableQualifiedType || qualifiedExpression) {
        // The shared lookup may prove the qualified target, but the bare alias cannot.
        const qualified = context.resolveIdentifier(name, node);
        if (qualified) recordDefEdge(context, fromId, qualified, "uses");
        return;
      }
      if (seenAliases.has(nameKey) || (tableDef && scopeRow.nonLexicalUse?.(node))) return;
      if (tableDef && typeScopedCalls) {
        // A parameter hides a same-named declaration from an included header in its function, and its own name is
        // no use of that declaration.
        const binding = findClosestScopeBinding(context.scopeIndex, name, node, context.sup);
        const declared = binding?.kind === "param" ? binding.def?.start.index : undefined;
        if (declared !== undefined && (declared < node.startIndex || cppParameterDeclarationName(node))) return;
      }
      if (tableDef && namespaceScopes && csharpTypeOnlyName(node, true)) {
        const target = context.resolveIdentifier(name, node);
        if (target && declaresMembers(target)) {
          seenAliases.add(nameKey);
          recordDefEdge(context, fromId, target, "uses");
        }
        return;
      }
      let positionedResolution: NameResolution | null | undefined;
      const expressionAlias = positionedAliasProof && node.parent?.type !== "user_type";
      if (tableDef && expressionAlias) {
        positionedResolution = context.resolveName(name, node, valueReceiver);
        if (positionedResolution?.status === "deferred") {
          deferredAliasUses.push({ node, name, resolution: positionedResolution, target: tableDef });
          return;
        }
      }
      let target: SymbolDef | null =
        tableDef && context.aliasTableAnswers(name, node, positionedResolution) ? tableDef : null;
      // The modules of one file can import different items under one name, and the table holds one of them.
      if (!target && positionedAliasProof === "lookup" && positionedResolution?.status === "ok") {
        if (positionedResolution.provenance?.resolution === "import") target = positionedResolution.definition;
      }
      if (!target) {
        const modFile = context.aliasToTargetModule.get(nameKey);
        if (
          modFile &&
          !scopeRow.nonLexicalUse?.(node) &&
          context.aliasTableAnswers(name, node) &&
          context.moduleAliasIsUnshadowed(name, node)
        ) {
          let exportedName: string | null = null;
          const parent = node.parent;
          if (
            parent &&
            (parent.type === context.memberExpressionType || parent.type === "optional_member_expression")
          ) {
            const { property: prop } = getMemberAccessParts(context.sup, parent);
            if (prop && context.propertyIdentifierTypes.includes(prop.type)) {
              exportedName = sliceText(prop, context.source);
            }
          }
          // An unaliased Python `import a.b` makes `a.b` the submodule, whatever `a`'s `__init__` declares as `b`.
          const namesDottedModule =
            !!exportedName && dottedImports && context.aliasToTargetModule.has(`${nameKey}.${exportedName}`);
          if (exportedName && !namesDottedModule) {
            target = context.resolveExportFrom(modFile, exportedName);
            if (!target && (!memberNamePattern || memberNamePattern.test(exportedName))) {
              const targetModule = context.index.byFile.get(fileIdentityKey(modFile));
              const targetLanguageId = supportForFileWithoutHeaderSample(modFile, context.index.languageExtensions)?.id;
              target =
                (targetModule?.locals ?? []).find(
                  (local) => local.localName === exportedName && isModuleNameCandidate(local, targetLanguageId),
                ) ?? null;
            }
          }
        }
      }
      if (!target) return;
      if (isAliasDeclarationName?.(node, context.moduleEntry.parseErrorRanges, target.kind)) return;
      seenAliases.add(nameKey);
      recordDefEdge(context, fromId, target, "uses");
    };

    const recordMemberUse = (node: SyntaxNodeLike, fromId: string): void => {
      if (!context.optionalMemberTypes.has(node.type)) return;
      const targetDef = context.resolveMemberChainTarget(node);
      if (targetDef) recordDefEdge(context, fromId, targetDef, "uses");
      else if (receiverRules?.syntax?.writtenAttribute) {
        const { object, property } = getMemberAccessParts(context.sup, node);
        const callee = node.parent?.type === "call" && node.parent.childForFieldName("function")?.id === node.id;
        if (object?.type === memberExpressionTypeFor(context.sup) && property && !callee) {
          (memberReads ??= []).push({ fromId, node: property });
        }
      }
    };

    const classifyImport = (name: string, node: SyntaxNodeLike): "module-import" | "static-type" | null => {
      if (namespaceScopes) {
        const alias = csharpAliasAt(context.index, context.moduleEntry, name, node);
        if (alias?.kind === "named" && context.moduleAliasIsUnshadowed(name, node)) {
          const target = context.resolveIdentifier(name, node);
          if (target && declaresMembers(target)) return "static-type";
        }
      }
      if (isJsTsLanguage(context.sup.id) && isIdentifierType(context.sup, node.type)) {
        const imported =
          effectiveExplicitBinding(
            context.moduleEntry.imports,
            context.sup.id,
            (candidate) => candidate.kind === "namespace" && candidate.localNS === name,
            node.startIndex,
          ) ?? innermostNamespaceImport(context.moduleEntry.imports, name, node);
        if (imported?.mechanism === "cjs" && typeof imported.resolved === "string") {
          const value = cjsRequireValueBinding(context.index, imported.resolved);
          const lexical = value ? context.resolveIdentifier(name, node) : null;
          if (value && declaresMembers(value) && lexical && defNodeId(value) === defNodeId(lexical)) {
            return "static-type";
          }
          return "module-import";
        }
      }
      if (context.aliasToTargetModule.has(context.aliasKey(name)) && context.moduleAliasIsUnshadowed(name, node)) {
        return "module-import";
      }
      return null;
    };

    /**
     * Resolves a receiver method call against the receiver's type. Members declared
     * alongside the caller resolve here; anything needing another module's members
     * becomes a deferred candidate.
     */
    const recordReceiverCall = (
      fromId: string,
      node: SyntaxNodeLike,
      access: ReceiverCallAccess,
      forcedMemberScope?: ReceiverMemberScope,
      proof?: ReceiverBinding | { kind: "exact-owner"; definition: SymbolDef; memberScope: ReceiverMemberScope },
    ): void => {
      const memberName = invokedMemberName(context.sup, access.property, context.source);
      if (!memberName) return;
      const binding =
        proof ??
        classifyReceiver(
          context.sup,
          context,
          access.receiver,
          context.source,
          receiverProofs,
          (receiverScopeStart ??= root.startIndex),
          access.accessNode,
          hasLexicalBinding,
          classifyImport,
          context.scopeIndex,
        );
      const pythonInstanceReceiver =
        classAttributeMembers &&
        ((binding.kind === "own-type" && sliceText(access.receiver, context.source) === "self") ||
          (binding.kind === "named-type" && binding.proof !== "static-type"));
      if (binding.kind === "module-import" || binding.kind === "unknown" || binding.kind === "declared-return") return;

      const site = { file: context.moduleEntry.file, range: toRange(access.property) };
      // Shared call-count facts treat unproven spread expansions as unknown (null),
      // so overload selection never fabricates an argument count.
      const argumentCount = supportsReceiverMemberOverloads(context.sup.id)
        ? getCallArgumentCount({ languageId: context.sup.id, source: context.source, call: node })
        : null;
      if (binding.kind === "named-type" || binding.kind === "exact-owner") {
        const typeDef =
          binding.kind === "exact-owner"
            ? binding.definition
            : resolveNamedType(context, binding.typeName, binding.typeNode);
        if (!typeDef) return;
        context.unit.addReceiverCall({
          callerId: fromId,
          ownerId: ensureNode(context, typeDef),
          viaSupertypes: false,
          memberName,
          argumentCount,
          site,
          ...(trailingLambdaCalls && kotlinHasTrailingLambda(access.property) ? { kotlinTrailingLambda: true } : {}),
          memberScope: forcedMemberScope ?? binding.memberScope,
          ...(pythonInstanceReceiver ? { pythonInstanceReceiver: true } : {}),
          ...(memberNamePattern && !memberNamePattern.test(memberName)
            ? { goPackagePeerFiles: getCompilationUnitPeers(context.index, context.moduleEntry.file).files }
            : {}),
          caseInsensitiveMemberName: caseInsensitiveCallableNames,
        });
        return;
      }
      const hideGenerated = !!context.sup.selfIsInstanceAt && !context.sup.selfIsInstanceAt(access.property);
      if (binding.kind === "own-type") {
        const normalizedMemberName = normalizeCallableName ? normalizeCallableName(memberName) : memberName;
        const container = nearestMemberContainer(fn?.node ?? access.accessNode);
        const rawDeclared = container
          ? lexicalMembers(container).filter((candidate) => {
              if (hideGenerated && isGeneratedMember(context.sup, context.tree, candidate.def)) return false;
              const candidateName = normalizeCallableName
                ? normalizeCallableName(candidate.def.localName)
                : candidate.def.localName;
              const nameMatches = caseInsensitiveCallableNames
                ? foldPhpIdentifierCase(candidateName) === foldPhpIdentifierCase(memberName)
                : candidateName === normalizedMemberName;
              if (!nameMatches) return false;
              if (binding.memberScope === "any") return true;
              return declarationNodeIsStatic(candidate.node, context.source) === (binding.memberScope === "static");
            })
          : [];
        const declared = filterEarlierReplacedMembers(
          context.sup,
          context.tree,
          rawDeclared,
          (candidate) => candidate.def,
          (candidate) => !declarationNodeIsStatic(candidate.node, context.source),
        );
        const hasPropertyCollision =
          invokableProperties &&
          !!container &&
          context.moduleEntry.locals.some((local) => {
            if (local.kind !== SymbolKind.Variable || local.localName !== memberName) return false;
            const start = local.range.start.index;
            if (start === undefined || start < container.startIndex || start >= container.endIndex) return false;
            const nameNode = context.tree.rootNode.descendantForIndex(start, start);
            return isDirectKeywordMemberDeclaration(nameNode, container, context.sup.id);
          });
        if (declared.length === 1 && !hasPropertyCollision) {
          const unique = declared[0]!;
          recordDefEdge(context, fromId, unique.def, "calls", access.property);
          // File-hidden Swift members stay off cross-file shared owners. Skipping the
          // coalesced deferred lookup keeps a same-container private call from being stripped.
          if (isSwiftFileHiddenSharedOwnerMember(context.sup.id, unique.node)) return;
        }
      }

      const receiverContainer = nearestMemberContainer(access.accessNode);
      const receiverContainerName = receiverContainer?.childForFieldName("name");
      const receiverOwnerDef = receiverContainerName
        ? context.moduleEntry.locals.find(
            (local) => local.range.start.index === receiverContainerName.startIndex && declaresMembers(local),
          )
        : undefined;

      context.unit.addReceiverCall({
        callerId: fromId,
        ownerId: receiverOwnerDef ? ensureNode(context, receiverOwnerDef) : null,
        viaSupertypes: binding.kind === "supertype",
        memberName,
        argumentCount,
        site,
        ...(trailingLambdaCalls && kotlinHasTrailingLambda(access.property) ? { kotlinTrailingLambda: true } : {}),
        memberScope: binding.memberScope,
        ...(pythonInstanceReceiver ? { pythonInstanceReceiver: true } : {}),
        ...(hideGenerated ? { hideGeneratedMembers: true } : {}),
        caseInsensitiveMemberName: caseInsensitiveCallableNames,
      });
    };

    /**
     * Records the `calls` edge for one call node. A call with a receiver is resolved
     * only through its import chain or its receiver's type: matching the bare member
     * name against module locals and import aliases would attribute `$this->helper()`
     * to an unrelated imported `helper`.
     */
    const resolveCallTarget = (node: SyntaxNodeLike, callee: SyntaxNodeLike | null, fromId: string): void => {
      const access = receiverCallAccess(context.sup, node, callee);
      if (access) {
        const typeScopedCall =
          typeScopedCalls && context.source.slice(access.receiver.endIndex, access.property.startIndex).includes("::");
        if (dottedCallsUseMemberLookup && !typeScopedCall) {
          if (dottedCallsUseMemberLookup === "receivers") {
            if (tryResolveChain(context, access.accessNode, fromId, "calls")) return;
            const specializedCall = specialized?.onReceiverCall?.(context, access, fromId, hasLexicalBinding, node);
            if (specializedCall) {
              if (typeof specializedCall !== "boolean") (deferredSpecializedCalls ??= []).push(specializedCall);
              return;
            }
          }
          if (!specialized?.skipsReceiverCall?.(context, access)) dottedReceiverCalls.push({ fromId, access });
          return;
        }
        if (isJsTsLanguage(context.sup.id) && access.property.type === "private_property_identifier") {
          const target = resolveEcmaPrivateName(access.property, context.moduleEntry.locals);
          if (target.status === "resolved" && target.target) {
            const member = target.target;
            const acceptsCall = memberAcceptsCallAt(
              context.index,
              member,
              access.accessNode,
              context.source,
              context.sup.id,
            );
            if (acceptsCall && isCallTarget(context, member)) {
              recordDefEdge(context, fromId, member, "calls", access.property);
            } else if (acceptsCall && member.kind === SymbolKind.Variable) {
              pendingPrivateCalls.push({ fromId, member, access });
            }
          }
          return;
        }
        if (recordTypeScriptNamespaceCall(context, node, access, fromId)) return;
        if (typeScopedCall) {
          const qualifiedName = cppQualifiedNameSegments(access.accessNode, context.source).join("::");
          const qualifiedTarget = context.resolveIdentifier(qualifiedName, access.property);
          // Whether the owner is a class, and whether the caller has an implicit `this` of that class,
          // needs the exact qualified path, so the decision waits until the function body is walked.
          qualifiedCppCalls.push({
            fromId,
            node,
            access,
            target: qualifiedTarget,
            ownerPath: qualifiedName.split("::").slice(0, -1),
          });
          return;
        }
        if (specialized?.skipsReceiverCall?.(context, access)) return;
        const receiverProof = classifyReceiver(
          context.sup,
          context,
          access.receiver,
          context.source,
          receiverProofs,
          (receiverScopeStart ??= root.startIndex),
          access.accessNode,
          hasLexicalBinding,
          classifyImport,
          context.scopeIndex,
        );
        if (receiverProof.kind === "declared-return") {
          (deferredSpecializedCalls ??= []).push(async () => {
            const { result } = receiverProof;
            const { callee, position } = result.binding;
            const key = `${callee.startIndex}:${position}`;
            returnOwners ??= new Map();
            let definition = returnOwners.get(key);
            if (definition === undefined) {
              definition = await context.resolveDeclaredReturn(context.moduleEntry.file, context, result);
              returnOwners.set(key, definition);
            }
            if (definition) {
              recordReceiverCall(fromId, node, access, undefined, {
                kind: "exact-owner",
                definition,
                memberScope: receiverProof.memberScope,
              });
            }
          });
          return;
        }
        if (recordImportTypeCall(context, access, fromId, receiverProof)) return;
        const writtenType = context.policy?.receiverResolution?.syntax?.writtenType;
        if (
          ((writtenType || supportsDeclaredFieldChains(context.sup.id)) &&
            isMemberAccessNode(context.sup, access.receiver)) ||
          context.policy?.receiverResolution?.syntax?.nullableReceiver?.(access.receiver)
        ) {
          dottedReceiverCalls.push({ fromId, access });
          return;
        }
        const scopedAlias =
          namespaceScopes &&
          isIdentifierType(context.sup, access.receiver.type) &&
          !context.aliasTableAnswers(sliceText(access.receiver, context.source), access.receiver);
        if (scopedAlias) {
          // Let the shared member resolver select the alias in scope, not a file-wide receiver type.
          dottedReceiverCalls.push({ fromId, access });
          return;
        }
        // A `this` inside a lambda that may have a receiver, or `this@label`, names a receiver or type that only the
        // shared member lookup can prove, as navigation does.
        if (lambdaReceiverThis && kotlinThisNeedsScopeProof(access.receiver)) {
          dottedReceiverCalls.push({ fromId, access });
          return;
        }
        if (receiverProof.kind === "own-type" || receiverProof.kind === "supertype") {
          if (receiverOwnerIsUnnamed(access.accessNode)) {
            dottedReceiverCalls.push({ fromId, access });
            return;
          }
          recordReceiverCall(fromId, node, access, undefined, receiverProof);
          return;
        }
        if (
          writtenType &&
          receiverProof.kind !== "module-import" &&
          (isReceiverNameNode(context.sup, access.receiver.type) || receiverProof.kind === "named-type")
        ) {
          const construction =
            receiverProof.kind === "named-type" && receiverProof.proof === "constructor"
              ? receiverProof.typeNode
              : undefined;
          (deferredSpecializedCalls ??= []).push(async () => {
            const owner = await context.resolveWrittenOwner(access.receiver, access.property, construction);
            if (owner) {
              const rules = context.policy?.receiverResolution;
              if (
                writtenReceiverSharesTypeName(context.sup, access.receiver, owner) ||
                rules?.extensions?.mayDeclare(
                  context.index,
                  context.moduleEntry,
                  invokedMemberName(context.sup, access.property, context.source),
                )
              ) {
                dottedReceiverCalls.push({ fromId, access });
              } else {
                recordReceiverCall(fromId, node, access, undefined, {
                  kind: "exact-owner",
                  definition: owner,
                  memberScope: rules?.valueMemberScope?.(owner, "call") ?? "instance",
                });
              }
            } else if (owner === undefined) {
              if (qualifiedExpressionType && !context.resolveIdentifier(access.receiver.text, access.receiver)) {
                dottedReceiverCalls.push({ fromId, access });
              } else recordReceiverCall(fromId, node, access, undefined, receiverProof);
            }
          });
          return;
        }
        if (tryResolveChain(context, access.accessNode, fromId, "calls")) return;
        if (receiverRules?.syntax?.writtenAttribute && access.receiver.type === memberExpressionTypeFor(context.sup)) {
          const member = context.sup.normalizeIdentifier(
            invokedMemberName(context.sup, access.property, context.source),
          );
          if (context.unit.mayNameCallable(member)) dottedReceiverCalls.push({ fromId, access });
          return;
        }
        const specializedCall = specialized?.onReceiverCall?.(context, access, fromId, hasLexicalBinding, node);
        if (specializedCall) {
          if (typeof specializedCall !== "boolean") (deferredSpecializedCalls ??= []).push(specializedCall);
          return;
        }
        const qualifiedConstructionType =
          qualifiedConstructionReceivers && access.receiver.type === "object_creation_expression"
            ? constructionTypeName(access.receiver, context.source, context.sup, context)
            : null;
        if (qualifiedConstructionType && isMemberAccessNode(context.sup, qualifiedConstructionType)) {
          dottedReceiverCalls.push({ fromId, access });
          return;
        }
        // A receiver name or qualified expression that no lexical binding resolves may spell a package or type path
        // (`a.b.C.m()`) that only the shared member lookup proves.
        if (
          qualifiedExpressionType &&
          (isIdentifierType(context.sup, access.receiver.type) || access.receiver.type === qualifiedExpressionType) &&
          !context.resolveIdentifier(sliceText(access.receiver, context.source), access.receiver)
        ) {
          dottedReceiverCalls.push({ fromId, access });
          return;
        }
        recordReceiverCall(fromId, node, access, undefined, receiverProof);
        return;
      }
      if (!callee) return;
      if (callee.type === context.scopePathType) {
        // A nested C++ path's name field is another path, not the member token that receiverCallAccess needs.
        const receiver = callee.childForFieldName("scope");
        const property = receiver ? cppQualifiedCalleeName(callee) : null;
        if (receiver && property) {
          const ownerPath = cppQualifiedNameSegments(callee, context.source).slice(0, -1);
          const localOwner = cppLocalQualifiedMemberContainer(
            context.moduleEntry,
            callee,
            ownerPath,
            context.scopeIndex,
            context,
          );
          if (localOwner === null) return;
          if (localOwner || ownerPath.length > 1) {
            // Keep existing namespace-call answers and sites; a missing target may need an implicit receiver.
            if (!localOwner && tryResolveNode(context, callee, fromId, "calls")) return;
            qualifiedCppCalls.push({
              fromId,
              node,
              access: { accessNode: callee, receiver, property },
              target: null,
              ownerPath,
              ...(localOwner ? { localOwner } : { instanceOnly: true }),
            });
            return;
          }
        }
      }
      // A name whose lookup waits on an async member step (implicit `this`/`self`, C++ out-of-line
      // owners, included C/C++ declarations) settles after the walk exactly as navigation does.
      const phpNamespaceCall = roleQualifiedImports && isPhpQualifiedReferenceNode(callee);
      let resolution: NameResolution | null | undefined;
      if (!phpNamespaceCall && isIdentifierType(context.sup, callee.type)) {
        const name = sliceText(callee, context.source);
        resolution = context.resolveName(name, callee);
        if (resolution?.status === "deferred") {
          deferredCalls.push({ fromId, callee, name, resolution });
          return;
        }
      }
      // A lexical target without a graph node (such as a delegate parameter) is not an unresolved member call.
      tryResolveNode(context, callee, fromId, "calls", resolution);
    };

    const visitNode = specialized?.nodeVisitor?.(context, fn);

    const recordCallOrInstantiation = (node: SyntaxNodeLike, fromId: string): boolean => {
      const nodeResult = visitNode?.(node, fromId);
      if (nodeResult !== undefined) return nodeResult;
      if (DETAILED_CALL_NODE_TYPES.has(node.type)) {
        const callResult = specialized?.onCall?.(context, node, fromId, resolveCallTarget);
        if (callResult !== undefined) return callResult;
        resolveCallTarget(node, getCallTarget(node), fromId);
      }
      if (fn && newNodeTypes[node.type]) {
        const keyword = context.policy?.receiverResolution?.syntax?.keywordConstruction?.(
          node,
          context.source,
          context.sup,
          receiverSyntaxDeps,
        );
        if (keyword) {
          const created = resolvePhpObjectCreationTarget(
            context.index,
            context.moduleEntry,
            keyword,
            context.source,
            context.sup,
          );
          if (created) recordDefEdge(context, fromId, created, "instantiates", keyword.nameNode);
        } else {
          const target = constructionTypeName(node, context.source, context.sup, context) ?? getNewTarget(node);
          if (target) {
            if (recordTypeScriptNamespaceConstruction(context, node, target, fromId)) return true;
            const property = isMemberAccessNode(context.sup, target)
              ? getMemberAccessParts(context.sup, target).property
              : null;
            if (qualifiedConstructionLookup && property) {
              qualifiedConstructionTargets.push({ fromId, member: property, target });
            } else {
              tryResolveNode(context, target, fromId, "instantiates");
            }
          }
        }
      }
      return true;
    };

    if (fn) {
      const fromId = rootId!;
      const provenKind = context.unit.nodeKind(fromId);
      // Function-valued bindings keep their `variable` kind and receive a separate callable proof.
      if (provenKind && provenKind !== "function" && provesCallableBinding(context, fn)) {
        context.unit.markProvenCallable(fromId);
        context.unit.noteCallableName(fn.name, caseInsensitiveCallableNames, normalizeCallableName);
      }
      const walkFunctionBody = (node: SyntaxNodeLike, allowCallProcessing: boolean, recordsOwnCall = true): void => {
        if (node !== root && namedBodies.has(node)) return;
        // A field selector is not a bare use of a same-named import.
        if (memberReadSelector?.(node)) {
          (memberReads ??= []).push({ fromId, node });
        } else {
          recordAliasUse(node, fromId);
          recordMemberUse(node, fromId);
        }
        const childCalls =
          allowCallProcessing &&
          (recordsOwnCall ? recordCallOrInstantiation(node, fromId) : (visitNode?.(node, fromId) ?? true));
        const skipped = specialized?.ownCallSkippedChild?.(node);
        for (const child of node.namedChildren) {
          walkFunctionBody(
            child,
            childCalls,
            !skipped || skipped.startIndex !== child.startIndex || skipped.endIndex !== child.endIndex,
          );
        }
      };
      walkFunctionBody(root, true);
    } else if (unownedCallSites) {
      const scopeIds = new Map<SyntaxNodeLike, string>();
      // A call hook that takes responsibility for a subtree suppresses descendant sites in source order.
      let suppressedUntil = 0;
      for (const { node, scope, syntax, recordsOwnCall } of unownedCallSites) {
        if (suppressedUntil) {
          if (node.startIndex < suppressedUntil) continue;
          suppressedUntil = 0;
        }
        let fromId = scopeIds.get(scope);
        if (fromId === undefined) {
          const container = syntax ? nearestMemberContainer(scope) : null;
          const enclosing = container ? memberContainerDef(context.moduleEntry, container) : null;
          fromId = context.unit.callerContextId(scope, syntax, enclosing ? defNodeId(enclosing) : undefined);
          scopeIds.set(scope, fromId);
        }
        const childCalls = recordsOwnCall
          ? recordCallOrInstantiation(node, fromId)
          : (visitNode?.(node, fromId) ?? true);
        if (!childCalls) suppressedUntil = node.endIndex;
      }
    }
    for (const call of deferredCalls) {
      const target = await context.settleName(call.name, call.callee, call.resolution);
      // A deferred `Foo()` that settles on a type is construction where calling a type constructs it.
      const label = context.typeCallsInstantiate && target && declaresMembers(target) ? "instantiates" : "calls";
      if (target) recordDefEdge(context, call.fromId, target, label, call.callee);
    }
    for (const use of deferredAliasUses) {
      const nameKey = context.aliasKey(use.name);
      if (seenAliases.has(nameKey)) continue;
      const target = await context.settleName(use.name, use.node, use.resolution);
      if (!target || defNodeId(target) !== defNodeId(use.target)) continue;
      seenAliases.add(nameKey);
      recordDefEdge(context, rootId!, target, "uses");
    }
    for (const call of qualifiedCppCalls) {
      const localOwner =
        call.localOwner ??
        cppLocalQualifiedMemberContainer(
          context.moduleEntry,
          call.access.accessNode,
          call.ownerPath,
          context.scopeIndex,
          context,
        );
      if (localOwner === null) continue;
      const exactOwner =
        localOwner ??
        (call.ownerPath.length
          ? await resolveCppQualifiedMemberContainer(
              context.index,
              context.moduleEntry,
              call.ownerPath,
              context.loadParsedFile,
            )
          : null);
      const instanceOwner = await cppQualifiedInstanceOwner(
        context.index,
        context.moduleEntry,
        call.access.accessNode,
        context,
        context.scopeIndex,
        exactOwner,
        call.ownerPath,
      );
      if (call.instanceOnly && !instanceOwner) continue;
      const owner = instanceOwner ?? exactOwner;
      if (!owner) {
        // A namespace (or no) qualifier names the free function directly.
        if (call.target) recordDefEdge(context, call.fromId, call.target, "calls", call.access.property);
        continue;
      }
      if (instanceOwner && call.target && instanceOwner === exactOwner && !localOwner) {
        recordDefEdge(context, call.fromId, call.target, "calls", call.access.property);
      } else {
        const memberScope = instanceOwner ? "any" : "static";
        recordReceiverCall(
          call.fromId,
          call.node,
          call.access,
          memberScope,
          instanceOwner || localOwner ? { kind: "exact-owner", definition: owner, memberScope } : undefined,
        );
      }
    }
  }
  if (deferredSpecializedCalls) {
    for (const call of deferredSpecializedCalls) await call();
  }
  for (const { fromId, member, access } of pendingPrivateCalls) {
    if (isCallTarget(context, member)) recordDefEdge(context, fromId, member, "calls", access.property);
  }
  if (memberReads) {
    for (const { fromId, node } of memberReads) {
      const member = await context.resolveMemberAccessTarget(node);
      if (member) recordDefEdge(context, fromId, member, "uses", node);
    }
  }
  for (const { fromId, access } of dottedReceiverCalls) {
    let boundExtension = false;
    const member = await context.resolveMemberAccessTarget(
      access.property,
      context.policy?.receiverResolution?.extensions
        ? () => {
            boundExtension = true;
          }
        : undefined,
    );
    if (!member) continue;
    const edge = boundExtension ? "calls" : await dottedCallEdge(context, member, access.accessNode);
    if (edge) recordDefEdge(context, fromId, member, edge, access.property);
  }
  for (const target of qualifiedConstructionTargets) {
    const resolved = await context.resolveMemberAccessTarget(target.member);
    if (resolved) {
      recordDefEdge(context, target.fromId, resolved, "instantiates", target.member);
    } else {
      tryResolveNode(context, target.target, target.fromId, "instantiates");
    }
  }
}

/** Qualifiers name a container, not another base type. */
const QUALIFIER_NAME_FIELD: Record<string, string> = {
  qualified_name: "name", // C#: Namespace.Base, Outer.Inner
  alias_qualified_name: "name", // C#: X::Base, global::Namespace.Base
  qualified_identifier: "name", // C++: ns::Base
};

/**
 * The node that spells a qualified base whose qualifier the member-access lookup proves: a Python module attribute, a
 * Ruby constant path, a Go package type. The base's own last name is never looked up by itself.
 */
const MEMBER_ACCESS_BASE_NODE_TYPES: Readonly<Record<string, string>> = {
  python: "attribute",
  ruby: "scope_resolution",
  go: "qualified_type",
};

function isMemberAccessBase(sup: LanguageSupport, node: SyntaxNodeLike): boolean {
  return MEMBER_ACCESS_BASE_NODE_TYPES[sup.id] === node.type;
}

/** Generic wrappers contribute the base name, not their type arguments. */
const GENERIC_WRAPPER_TYPES: Record<string, true> = {
  generic_name: true,
  generic_type: true,
  template_type: true,
};
const GENERIC_ARGUMENT_CHILD_TYPES: Record<string, true> = {
  type_argument_list: true, // C#: generic_name
  type_arguments: true, // Java/TypeScript generic_type, Kotlin/Swift user_type
  template_argument_list: true, // C++: template_type
  type_modifiers: true, // Kotlin/Swift user_type nullability/variance modifiers
};

/** Kotlin delegation-specifier forms that wrap the base type with call syntax. */
const CALL_LIKE_WRAPPER_SKIP_TYPES: Record<string, Record<string, true>> = {
  constructor_invocation: { value_arguments: true }, // Base(args)
  explicit_delegation: { primary_expression: true }, // Interface by delegate
};

/** Remove type arguments and wrapper syntax before resolving a direct base. */
function narrowBaseSpecifierNode(node: SyntaxNodeLike): SyntaxNodeLike {
  let current = node;
  for (;;) {
    const qualifierField = QUALIFIER_NAME_FIELD[current.type];
    if (qualifierField) {
      const named = current.childForFieldName(qualifierField);
      if (!named || named === current) return current;
      current = named;
      continue;
    }
    if (current.type === "scoped_type_identifier") {
      let named = current.childForFieldName("name");
      if (!named) {
        const parts = current.namedChildren ?? [];
        for (let index = parts.length - 1; index >= 0; index -= 1) {
          const part = parts[index]!;
          if (part.type !== "annotation" && part.type !== "marker_annotation") {
            named = part;
            break;
          }
        }
      }
      if (!named || named === current) return current;
      current = named;
      continue;
    }
    if (current.type === "user_type") {
      // A dotted Kotlin or Swift type is its last segment, found through the segments before it.
      const named = (current.namedChildren ?? []).findLast((child) => !GENERIC_ARGUMENT_CHILD_TYPES[child.type]);
      if (!named || named === current) return current;
      current = named;
      continue;
    }
    if (GENERIC_WRAPPER_TYPES[current.type]) {
      const named =
        current.childForFieldName("name") ??
        (current.namedChildren ?? []).find((child) => !GENERIC_ARGUMENT_CHILD_TYPES[child.type]);
      if (!named || named === current) return current;
      current = named;
      continue;
    }
    if (current.type === "subscript") {
      // Python `Base[Payload]` generic base: `value` names the base type.
      const value = current.childForFieldName("value");
      if (!value) return current;
      current = value;
      continue;
    }
    const callSkipTypes = CALL_LIKE_WRAPPER_SKIP_TYPES[current.type];
    if (callSkipTypes) {
      const named = (current.namedChildren ?? []).find((child) => !callSkipTypes[child.type]);
      if (!named) return current;
      current = named;
      continue;
    }
    return current;
  }
}

/** Collect one type identifier per direct base or interface specifier. */
function collectBaseSpecifierIdentifiers(
  node: SyntaxNodeLike,
  sup: LanguageSupport,
  out: SyntaxNodeLike[],
  ignoredTypes: GraphHooks["ignoredBaseSpecifierTypes"],
  preservedTypes: GraphHooks["preservedBaseSpecifierTypes"],
): void {
  if (isUnprovenHeritageExpression(node)) return;
  if (isNonBaseHeritageArgument(node)) return;
  if (ignoredTypes?.[node.type]) return;
  if (preservedTypes?.[node.type]) {
    out.push(node);
    return;
  }
  const narrowed = narrowBaseSpecifierNode(node);
  if (isUnprovenHeritageExpression(narrowed)) return;
  if (isJsTsLanguage(sup.id) && narrowed.type === "member_expression") {
    out.push(narrowed);
    return;
  }
  if (isMemberAccessBase(sup, narrowed)) {
    out.push(narrowed);
    return;
  }
  if (isIdentifierType(sup, narrowed.type) || narrowed.type === "type_identifier") {
    out.push(narrowed);
    return;
  }
  for (const child of narrowed.namedChildren ?? []) {
    collectBaseSpecifierIdentifiers(child, sup, out, ignoredTypes, preservedTypes);
  }
}

/** The syntax type of the declaration a Swift definition names (`protocol_declaration`, `typealias_declaration`, ...). */
async function swiftDeclarationType(context: EdgePassContext, def: SymbolDef): Promise<string | undefined> {
  const tree =
    fileIdentityKey(def.file) === fileIdentityKey(context.moduleEntry.file)
      ? context.tree
      : (await context.loadParsedFile(def.file))?.tree;
  const start = def.range.start.index;
  if (!tree || start === undefined) return undefined;
  return tree.rootNode.descendantForIndex(start, def.range.end.index ?? start).parent?.type;
}

/**
 * `swiftDeclarationType` for a type-kind definition: a protocol, enum, or typealias. A class, struct, or actor is
 * never type-kind, so resolving one loads no syntax tree.
 */
async function swiftTypeKindDeclarationType(context: EdgePassContext, def: SymbolDef): Promise<string | undefined> {
  if (def.kind !== SymbolKind.TypeAlias) return undefined;
  return await swiftDeclarationType(context, def);
}

/** What a Swift base clause names once typealiases are followed, and whether that declaration is a protocol. */
type SwiftBase = { target: SymbolDef; isProtocol: boolean };

/**
 * A Swift base clause names a class, a protocol, or a typealias for one. An alias is followed to the single class or
 * protocol it provably reaches, so the edge targets that declaration, never the alias; an unproven alias names none
 * and adds no edge.
 */
async function resolveSwiftBase(context: EdgePassContext, named: SymbolDef): Promise<SwiftBase | null> {
  let target = named;
  let declaration = await swiftTypeKindDeclarationType(context, target);
  if (declaration === "typealias_declaration") {
    const reached = await resolveSwiftAliasHeritage(context.index, target);
    if (!reached) return null;
    target = reached;
    declaration = await swiftTypeKindDeclarationType(context, target);
  }
  return { target, isProtocol: declaration === "protocol_declaration" };
}

/**
 * A protocol's own base clause refines other protocols (`extends`), so a protocol is never an implementation of a
 * protocol it inherits. A class, struct, enum, actor, or extension conforms to a protocol (`implements`); a class
 * base keeps the clause's superclass-first relation.
 */
function swiftBaseRelation(
  clause: SyntaxNodeLike,
  base: SwiftBase,
  clauseRelation: ReceiverAncestryRelation,
): ReceiverAncestryRelation {
  if (clause.parent?.type === "protocol_declaration") return "extends";
  return base.isProtocol ? "implements" : clauseRelation;
}

/**
 * The nominal type an unconditional extension header names: the type itself, or the single nominal type a
 * typealias provably reaches. An unproven alias names none, so it can neither gain nor donate a conformance.
 */
async function swiftExtendedNominal(context: EdgePassContext, target: SymbolDef): Promise<SymbolDef | null> {
  if ((await swiftTypeKindDeclarationType(context, target)) !== "typealias_declaration") return target;
  const nominal = await resolveSwiftAliasContainer(context.index, target);
  return nominal && !nominal.swiftExtensionOwner ? nominal : null;
}

/** A bare base name: the shared lookup, or a Swift nested type. */
async function resolveBareBase(context: EdgePassContext, identifier: SyntaxNodeLike): Promise<SymbolDef | null> {
  const name = sliceText(identifier, context.source);
  // A later segment of a dotted Swift type names a type nested in the segments before it; settling runs that lookup.
  if (isSwiftQualifiedTypeSuffix(identifier)) {
    return await context.settleName(name, identifier, context.resolveName(name, identifier));
  }
  return context.resolveIdentifier(name, identifier);
}

/**
 * A qualified base (`other.Base`, `Other::Base`, Go `pkg.Base`) is found through its qualifier by the lookup member
 * navigation uses for the same clause, or it names nothing: the last name alone would match any same-named type. A
 * Ruby constant path is searched through the namespaces that enclose it, as goto does.
 */
async function resolveQualifiedPathBase(
  context: EdgePassContext,
  qualified: SyntaxNodeLike,
): Promise<SymbolDef | null> {
  if (context.policy?.ownerResolution?.heritage?.constantPathType) {
    const reference = readRubyConstantReference(qualified, context.index);
    return reference ? (resolveRubyConstantReference(context.index, context.moduleEntry, reference) ?? null) : null;
  }
  const names = qualifiedBaseNames(context.sup, context.source, qualified);
  if (!names) return null;
  const [base, ...path] = names;
  const container = await resolveQualifiedMemberContainer(
    context.index,
    context.moduleEntry,
    base!,
    path,
    context.sup.normalizeIdentifier,
    context.sup,
    { node: qualified, source: context.source, tree: context.tree, scopeIndex: context.scopeIndex },
  );
  return container ?? null;
}

async function resolveBaseSpecifier(context: EdgePassContext, identifier: SyntaxNodeLike): Promise<SymbolDef | null> {
  const scopePathType = context.scopePathType;
  if (scopePathType && identifier.type === scopePathType) {
    return await resolveCppPositionedType(context.index, context.moduleEntry, context, context.scopeIndex, identifier);
  }
  if (isJsTsLanguage(context.sup.id) && identifier.type === "member_expression") {
    const qualified = context.resolveMemberChainTarget(identifier);
    return qualified && declaresMembers(qualified) ? qualified : null;
  }
  if (isMemberAccessBase(context.sup, identifier)) return await resolveQualifiedPathBase(context, identifier);
  return await resolveBareBase(context, identifier);
}

async function recordIdentifierRelations(
  context: EdgePassContext,
  fromId: string,
  container: SyntaxNodeLike,
  relationForTarget: (
    target: SymbolDef,
    index: number,
    identifier: SyntaxNodeLike,
  ) => ReceiverAncestryRelation | null | Promise<ReceiverAncestryRelation | null>,
  extensionNominal?: SymbolDef | null,
): Promise<void> {
  const identifiers: SyntaxNodeLike[] = [];
  collectBaseSpecifierIdentifiers(
    container,
    context.sup,
    identifiers,
    context.ignoredBaseSpecifierTypes,
    context.preservedBaseSpecifierTypes,
  );
  const seen = new Set<string>();
  // A base that names a typealias is the declaration the alias provably reaches, and that declaration's kind decides
  // whether the clause conforms to it.
  const basesReachThroughAliases = !!context.policy?.ownerResolution?.aliasesReachDeclarations;
  for (const [index, identifier] of identifiers.entries()) {
    let target = await resolveBaseSpecifier(context, identifier);
    if (!target) continue;
    let swiftBase: SwiftBase | null = null;
    if (basesReachThroughAliases) {
      swiftBase = await resolveSwiftBase(context, target);
      if (!swiftBase) continue;
      target = swiftBase.target;
    }
    const targetId = defNodeId(target);
    if (seen.has(targetId)) continue;
    seen.add(targetId);
    const clauseRelation = await relationForTarget(target, index, identifier);
    // A relation the declaration does not prove records no edge.
    if (!clauseRelation) continue;
    const relation = swiftBase ? swiftBaseRelation(container, swiftBase, clauseRelation) : clauseRelation;
    if (extensionNominal !== undefined) {
      // An extension is not a second implementing type. Conditional or
      // unproven extensions cannot establish unconditional conformance.
      if (relation === "implements" && extensionNominal) {
        recordDefEdge(context, ensureNode(context, extensionNominal), target, relation, identifier);
      }
    } else {
      recordDefEdge(context, fromId, target, relation, identifier);
    }
  }
}

const RUBY_NESTED_SCOPE_TYPES = new Set(["class", "module", "method", "singleton_method", "block", "do_block"]);

/** Collects `call` nodes directly in a Ruby class/module body, not inside a nested class, module, method, or block. */
function collectDirectCallsExcludingNestedScopes(node: SyntaxNodeLike, out: SyntaxNodeLike[]): void {
  for (const child of node.namedChildren ?? []) {
    if (child.type === "call") out.push(child);
    if (RUBY_NESTED_SCOPE_TYPES.has(child.type)) continue;
    collectDirectCallsExcludingNestedScopes(child, out);
  }
}

type InheritanceRelation = ReceiverAncestryRelation;

/**
 * The syntax node that declares `def`, read from the current file's tree or, for a definition in another file, from
 * that file's loaded tree. A definition whose file or declaration cannot be read has none.
 */
async function declarationNodeOf(context: EdgePassContext, def: SymbolDef): Promise<SyntaxNodeLike | null> {
  const inCurrentFile = fileIdentityKey(def.file) === fileIdentityKey(context.moduleEntry.file);
  const tree = inCurrentFile ? context.tree : (await context.loadParsedFile(def.file))?.tree;
  const start = def.range.start.index;
  if (!tree || start === undefined) return null;
  return nearestMemberContainer(tree.rootNode.descendantForIndex(start, def.range.end.index ?? start));
}

/**
 * The clause nodes of `rule` that `declaration` itself owns: its children and their children, the depth receiver
 * lookup reads. A nested declaration's own base clause sits deeper and is never the enclosing type's.
 */
function ownClauseNodes(declaration: SyntaxNodeLike, rule: ReceiverAncestorClause): SyntaxNodeLike[] {
  const clauses: SyntaxNodeLike[] = [];
  for (const child of declaration.namedChildren) {
    if (child.type === rule.nodeType) clauses.push(child);
    for (const grandchild of child.namedChildren) {
      if (grandchild.type === rule.nodeType) clauses.push(grandchild);
    }
  }
  return rule.each ? clauses : clauses.slice(0, 1);
}

/** The type whose base list is read: its declaration node, and whether that declaration is an interface. */
type DeclaringType = { node: SyntaxNodeLike; isInterface: boolean };

/**
 * `extends` or `implements` for one Kotlin base-list entry, or `null` when the entry proves neither. A constructor call
 * (`Base(args)`) is a class by its syntax. Kotlin requires every other class to initialize its base class that way, so
 * a bare entry is an interface, except in a class that declares only secondary constructors: there the bare entry is a
 * class when the declaration it resolves to is one, and an entry whose kind is not proven records no edge.
 * Go-to-definition reads the same declaration to pick the class that `super` addresses.
 */
async function kotlinBaseRelation(
  context: EdgePassContext,
  declaring: DeclaringType,
  target: SymbolDef,
  identifier: SyntaxNodeLike,
  supertypeEntry: NonNullable<OwnerHooks["supertypeEntry"]>,
): Promise<InheritanceRelation | null> {
  const entry = supertypeEntry(identifier);
  if (entry === "invoked") return "extends";
  if (!kotlinMayNameClassBare(declaring.node)) return "implements";
  if (!entry) return null;
  // A Java interface is an interface symbol; Kotlin interfaces and classes are both class symbols.
  if (target.kind === SymbolKind.Interface) return "implements";
  if (target.kind !== SymbolKind.Class) return null;
  const declaration = await declarationNodeOf(context, target);
  const declared = declaration ? declaredSupertypeKind(declaration) : null;
  if (declared === "interface") return "implements";
  return declared === "class" ? "extends" : null;
}

/**
 * `extends` or `implements` for one entry of a base list that mixes classes and interfaces, or `null` when the entry
 * proves neither. An interface only refines other interfaces, so every entry of its list extends. A class-like type
 * extends at most one class and implements the rest: C# lists the class first, and Kotlin names it by a constructor
 * call or, with only secondary constructors, by a bare name.
 */
async function baseClauseRelation(
  context: EdgePassContext,
  label: ReceiverAncestorClause["relation"],
  declaring: DeclaringType,
  target: SymbolDef,
  index: number,
  identifier: SyntaxNodeLike,
): Promise<InheritanceRelation | null> {
  if (label !== "superclass-first") return label;
  if (declaring.isInterface) return "extends";
  const supertypeEntry = context.policy?.ownerResolution?.supertypeEntry;
  if (supertypeEntry) return await kotlinBaseRelation(context, declaring, target, identifier, supertypeEntry);
  if (target.kind === SymbolKind.Interface || index > 0) return "implements";
  return "extends";
}

/** Records an edge for every embedded type of a Go interface or struct declaration, labeled by the embedding rule. */
async function recordEmbedRelations(
  context: EdgePassContext,
  fromId: string,
  declaration: SyntaxNodeLike,
  embeds: readonly ReceiverAncestorEmbed[],
): Promise<void> {
  const declaredType = declaration.childForFieldName("type");
  if (!declaredType) return;
  for (const rule of embeds) {
    if (declaredType.type !== rule.body) continue;
    const list = rule.memberList ? findFirstNodeByType(declaredType, rule.memberList) : declaredType;
    if (!list) continue;
    for (const member of list.namedChildren ?? []) {
      if (member.type !== rule.member) continue;
      if (rule.nameless && member.childForFieldName("name")) continue;
      const specifier = rule.typeField ? member.childForFieldName(rule.typeField) : member;
      if (!specifier) continue;
      await recordIdentifierRelations(context, fromId, specifier, () => rule.relation);
    }
  }
}

export async function emitClassInheritanceEdges(
  context: EdgePassContext,
  classNodes: DetailedClassNode[],
): Promise<void> {
  const rules = MEMBER_ACCESS_ROWS[context.sup.id]?.receiverAncestry;
  if (!rules) return;
  const invalidClassHeritage = context.invalidClassHeritage;
  const ownerRules = context.policy?.ownerResolution;
  // Owners composed into a class body (traits) adapt or hide members, and an unproven one hides them all.
  const composesOwners = !!ownerRules?.composedOwnerType;
  const extensionContainer = ownerRules?.shared?.isExtension;
  const constrainedExtension = ownerRules?.shared?.isConstrainedExtension;

  for (const cls of classNodes) {
    const fromId = ensureNode(context, cls.def);
    markImplementationTarget(context, fromId, cls.node, context.source, cls.def);
    const declaring: DeclaringType = { node: cls.node, isInterface: declaredSupertypeKind(cls.node) === "interface" };
    // Kotlin indexes an interface as a class, so the graph node takes the declaration's `interface` keyword. A contract
    // with no direct implementer is then still a contract, and `super` lookup skips it as it skips every interface.
    if (declaring.isInterface) context.unit.markInterface(fromId);
    if (composesOwners) {
      const adapted = phpUnresolvedTraitMemberNames(context.index, context.moduleEntry.file, cls.node, context.source);
      if (adapted.size) context.unit.setPhpAdaptedTraitMembers(fromId, adapted);
      const parsed = { source: context.source, tree: context.tree };
      if (phpOwnerComposesUnprovenTrait(context.index, context.moduleEntry, parsed, cls.node)) {
        context.unit.addPhpUnprovenTraitOwner(fromId);
      }
    }
    let extensionNominal: SymbolDef | null | undefined;
    if (extensionContainer?.(cls.node, context.source)) {
      extensionNominal = null;
      const name = cls.node.childForFieldName("name");
      const singleType = name?.namedChildren.length === 1 ? name.namedChildren[0] : undefined;
      if (singleType?.type === "type_identifier") {
        const target = context.resolveIdentifier(sliceText(singleType, context.source), singleType);
        if (target && declaresMembers(target)) {
          recordDefEdge(context, fromId, target, "uses", singleType);
          const conditional = !!constrainedExtension?.(cls.node, context.source);
          if (!conditional) extensionNominal = await swiftExtendedNominal(context, target);
        }
      }
    }

    // A class with invalid multiple-superclass syntax proves no inheritance.
    if (invalidClassHeritage?.(cls.node)) continue;
    for (const rule of rules.clauses) {
      const clauses = ownClauseNodes(cls.node, rule);
      for (const clause of clauses) {
        const specifiers = rule.field ? (clause.childForFieldName(rule.field) ?? clause) : clause;
        await recordIdentifierRelations(
          context,
          fromId,
          specifiers,
          (target, index, identifier) =>
            baseClauseRelation(context, rule.relation, declaring, target, index, identifier),
          extensionNominal,
        );
      }
    }

    if (rules.mixinCalls) {
      const calls: SyntaxNodeLike[] = [];
      collectDirectCallsExcludingNestedScopes(cls.node, calls);
      for (const call of calls) {
        if (call.childForFieldName("receiver")) continue;
        const methodNode = call.childForFieldName("method");
        const methodName = methodNode ? sliceText(methodNode, context.source) : undefined;
        if (!methodName || !rules.mixinCalls.includes(methodName)) continue;
        const args = call.childForFieldName("arguments");
        if (args) await recordIdentifierRelations(context, fromId, args, () => "mixin");
      }
    }

    if (rules.embeds) await recordEmbedRelations(context, fromId, cls.node, rules.embeds);
  }
}

export function emitRustImplEdges(context: EdgePassContext, rootNode: SyntaxNodeLike): void {
  for (const local of context.moduleEntry.locals) {
    if (!local.isMember || local.kind !== SymbolKind.Variable) continue;
    const start = local.range.start.index;
    const name = start === undefined ? null : context.tree.rootNode.descendantForIndex(start, start);
    const fieldOwner = name && rustStructFieldOwner(name);
    const owner = fieldOwner && memberContainerDef(context.moduleEntry, fieldOwner);
    if (owner) recordDefEdge(context, ensureNode(context, local), owner, "member_of");
  }
  const walkImpls = (node: SyntaxNodeLike): void => {
    if (node.type === "impl_item") {
      const typeIdentifiers = node.namedChildren?.filter((child) => child.type === "type_identifier") ?? [];
      if (typeIdentifiers.length >= 2) {
        const traitName = sliceText(typeIdentifiers[0], context.source);
        const typeName = sliceText(typeIdentifiers[1], context.source);
        const typeDef = context.resolveIdentifier(typeName, typeIdentifiers[1]!);
        const traitDef = context.resolveIdentifier(traitName, typeIdentifiers[0]!);
        if (typeDef && traitDef) {
          const fromId = ensureNode(context, typeDef);
          recordDefEdge(context, fromId, traitDef, "implements", node);
        }
      }
    }
    for (const child of node.namedChildren ?? []) walkImpls(child);
  };
  walkImpls(rootNode);
}

export function emitMemberImplementationEdges(
  graph: SymbolGraph,
  recordEdge: (fromId: string, toId: string, label?: string, site?: SymbolGraph["edges"][number]["site"]) => boolean,
): void {
  const membersByOwner = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.label !== "member_of") continue;
    const members = membersByOwner.get(edge.to) ?? [];
    members.push(edge.from);
    membersByOwner.set(edge.to, members);
  }
  const hierarchyByKey = new Map<string, SymbolGraph["edges"][number]>();
  for (const edge of graph.edges) {
    if (edge.label !== "extends" && edge.label !== "implements" && edge.label !== "trait" && edge.label !== "mixin")
      continue;
    const key = `${edge.from}->${edge.to}::${edge.label}`;
    const existing = hierarchyByKey.get(key);
    if (!existing || (!existing.site && edge.site)) hierarchyByKey.set(key, edge);
  }
  const hierarchyEdges = [...hierarchyByKey.values()];
  for (const hierarchyEdge of hierarchyEdges) {
    const parentMembers = membersByOwner.get(hierarchyEdge.to) ?? [];
    const childMembers = membersByOwner.get(hierarchyEdge.from) ?? [];
    for (const parentMemberId of parentMembers) {
      const parentMember = graph.nodes.get(parentMemberId);
      if (!parentMember) continue;
      if (parentMember.memberArity === undefined) continue;
      const parentIdentityMatches = parentMembers.filter((memberId) => {
        const candidate = graph.nodes.get(memberId);
        return candidate?.name === parentMember.name && candidate.memberArity === parentMember.memberArity;
      });
      if (parentIdentityMatches.length !== 1) continue;
      const isContractMember = hierarchyEdge.label !== "extends" || parentMember.implementationTarget;
      if (!isContractMember) continue;
      const compatibleMembers = childMembers.filter((memberId) => {
        const childMember = graph.nodes.get(memberId);
        return childMember?.name === parentMember.name && childMember.memberArity === parentMember.memberArity;
      });
      if (compatibleMembers.length !== 1) continue;
      recordEdge(
        compatibleMembers[0]!,
        parentMemberId,
        hierarchyEdge.label === "extends" ? "overrides" : "implements_member",
        hierarchyEdge.site,
      );
    }
  }
}
