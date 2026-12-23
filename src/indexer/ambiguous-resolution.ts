/**
 * `not_found` reasons that mean "more than one definition could be the target", not "nothing
 * binds this name". Reference coverage must treat such a use as unverified, because one of the
 * candidates may be the definition whose references are being collected.
 */
export const AMBIGUOUS_STAR_IMPORT_REASON = "Ambiguous star import";
export const AMBIGUOUS_CPP_OVERLOAD_REASON = "Ambiguous C++ overload";
export const AMBIGUOUS_SWIFT_OVERLOAD_REASON = "Ambiguous Swift overload";
export const AMBIGUOUS_CPP_USING_DECLARATION_REASON = "No unique C++ using-declaration target";
export const AMBIGUOUS_PYTHON_FORWARD_ANNOTATION_REASON = "No unique later Python annotation binding";
export const AMBIGUOUS_CPP_USING_DIRECTIVE_REASON = "No unique C++ using-directive target";
/** The name may bind through its qualifier, but a bare import cannot decide it. */
export const UNRESOLVED_QUALIFIED_TYPE_REASON = "Unresolved qualified type";
/** No lookup step placed a bare name: nothing in scope, imported, or in the file's unit binds it. */
export const UNPLACED_NAME_REASON = "No matching local or imported definition";
/** A selector or argument label cannot name a same-spelled lexical binding. */
export const NON_LEXICAL_SELECTOR_REASON = "A selector or argument label does not name a lexical value";
/** A proven namespace is not a reference to a same-spelled type or member. */
export const CSHARP_NAMESPACE_NAME_REASON = "C# name denotes a namespace, not an indexed symbol";
/** The import proves that the selected name is not declared in the index. */
export const EXTERNAL_PACKAGE_SELECTOR_REASON = "Selector belongs to an external import";
/**
 * A project base or partial type cannot be inspected, so an enclosing member may hide a using alias.
 */
export const UNPROVEN_CSHARP_ALIAS_MEMBER_REASON = "C# alias may be hidden by a member of an unresolved base type";
/** Enclosing members hide the alias, but arity and visibility do not prove one applicable declaration. */
export const AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON = "No unique applicable C# member before using alias";
/** A C# header parameter shares its name with a member of a `partial` part or base class that cannot be inspected. */
export const UNPROVEN_CSHARP_HEADER_PARAMETER_REASON = "C# header parameter may be hidden by an uninspected member";
/** A C# name written before `=` or `:` names a member of the initialized or matched type, which is not proven. */
export const UNPROVEN_CSHARP_MEMBER_DESIGNATOR_REASON = "C# member designator may name a member of another type";
/** A C# header parameter shares its name with a deconstruction or anonymous-method variable the scope does not bind. */
export const UNPROVEN_CSHARP_BINDER_REASON = "C# name may be bound by a deconstruction or anonymous method variable";
/** A C# attribute name matches both the plain and the `Attribute`-suffixed type. */
export const AMBIGUOUS_CSHARP_ATTRIBUTE_REASON = "C# attribute name is ambiguous between the plain and suffixed types";
/**
 * A Java record component shares its name with a variable the scope does not bind (a pattern, enhanced-`for`,
 * `catch`, or resource variable) or with an annotation element.
 */
export const UNPROVEN_JAVA_RECORD_COMPONENT_REASON =
  "Java record component may be shadowed by a pattern, loop, catch, or resource variable";
/** An annotation element key requires the annotation type's member, not an enclosing lexical name. */
export const UNPROVEN_JAVA_ANNOTATION_ELEMENT_REASON = "Java annotation element type or member is unproven";
/** A switch label may name an enum constant when its subject type is unproven. */
export const UNPROVEN_JAVA_SWITCH_CASE_REASON = "Java switch case owner or constant is unproven";
/** An implicit receiver has multiple viable or unproven same-name member candidates. */
export const AMBIGUOUS_IMPLICIT_MEMBER_REASON = "No unique member through the implicit receiver";
/** A known receiver declares the name, but its members compete for the call or leave the target unproven. */
export const AMBIGUOUS_RECEIVER_MEMBER_REASON = "No unique receiver member";
/**
 * A known receiver declares the name, but none of its members accepts the call. The members hide the name from the
 * rest of the hierarchy, so the use is not a candidate for a hidden declaration (C++ `Derived::run` hiding
 * `Base::run`) and it is deliberately absent from the ambiguous reasons: reference coverage stays complete.
 */
