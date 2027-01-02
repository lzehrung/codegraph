import type { CallableIdentityPolicy } from "../callable-identity-policy-types.js";
import { swiftCallableIdentityPolicy } from "./swift-index.js";

const NO_POLICY: CallableIdentityPolicy = {};
const POLICIES: Readonly<Record<string, CallableIdentityPolicy>> = {
  swift: swiftCallableIdentityPolicy,
};

export function callableIdentityPolicyFor(languageId: string): CallableIdentityPolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}
