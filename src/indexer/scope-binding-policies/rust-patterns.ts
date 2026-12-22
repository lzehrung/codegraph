import type { ScopePatternBinder } from "../scope-types.js";
import { rustPatternFacts } from "./rust-pattern-syntax.js";

export const bindRustPattern: ScopePatternBinder = (pattern) => {
  const facts = rustPatternFacts(pattern);
  if (!facts) return undefined;
  return (bind) => {
    if (!facts.bindings) return;
    for (const binding of facts.bindings) bind(binding.name, binding.alternatives, binding.incomplete);
  };
};
