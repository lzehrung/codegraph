import { vi, type MockInstance } from "vitest";
import * as detailed from "../../src/graphs/symbol-graph-detailed.js";

/** Counts the detailed symbol graph builds of a session. A spy left from an earlier count is removed first. */
export function spyOnDetailedGraphBuilds(): MockInstance<typeof detailed.buildSymbolGraphDetailed> {
  const build = detailed.buildSymbolGraphDetailed;
  if (vi.isMockFunction(build)) build.mockRestore();
  return vi.spyOn(detailed, "buildSymbolGraphDetailed");
}
