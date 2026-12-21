import { helper } from "./lib";
declare const fns: Array<() => number>;
declare const items: Array<{ helper: () => number }>;
declare const registry: object;

// @not-ref-block helper
export function shadowed(): void {
  try {
    fns[0]!();
  } catch (helper) { // @def caught=helper
    helper(); // @goto caught
  }
  for (const helper of fns) { // @def item=helper
    helper(); // @goto item
  }
  for (const { helper } of items) { // @def picked=helper
    helper(); // @goto picked
  }
  for (const helper in registry) { // @def key=helper
    helper(); // @goto key
  }
}

export function plain(): number {
  return helper(); // @goto helper @ref helper
}
