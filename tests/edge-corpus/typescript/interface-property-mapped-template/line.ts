export interface Line {
  sku: string; // @def mapped_template_sku=sku @rename mapped_template_sku unsafe @known-gap wrong_interface_property_mapped_template_rename observed=safe
}
export function read(line: Line) { return line.sku; }
export type Getters = { [K in keyof Line as `get_${K}`]: () => Line[K] };
export const getters: Getters = { get_sku: () => "a" };
