import type { SyntaxNodeLike } from "../languages/types.js";

/** Optional source prefilter and syntax-site narrowing for a verified name scan. */
export type ParameterReferenceScanFilter = {
  includes(node: SyntaxNodeLike): boolean;
  unproven?(node: SyntaxNodeLike, reason: string | undefined): boolean;
};
