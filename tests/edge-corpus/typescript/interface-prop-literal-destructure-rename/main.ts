import type { Line } from "./repo";
export function make(): Line { return { sku: "abc" }; } // @ref interface_prop_literal_destructure_rename @known-gap missing_interface_prop_literal_destructure_rename_ref observed=none
export function read(l: Line) {
  const { sku } = l;
  return l.sku + sku;
}
