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
import { externalSupertypeRenames } from "./external-supertype-rename.js";
import { phpMemberLookupPolicy } from "./php.js";
import { rubyMemberLookupPolicy } from "./ruby.js";
import { swiftMemberLookupPolicy } from "./swift.js";
import { javaImplicitReceiverRules, javaMemberUseSyntax, javaReceiverSyntax } from "./java-receiver.js";
import { kotlinPropertyReferences, kotlinReceiverHooks } from "./kotlin-receiver.js";
import { cppQualifiedOwner, cppValueMemberBody } from "./cpp-receiver.js";
import { goReceiverSyntax, goValueMemberBody } from "./go-receiver.js";
import {
  GO_LITERAL_FIELD_UNPROVEN,
  GO_LITERAL_FIELD_UNINDEXED,
  goBuildTagDeclarationCounterpart,
  goCallableDeclarationPairs,
  goInterfaceRenameCompanions,
  goReceiverMemberTarget,
  goReceiverReferenceSyntax,
  goRenameMemberCollisions,
  goInterfaceRenameLinkageUnproven,
  goUnreadableReceiverPackage,
  goUnprovenPackageTypeCounterpart,
  resolveGoWrittenType,
  selectGoAnonymousBodyMember,
  selectGoReceiverMember,
} from "./go-owner.js";
import { goDeclaresStructField, goUnprovenReferenceCandidate } from "../scope-binding-policies/go-binding.js";
import { jvmCrossFileMemberHidden, jvmQualifiedOwner } from "./jvm-owner.js";
import {
  javascriptOwnerResolution,
  typescriptOwnerResolution,
  typescriptPropertyReferences,
} from "./typescript-owner.js";
import { typescriptReceiverSyntax } from "./typescript-receiver.js";
import {
  pythonAllRename,
  pythonAttributeFamilyUnproven,
  pythonAttributePartner,
  pythonQualifiedOwner,
} from "./python-owner.js";
import { pythonWrittenAttribute } from "./python-attribute-receivers.js";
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
import { zigParameterReferencesUnproven } from "./zig-reference.js";
import { goControlBinding } from "../../languages/definitions/go.js";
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

export const MEMBER_LOOKUP_POLICIES: Readonly<Record<string, MemberLookupPolicy>> = {
  c: {
    graph: graphRulesFor("c"),
    functionPointerFields: true,
    receiverResolution: { resolveAccess: resolveCFieldAccess },
    receiverReferenceSyntax: cFieldReferenceSyntax,
    unprovenReference: cFieldArgumentUnproven,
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
    renameCompanions: externalSupertypeRenames.cpp,
    graph: graphRulesFor("cpp"),
  },
  go: {
    receiverResolution: {
      syntax: { ...goReceiverSyntax, writtenTypeOwner: resolveGoWrittenType },
      access: { anonymousBodyMember: selectGoAnonymousBodyMember },
    },
    ownerResolution: {
      valueMemberBody: goValueMemberBody,
      receiverMembers: selectGoReceiverMember,
      receiverMemberTarget: goReceiverMemberTarget,
      hierarchyOmissionUnproven: true,
      unreadableReceiverPackage: goUnreadableReceiverPackage,
    },
    receiverDeclaredTypeSurvivesAssignment: true,
    dottedCallsUseMemberLookup: "receivers",
    // Implicit interface witnesses and the case-specific bindings of a type switch are not modeled.
    referenceFamilyUnproven: (name) =>
      name.parent?.type === "method_elem" || goControlBinding(name)?.type === "type_switch_statement",
    declarationCounterpart: goBuildTagDeclarationCounterpart,
    callableDeclarationPairs: goCallableDeclarationPairs,
    unprovenDeclarationCounterpart: goUnprovenPackageTypeCounterpart,
    receiverReferenceSyntax: goReceiverReferenceSyntax,
    unprovenReferenceCandidate: goUnprovenReferenceCandidate,
    unprovenReference: (_node, reason, declaration) => {
      const typeName = declaration.type === "type_identifier";
      if (reason === GO_LITERAL_FIELD_UNINDEXED) return typeName || goDeclaresStructField(declaration);
      return (
        reason === GO_LITERAL_FIELD_UNPROVEN &&
        (typeName || declaration.type === "identifier" || goDeclaresStructField(declaration))
      );
    },
    renameLinkageUnproven: goInterfaceRenameLinkageUnproven,
    renameCompanions: goInterfaceRenameCompanions,
    renameMemberCollisions: goRenameMemberCollisions,
    graph: graphRulesFor("go"),
  },
  js: {
    separateMemberScopes: true,
    ownerResolution: javascriptOwnerResolution,
    renameCompanions: externalSupertypeRenames.ts,
    engineFindsRelatives: true,
  },
  ts: {
    ...typescriptPropertyReferences,
    separateMemberScopes: true,
    receiverResolution: { syntax: typescriptReceiverSyntax },
    ownerResolution: typescriptOwnerResolution,
    renameCompanions: externalSupertypeRenames.ts,
    engineFindsRelatives: true,
    graph: graphRulesFor("ts"),
  },
  tsx: {
    ...typescriptPropertyReferences,
    separateMemberScopes: true,
    receiverResolution: { syntax: typescriptReceiverSyntax },
    ownerResolution: typescriptOwnerResolution,
    renameCompanions: externalSupertypeRenames.ts,
    engineFindsRelatives: true,
    graph: graphRulesFor("tsx"),
  },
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
  php: { ...phpMemberLookupPolicy, renameCompanions: externalSupertypeRenames.php, graph: graphRulesFor("php") },
  python: {
    receiverResolution: {
      access: { positionedImports: true, dottedImports: true, classAttributeMembers: true },
      syntax: { writtenAttribute: pythonWrittenAttribute },
    },
    ownerResolution: { qualified: pythonQualifiedOwner, scopedBaseNames: true },
    referenceFamilyUnproven: pythonAttributeFamilyUnproven,
    findUnprovenReferenceFile: pythonAttributePartner,
    renameCompanions(args) {
      // The Rust engine renames an override and a name in `__all__` along, and says itself what it refuses.
      if (engineFileOf(args.index, args.target.file)) return Promise.resolve(undefined);
      return args.target.isMember ? externalSupertypeRenames.python(args) : pythonAllRename(args);
    },
    engineFindsRelatives: true,
  },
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
    receiverResolution: { access: { innermostNamespaceImports: true } },
    ownerResolution: { valueMemberBody: zigConstMemberBody },
    referenceFamilyUnproven: zigParameterReferencesUnproven,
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
