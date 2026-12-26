import { getCallArgumentCount, getParameterListArity } from "../../languages/callable-arity.js";
import {
  kotlinArgumentLabel,
  kotlinConstructorParameterLists,
  kotlinEnclosingReceiverScopes,
  kotlinExtensionReceiverType,
  kotlinPrimaryConstructorParameters,
} from "../../languages/kotlin-graph.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { normalizeKotlinIdentifier } from "../../util/identifiers.js";
import { javaUnprovenReferenceCandidate } from "../../util/java-designators.js";
import { jvmFilesWithUnboundImportOf, jvmUseBoundByOtherImport } from "../jvm-unbound-imports.js";
import type {
  ImportNameHooks,
  ReferenceHooks,
  SameFileParameterLabel,
  SameFileParameterLabels,
} from "../name-resolution-types.js";
import type { ParsedFileContext } from "../parse-context.js";

function kotlinParameterOwner(name: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const parameter = name.parent;
  if (parameter?.type !== "parameter" && parameter?.type !== "class_parameter") return undefined;
  if (parameter.namedChildren.find((child) => child.type === "identifier")?.id !== name.id) return undefined;
  const declaration = parameter.parent?.parent;
  switch (declaration?.type) {
    case "function_declaration":
      return declaration;
    case "primary_constructor":
      return declaration.parent ?? undefined;
    case "secondary_constructor":
      return declaration.parent?.parent ?? undefined;
  }
}

function kotlinClassModifier(owner: SyntaxNodeLike, keyword: string): boolean {
  const modifiers = owner.namedChildren.find((child) => child.type === "modifiers");
  return !!modifiers?.namedChildren.some(
    (child) => child.type === "class_modifier" && child.child(0)?.type === keyword,
  );
}

function kotlinParameterIn(
  list: SyntaxNodeLike,
  wanted: string,
  normalize: (text: string) => string,
): SyntaxNodeLike | undefined {
  for (const parameter of list.namedChildren) {
    if (parameter.type !== "parameter" && parameter.type !== "class_parameter") continue;
    const name = parameter.namedChildren.find((child) => child.type === "identifier");
    if (name && normalize(name.text) === wanted) return name;
  }
}

type KotlinLabelSite = {
  call: SyntaxNodeLike;
  args: SyntaxNodeLike;
  name: string;
  parsed: ParsedFileContext;
};

function kotlinNamesParameters(list: SyntaxNodeLike, site: KotlinLabelSite): boolean {
  const normalize = site.parsed.sup.normalizeIdentifier;
  for (const argument of site.args.namedChildren) {
    const name = kotlinArgumentLabel(argument);
    if (name && !kotlinParameterIn(list, normalize(name.text), normalize)) return false;
  }
  return true;
}

function kotlinConstructorParameter(
  owner: SyntaxNodeLike,
  site: KotlinLabelSite,
  excluding?: SyntaxNodeLike,
): SyntaxNodeLike | null {
  const { source, sup } = site.parsed;
  const count = getCallArgumentCount({ languageId: sup.id, source, call: site.call });
  let selected: SyntaxNodeLike | undefined;
  for (const list of kotlinConstructorParameterLists(owner)) {
    if (excluding && list.parent?.id === excluding.id) continue; // Delegation cannot call itself.
    const name = kotlinParameterIn(list, site.name, sup.normalizeIdentifier);
    if (!name || !kotlinNamesParameters(list, site)) continue;
    if (count !== null) {
      const arity = getParameterListArity({ languageId: sup.id, source, list });
      if (arity && (count < arity.minArgs || (arity.maxArgs !== null && count > arity.maxArgs))) continue;
    }
    if (selected) return null; // Selecting by the expression's type is not supported.
    selected = name;
  }
  return selected ?? null;
}

function kotlinCallee(node: SyntaxNodeLike | null | undefined): SyntaxNodeLike | undefined {
  if (node?.type === "identifier") return node;
  if (node?.type === "user_type" || node?.type === "navigation_expression") {
    return node.namedChildren.findLast((child) => child.type === "identifier");
  }
}

function kotlinNamedOwner(owner: SyntaxNodeLike, name: string, normalize: (text: string) => string): boolean {
  const declared = owner.childForFieldName("name");
  return !!declared && normalize(declared.text) === name;
}

