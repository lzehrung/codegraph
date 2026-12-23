import { typescriptUnprovenPropertyKey } from "../../languages/definitions/typescript-properties.js";
import type { ReferenceHooks } from "../name-resolution-types.js";

export const typescriptReferenceHooks: ReferenceHooks = {
  callableVerification: "overloads",
  literalPropertyNameTypes: { string_fragment: true },
  unprovenPropertyKey: typescriptUnprovenPropertyKey,
};
