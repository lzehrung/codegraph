import type { SyntaxNodeLike } from "../../languages/types.js";

/** Which bare names need implicit receiver lookup. */
export type ImplicitReceiverRules = Readonly<{
  names?: "all";
  /** A use that also sees type declarations in lexical enclosing owners. */
  enclosingTypes?: (name: SyntaxNodeLike) => boolean;
}>;