export const INAPPLICABLE_RECEIVER_MEMBER_REASON = "No applicable receiver member";
/**
 * Several indexed PHP constants carry the spelling a read resolves to, and no `require` of the reading file tells them
 * apart. A PHP member policy reports the read as unproven for every constant, since imports do not bound visibility.
 */
export const AMBIGUOUS_PHP_CONSTANT_REASON = "Ambiguous PHP constant";
/**
 * A PHP class composes a trait that no indexed declaration names, and no indexed trait, class, or ancestor up to that
 * point names the member, so the unindexed trait may declare it. Reference coverage reports `unindexed_trait`.
 */
export const UNINDEXED_PHP_TRAIT_REASON = "A composed PHP trait is not indexed and may declare this member";
/**
 * A Kotlin lambda that may have an implicit receiver encloses the call, and that receiver's members are not indexed
 * (an external type, an unresolved callee, an overload set), so the receiver may declare the name before the enclosing type.
 */
export const UNPROVEN_KOTLIN_LAMBDA_RECEIVER_REASON = "Kotlin lambda receiver may declare this member";
/**
 * A receiver chain reached an expression whose resolution was still under way, such as a Go local whose declared type
 * its own name qualifies (`var bytes bytes.Buffer`). The chain proves no target, so the use may name any candidate.
 */
export const RECEIVER_CYCLE_REASON = "Receiver chain reaches an expression still being resolved";
/** A Ruby lambda parameter can shadow a local that the scope index otherwise selects. */
export const UNPROVEN_RUBY_LAMBDA_PARAMETER_REASON = "Ruby lambda parameter may shadow this local";
/** A Rust bare pattern may read an item or bind a new local. */
export const UNPROVEN_RUST_PATTERN_REASON = "Rust pattern may bind this name or refer to an item";
/**
 * A call of a method of `self` in a Ruby class or `class << self` body that no method of that `self` proves: the type's
 * same-named method is defined for another `self` or later. The Ruby member policy keeps a method the call may still
 * reach (a top-level method, one of a base class or mixin) unproven.
 */
export const UNPROVEN_RUBY_CLASS_BODY_METHOD_REASON = "No proven Ruby singleton method at this class-body call";
/** The same for a call in a method or block body: the type's same-named method is defined for another `self`. */
export const UNPROVEN_RUBY_SELF_METHOD_REASON = "No proven Ruby method of self at this call";

const AMBIGUOUS_RESOLUTION_REASONS: ReadonlySet<string> = new Set([
  AMBIGUOUS_STAR_IMPORT_REASON,
  AMBIGUOUS_CPP_OVERLOAD_REASON,
  AMBIGUOUS_SWIFT_OVERLOAD_REASON,
  AMBIGUOUS_PYTHON_FORWARD_ANNOTATION_REASON,
  AMBIGUOUS_CPP_USING_DECLARATION_REASON,
  AMBIGUOUS_CPP_USING_DIRECTIVE_REASON,
  UNPROVEN_CSHARP_ALIAS_MEMBER_REASON,
  AMBIGUOUS_IMPLICIT_MEMBER_REASON,
  AMBIGUOUS_RECEIVER_MEMBER_REASON,
  AMBIGUOUS_CSHARP_ALIAS_MEMBER_REASON,
  UNPROVEN_CSHARP_HEADER_PARAMETER_REASON,
  UNPROVEN_CSHARP_BINDER_REASON,
  UNPROVEN_CSHARP_MEMBER_DESIGNATOR_REASON,
  UNPROVEN_JAVA_RECORD_COMPONENT_REASON,
  UNPROVEN_JAVA_ANNOTATION_ELEMENT_REASON,
  UNPROVEN_JAVA_SWITCH_CASE_REASON,
  AMBIGUOUS_CSHARP_ATTRIBUTE_REASON,
  UNPROVEN_RUBY_LAMBDA_PARAMETER_REASON,
  UNPROVEN_RUST_PATTERN_REASON,
  UNPROVEN_KOTLIN_LAMBDA_RECEIVER_REASON,
  RECEIVER_CYCLE_REASON,
]);

export function isAmbiguousResolutionReason(reason: string | undefined): boolean {
  return reason !== undefined && AMBIGUOUS_RESOLUTION_REASONS.has(reason);
}