/** An explicit `super(...)` uses a class in the base list, not an interface or `by` delegate. */
function kotlinSuperLabel(owner: SyntaxNodeLike, site: KotlinLabelSite): SameFileParameterLabel | undefined {
  const bases = owner.namedChildren.find((child) => child.type === "delegation_specifiers");
  if (!bases) return undefined;
  const normalize = site.parsed.sup.normalizeIdentifier;
  const names: SyntaxNodeLike[] = [];
  for (const entry of bases.namedChildren) {
    const name = kotlinCallee(entry.namedChildren.find((child) => child.type === "user_type"));
    if (name) names.push(name);
  }
  return {
    couldName: (candidate) =>
      candidate.type === "class_declaration" &&
      names.some((name) => kotlinNamedOwner(candidate, normalize(name.text), normalize)),
    async select(lookup) {
      let selected: SyntaxNodeLike | undefined;
      let unresolved = false;
      for (const name of names) {
        const hit = await lookup.owner(name);
        if (hit === null) unresolved = true;
        if (hit?.type !== "class_declaration" || !kotlinNamedOwner(hit, normalize(name.text), normalize)) continue;
        if (kotlinConstructorParameterLists(hit)[Symbol.iterator]().next().done) continue;
        if (selected) return null;
        selected = hit;
      }
      if (selected) return kotlinConstructorParameter(selected, site);
      return unresolved ? null : undefined;
    },
  };
}

function kotlinDelegationLabel(site: KotlinLabelSite): SameFileParameterLabel | undefined {
  const caller = site.call.parent;
  const owner = caller?.parent?.parent;
  if (caller?.type !== "secondary_constructor" || owner?.type !== "class_declaration") return undefined;
  const keyword = site.call.child(0)?.type;
  if (keyword === "super") return kotlinSuperLabel(owner, site);
  if (keyword !== "this") return undefined;
  return {
    couldName: (candidate) => candidate.id === owner.id,
    select: () => kotlinConstructorParameter(owner, site, caller),
  };
}

function kotlinDeclaresCopy(owner: SyntaxNodeLike, normalize: (text: string) => string): boolean {
  const body = owner.namedChildren.find((child) => child.type === "class_body");
  return !!body?.namedChildren.some((member) => {
    if (member.type === "function_declaration") return kotlinNamedOwner(member, "copy", normalize);
    if (member.type !== "property_declaration") return false;
    const variable = member.namedChildren.find((child) => child.type === "variable_declaration");
    const name = variable?.namedChildren[0];
    return name?.type === "identifier" && normalize(name.text) === "copy";
  });
}

/** Generated `copy` is not indexed as a method; prove its receiver without inventing a symbol for it. */
function kotlinCopyLabel(
  callee: SyntaxNodeLike,
  receiver: SyntaxNodeLike | undefined,
  site: KotlinLabelSite,
): SameFileParameterLabel {
  const { sup, source } = site.parsed;
  const normalize = sup.normalizeIdentifier;
  return {
    couldName: (candidate) => candidate.type === "class_declaration" && kotlinClassModifier(candidate, "data"),
    async select(lookup) {
      let hit: SyntaxNodeLike | null | undefined;
      if (!receiver || receiver.type === "this_expression") {
        if (receiver?.namedChildren.length) return null; // A labeled `this` is not necessarily the class receiver.
        const scopes = kotlinEnclosingReceiverScopes(callee);
        if (scopes.length) {
          const soleScope = scopes.length === 1 ? scopes[0] : undefined;
          const typeName = soleScope && kotlinCallee(kotlinExtensionReceiverType(soleScope));
          hit = typeName ? await lookup.owner(typeName) : null;
        } else {
          hit = lookup.enclosingMemberOwner(callee) ?? undefined;
        }
      } else {
        const typeName = kotlinCallee(lookup.receiverTypeNode(receiver));
        hit = typeName ? await lookup.owner(typeName) : null;
      }
      if (!hit) return hit;
      if (hit.type !== "class_declaration") return null;
      if (!kotlinClassModifier(hit, "data")) return undefined;
      const primary = kotlinPrimaryConstructorParameters(hit);
      if (!primary || !kotlinNamesParameters(primary, site)) return undefined;
      const arity = getParameterListArity({ languageId: sup.id, source, list: primary });
      const count = getCallArgumentCount({ languageId: sup.id, source, call: site.call });
      if (count === null || !arity || arity.maxArgs === null) return null;
      if (count > arity.maxArgs) return undefined;
      // An indexed callable, a lexical shadow, or a possible inherited overload leaves the generated method unproven.
      if (kotlinDeclaresCopy(hit, normalize)) return null;
      if (hit.namedChildren.some((child) => child.type === "delegation_specifiers")) return null;
      if (!receiver && lookup.hasBinding(callee)) return null;
      if ((await lookup.owner(callee)) !== null) return null;
      return kotlinParameterIn(primary, site.name, normalize);
    },
  };
}

