import type { Line } from "./line";

export class Plain {
  sku = "a"; // @def plain_sku=sku @rename plain_sku unsafe @known-gap wrong_class_assigned_to_interface_rename observed=safe
}

export const line: Line = new Plain();
