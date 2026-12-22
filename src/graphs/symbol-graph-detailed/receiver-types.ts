import type { CallableArity } from "../../languages/callable-arity.js";
import type { SyntaxNodeLike } from "../../languages/types.js";

export type ReceiverMemberScope = "any" | "instance" | "static";

/** One target of a local initializer or assignment whose value is a call. */
export type CallResultBinding = {
  callee: SyntaxNodeLike;
  target: SyntaxNodeLike;
  position: number;
  count: number;
  assignment?: true;
};

/** The original binding and any later writes that must prove the same callee and result slot. */
export type CallResultEvidence = {
  binding: CallResultBinding;
  previous?: CallResultEvidence;
  /** The local's own written type must agree with a call assigned to it. */
  declared?: { name: SyntaxNodeLike; type: SyntaxNodeLike };
};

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
  | { kind: "declared-return"; result: CallResultEvidence; memberScope: ReceiverMemberScope }
  | {
      kind: "named-type";
      proof: "constructor" | "declared-type" | "static-type";
      typeName: string;
      /** Syntax proving the type, including imported qualified types. */
      typeNode: SyntaxNodeLike;
      memberScope: ReceiverMemberScope;
    };