const kotlinParameterLabels: SameFileParameterLabels = {
  ownerOfParameter: kotlinParameterOwner,
  callAt(label, parsed) {
    const args = label.parent?.parent;
    const call = args?.parent;
    if (!args || !call) return undefined;
    const normalize = parsed.sup.normalizeIdentifier;
    const site: KotlinLabelSite = { call, args, name: normalize(label.text), parsed };
    if (call.type === "constructor_delegation_call") return kotlinDelegationLabel(site);

    const typeCall = call.type === "constructor_invocation";
    if (!typeCall && call.type !== "call_expression") return undefined;
    const head = call.namedChildren[0];
    const callee = kotlinCallee(head);
    if (!callee) return undefined;
    const name = normalize(callee.text);
    const receiver = head?.type === "navigation_expression" ? head.namedChildren[0] : undefined;
    const copy = !typeCall && name === "copy" ? kotlinCopyLabel(callee, receiver, site) : undefined;

    const annotation = typeCall && call.parent?.type === "annotation";
    let enclosingFunction: SyntaxNodeLike | undefined;
    if (!typeCall) {
      for (let owner = call.parent; owner; owner = owner.parent) {
        if (owner.type !== "function_declaration" || !kotlinNamedOwner(owner, name, normalize)) continue;
        enclosingFunction = owner;
        break;
      }
    }
    const parameters = enclosingFunction?.namedChildren.find((child) => child.type === "function_value_parameters");
    const recursive = !!parameters && kotlinNamesParameters(parameters, site);
    const selfCall = head?.type === "identifier" || receiver?.type === "this_expression";

    function constructorCandidate(owner: SyntaxNodeLike): boolean {
      return owner.type === "class_declaration" && kotlinNamedOwner(owner, name, normalize);
    }
    return {
      couldName(owner) {
        if (constructorCandidate(owner) || (recursive && owner.id === enclosingFunction?.id)) return true;
        return !!copy?.couldName(owner);
      },
      async select(lookup) {
        if (recursive && selfCall) {
          const sibling = enclosingFunction?.parent?.namedChildren.some((candidate) => {
            if (candidate.id === enclosingFunction?.id) return false;
            const callableName =
              candidate.type === "function_declaration" ||
              candidate.type === "class_declaration" ||
              candidate.type === "type_alias";
            return callableName && kotlinNamedOwner(candidate, name, normalize);
          });
          if (sibling) return null; // The positioned callee can select a different overload by arity alone.
        }
        // A normal named function call is irrelevant unless its name can name a same-file class.
        if (!recursive && !lookup.hasClassNamed(name)) return copy ? copy.select(lookup) : null;
        const hit = await lookup.owner(callee);
        if (hit && constructorCandidate(hit)) {
          if (annotation && !kotlinClassModifier(hit, "annotation")) return undefined;
          return kotlinConstructorParameter(hit, site);
        }
        if (recursive && hit && hit.id === enclosingFunction?.id) {
          // A qualified spelling can name a type even if callee lookup selects the enclosing factory.
          return selfCall && parameters ? kotlinParameterIn(parameters, site.name, normalize) : null;
        }
        if (copy) return copy.select(lookup);
        if (!hit) return hit;
        return hit.type === "function_declaration" ? undefined : null;
      },
    };
  },
};

export const javaReferenceHooks: ReferenceHooks = {
  occurrenceRole: (node, _target, declaration) =>
    javaUnprovenReferenceCandidate(node, declaration) ? undefined : "other",
  candidateName: normalizeKotlinIdentifier,
  unboundImportFiles: jvmFilesWithUnboundImportOf,
  useBoundByOtherImport: jvmUseBoundByOtherImport,
};

export const kotlinReferenceHooks: ReferenceHooks = {
  occurrenceRole(node, target, declaration) {
    if (node.parent && kotlinArgumentLabel(node.parent)?.id === node.id) {
      return target.isMember && declaration.parent?.type === "class_parameter" ? "multiple" : "label";
    }
  },
  labelledParameterOwner: kotlinParameterOwner,
  candidateName: normalizeKotlinIdentifier,
  sameFileParameterLabels: kotlinParameterLabels,
  unprobeableNameScan: "always",
  callableVerification: "binding-collisions",
  extensionDeclaration: { receiverType: kotlinExtensionReceiverType, wrapperType: "variable_declaration" },
  unboundImportFiles: jvmFilesWithUnboundImportOf,
  useBoundByOtherImport: jvmUseBoundByOtherImport,
};

export const kotlinGraphImportHooks: ImportNameHooks = { aliasKey: normalizeKotlinIdentifier };

/** A Java star import of a Kotlin package exposes Kotlin-spelled names. */
export const javaGraphImportHooks: ImportNameHooks = { starNamesUseTargetSpelling: true };
