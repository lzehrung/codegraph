import type { SyntaxNodeLike } from "../../languages/types.js";

export type ReceiverCallShape = Readonly<{
  nodeType: string;
  calleeField?: string;
  calleeNamedIndex?: number;
  receiverField?: string;
}>;

/** Finite call/reference syntax read once before member-use classification. */
export type MemberUseSyntax = Readonly<{
  callMemberType?: string;
  /** A same-named method cannot hide an inherited field at a value read. */
  separateMethodNames?: true;
  parentCall?: ReceiverCallShape;
  callReferenceTypes?: Readonly<Record<string, true>>;
  openReferenceTypes?: Readonly<Record<string, true>>;
  openSeparator?: string;
}>;

/** Which bare names need implicit receiver lookup, and how a named miss hides imports. */
export type ImplicitReceiverRules = Readonly<{
  call?: ReceiverCallShape;
  references?: Readonly<Record<string, true>>;
  names?: "all";
  memberRoot?: (name: SyntaxNodeLike) => boolean;
  /** A use that also sees type declarations in lexical enclosing owners. */
  enclosingTypes?: (name: SyntaxNodeLike) => boolean;
  staticContext?: boolean;
  namedMissHidesImports?: boolean;
  staticMissChecksInstance?: boolean;
}>;
