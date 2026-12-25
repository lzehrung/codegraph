import { importActual } from "./actual"; // @goto importActual=importActual

export const registry = new Map<string, import("./shapes").Square[]>(); // @def registry=registry @coverage registry complete

export async function load() {
  const actual = await importActual<typeof import("./shapes")>("./shapes"); // @goto importActual=importActual @ref importActual
  actual.build(); // @goto not_found=build
  return registry; // @goto registry=registry @ref registry
}
