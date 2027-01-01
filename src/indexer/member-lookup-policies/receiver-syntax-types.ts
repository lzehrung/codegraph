import type { SyntaxNodeLike } from "../../languages/types.js";

export type ReceiverCallShape = Readonly<{
  nodeType: string;
}>;

/** Which bare names need implicit receiver lookup, and how a named miss hides imports. */
export type ImplicitReceiverRules = Readonly<{
  call?: ReceiverCallShape;
  references?: Readonly<Record<string, true>>;
  names?: "all";
  /** A use that also sees type declarations in lexical enclosing owners. */
  enclosingTypes?: (name: SyntaxNodeLike) => boolean;
}>;
