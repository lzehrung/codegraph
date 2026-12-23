import type { SyntaxNodeLike } from "../languages/types.js";

/** Optional source prefilter and syntax-site narrowing for a verified name scan. */
export type ParameterReferenceScanFilter = {
  mayContain?(source: string, name: string, callName?: string): boolean;
  includes(node: SyntaxNodeLike): boolean;
  unprobeableNameMarker?: string;
  unproven?(node: SyntaxNodeLike, reason: string | undefined): boolean;
};
