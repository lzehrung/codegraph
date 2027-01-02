/**
 * Per-language additions to member navigation (`../navigation-goto.ts`) and to the detailed graph's call edges for
 * resolved member calls. A rule that depends on one language belongs in its policy here, never in a branch on the
 * language id inside a consumer, so go-to-definition, references, and the graph answer the same way. A language
 * without special rules has an empty policy.
 */
import { engineFileOf } from "../../engine/view.js";
import { cFieldArgumentUnproven, cFieldReferenceSyntax } from "./c-references.js";
import { resolveCFieldAccess } from "./c-receiver.js";
import { cppUnprovenDeclarationCounterpart } from "../navigation-cpp.js";
import { csharpMemberLookupPolicy } from "./csharp.js";
import { externalSupertypeRenames, outsideContract } from "./external-supertype-rename.js";
import { phpMemberLookupPolicy } from "./php.js";
import { rubyMemberLookupPolicy } from "./ruby.js";
import { swiftMemberLookupPolicy } from "./swift.js";
import { outsideSupertype } from "./typescript-supertypes.js";
import { javaImplicitReceiverRules, javaMemberUseSyntax, javaReceiverSyntax } from "./java-receiver.js";
import { kotlinPropertyReferences, kotlinReceiverHooks } from "./kotlin-receiver.js";
import { cppQualifiedOwner, cppValueMemberBody } from "./cpp-receiver.js";
import { goCallableDeclarationPairs } from "./go-owner.js";
import { jvmCrossFileMemberHidden, jvmQualifiedOwner } from "./jvm-owner.js";
import { kotlinOwnerSyntax } from "./kotlin-owner.js";
import {
  resolveRustAccess,
  rustUnplacedSpelling,
  rustUnprovenDeclarationFile,
  rustUnprovenReference,
} from "./rust-owner.js";
import { rustReceiverSyntax } from "./rust-receiver.js";
import { rustStructFieldOwner } from "../scope-binding-policies/rust-pattern-syntax.js";
import { rustConditionalCallableFamily, rustFieldReadSelector } from "../scope-binding-policies/rust-binding.js";
import { graphRulesFor } from "./graph-rules.js";
import { zigConstMemberBody } from "../../languages/definitions/zig.js";
import { zigBindingReferencesUnproven, zigUnprovenReferenceFile } from "./zig-reference.js";
import { resolveZigReceiverAccess } from "./zig-receiver.js";
import { javaUnprovenReferenceCandidate } from "../../util/java-designators.js";
import { fileIdentityKey } from "../../util/paths.js";
import { getCompilationUnitPeers } from "../compilation-units.js";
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
const JAVA_DEFAULT_BASE_PACKAGES = new Set(["java.lang"]);
// A project can have common and target-specific Kotlin source without declaring its compiler target here.
const KOTLIN_DEFAULT_BASE_PACKAGES = new Set([
  ...JAVA_DEFAULT_BASE_PACKAGES,
  "kotlin",
  "kotlin.annotation",
  "kotlin.collections",
  "kotlin.comparisons",
  "kotlin.io",
  "kotlin.js",
  "kotlin.jvm",
  "kotlin.math",
  "kotlin.ranges",
  "kotlin.sequences",
  "kotlin.text",
]);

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
  c: {
    graph: graphRulesFor("c"),
    functionPointerFields: true,
    receiverResolution: { resolveAccess: resolveCFieldAccess },
    receiverReferenceSyntax: cFieldReferenceSyntax,
    unprovenReference: cFieldArgumentUnproven,
    engineFindsRelatives: true,
  },
  csharp: { ...csharpMemberLookupPolicy, graph: graphRulesFor("csharp") },
  cpp: {
    dottedCallsUseMemberLookup: true,
    receiverDeclaredTypeSurvivesAssignment: true,
    receiverResolution: {
      construction: { scopePathTypes: true },
      access: { scopedMemberType: "qualified_identifier", writtenMemberTypes: true },
    },
    ownerResolution: {
      lookup: { hierarchy: true },
      valueMemberBody: cppValueMemberBody,
      qualified: cppQualifiedOwner,
      heritage: { scopePaths: true },
    },
    declarationCounterpart: cppUnprovenDeclarationCounterpart,
    renameCompanions(args) {
      if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
      return externalSupertypeRenames.cpp(args);
    },
    engineFindsRelatives: true,
    graph: graphRulesFor("cpp"),
  },
  go: { callableDeclarationPairs: goCallableDeclarationPairs, engineContract: interfaceContract },
  js: { engineFindsRelatives: true, engineContract: supertypeContract },
  ts: { engineFindsRelatives: true, engineContract: supertypeContract },
  tsx: { engineFindsRelatives: true, engineContract: supertypeContract },
  kotlin: {
    ...kotlinPropertyReferences,
    separateMemberScopes: true,
    selection: { inheritOverloads: true, callSite: true },
    receiverResolution: kotlinReceiverHooks,
    receiverDeclaredTypeSurvivesAssignment: true,
    ownerResolution: {
      ...kotlinOwnerSyntax,
      inheritedMethodFamily: "jvm",
      inheritedMethodDefaultPackages: KOTLIN_DEFAULT_BASE_PACKAGES,
      lookup: { hierarchy: true },
      memberHidden: jvmCrossFileMemberHidden,
      qualified: jvmQualifiedOwner("kotlin"),
    },
    renameCompanions(args) {
      if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
      return externalSupertypeRenames.kotlin(args);
    },
    engineFindsRelatives: true,
    graph: graphRulesFor("kotlin"),
  },
  java: {
    selection: { inheritOverloads: true },
    receiverResolution: {
      implicit: javaImplicitReceiverRules,
      memberUse: javaMemberUseSyntax,
      syntax: javaReceiverSyntax,
      valueMemberScope: (owner, use) => (owner.kind === SymbolKind.Interface && use === "call" ? "instance" : "any"),
      access: {
        qualifiedTypeNames: true,
        unitPeerNames: true,
        scopedNameTypes: { scoped_identifier: true, scoped_type_identifier: true },
      },
    },
    ownerResolution: {
      inheritedMethodFamily: "jvm",
      inheritedMethodDefaultPackages: JAVA_DEFAULT_BASE_PACKAGES,
      lookup: { hierarchy: true, directFallback: true },
      memberHidden: jvmCrossFileMemberHidden,
      qualified: jvmQualifiedOwner("java"),
      nonInheritedStaticOwners: { nodeTypes: { interface_declaration: true }, graphKinds: { interface: true } },
    },
    renameCompanions(args) {
      if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
      return externalSupertypeRenames.java(args);
    },
    engineFindsRelatives: true,
    graph: graphRulesFor("java"),
    receiverDeclaredTypeSurvivesAssignment: true,
    membersBeforeFileExports: true,
    unprovenReferenceCandidate: javaUnprovenReferenceCandidate,
    visibleThroughUnit(index, file, definitions, definitionName) {
      if (definitionName.parent?.type !== "enum_constant") return false;
      const peers = getCompilationUnitPeers(index, file).files;
      for (const definition of definitions) {
        const definitionKey = fileIdentityKey(definition.file);
        for (const peer of peers) {
          if (fileIdentityKey(peer) === definitionKey) return true;
        }
      }
      return false;
    },
  },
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
  ruby: { ...rubyMemberLookupPolicy, renameCompanions: externalSupertypeRenames.ruby, graph: graphRulesFor("ruby") },
  rust: {
    engineFindsRelatives: true,
    receiverResolution: {
      access: { moduleNamedImports: true },
      syntax: rustReceiverSyntax,
      resolveAccess: resolveRustAccess,
    },
    receiverDeclaredTypeSurvivesAssignment: true,
    ownerResolution: { hierarchyOmissionUnproven: true },
    dottedCallsUseMemberLookup: "receivers",
    // The graph's member lookup reads a receiver's lexical binding as go-to-definition does.
    lexicalBinding: (lookup) => (lookup.scopeBindingIsImport() ? null : lookup.binding()),
    callEdge(index, member, callee, source, deps) {
      return member.kind === SymbolKind.Function && deps.memberAcceptsCallAt(index, member, callee, source, "rust")
        ? "calls"
        : null;
    },
    unprovenReference: rustUnprovenReference,
    referenceFamilyUnproven: (name, _mod, { sup }) => rustConditionalCallableFamily(name, sup.normalizeIdentifier),
    findUnprovenReferenceFile: rustUnprovenDeclarationFile,
    unprovenReferenceCandidate: (node, declaration) =>
      !rustFieldReadSelector(node) || !!rustStructFieldOwner(declaration),
    unprovenDeclarationCounterpart: rustUnplacedSpelling,
    graph: graphRulesFor("rust"),
  },
  swift: { ...swiftMemberLookupPolicy, graph: graphRulesFor("swift") },
  zig: {
    receiverResolution: { access: { innermostNamespaceImports: true }, resolveAccess: resolveZigReceiverAccess },
    ownerResolution: { valueMemberBody: zigConstMemberBody },
    referenceFamilyUnproven: zigBindingReferencesUnproven,
    findUnprovenReferenceFile: zigUnprovenReferenceFile,
    graph: graphRulesFor("zig"),
  },
};

export function memberLookupPolicyFor(languageId: string): MemberLookupPolicy {
  return MEMBER_LOOKUP_POLICIES[languageId] ?? NO_POLICY;
}

/** The language policy's superset key for normalized member names. */
export function memberNameKeyFor(support: { readonly id: string }): MemberLookupPolicy["memberNameKey"] {
  return MEMBER_LOOKUP_POLICIES[support.id]?.memberNameKey;
}
