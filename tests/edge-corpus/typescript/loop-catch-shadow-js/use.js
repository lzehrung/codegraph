import { helper } from "./lib.js";
const fns = [() => 1];
const registry = {};

// @not-ref-block helper
export function shadowed() {
  try {
    fns[0]();
  } catch (helper) { // @def caught=helper
    helper(); // @goto caught
  }
  for (const helper of fns) { // @def item=helper
    helper(); // @goto item
  }
  for (const helper in registry) { // @def key=helper
    helper(); // @goto key
  }
}

export function plain() {
  return helper(); // @goto helper
}
