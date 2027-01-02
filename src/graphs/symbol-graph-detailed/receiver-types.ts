import type { CallableArity } from "../../languages/callable-arity.js";
import type { SyntaxNodeLike } from "../../languages/types.js";

export type ReceiverMemberScope = "any" | "instance" | "static";

/** Receiver lookup sees the property even when its ability to accept a call is not proven. */
export type ReceiverProperty = Readonly<{
  ownerId: string;
  invocationArity: CallableArity | null | undefined;
}>;

export type ReceiverBinding =
  | { kind: "own-type"; memberScope: ReceiverMemberScope }
  | { kind: "supertype"; memberScope: ReceiverMemberScope }
  | { kind: "module-import"; receiver: SyntaxNodeLike }
  | { kind: "unknown"; receiver: SyntaxNodeLike; shadowedTypeEvidence?: true }
  | {
      kind: "named-type";
      proof: "constructor" | "declared-type" | "static-type";
      typeName: string;
      /** Syntax proving the type, including imported qualified types. */
      typeNode: SyntaxNodeLike;
      memberScope: ReceiverMemberScope;
    };
