import { vi, type Mock } from "vitest";
import * as reuse from "../../src/graphs/detailed-graph-reuse.js";
import * as detailed from "../../src/graphs/symbol-graph-detailed.js";

/**
 * Counts the detailed symbol graph builds a session runs: a full `buildSymbolGraphDetailed` and a build that reuses the
 * session's kept file units (`buildDetailedGraphWithReuse`) count once each. The returned mock's `mockRestore` and
 * `vi.restoreAllMocks` remove both spies; a spy left from an earlier count is removed before counting again.
 */
export function spyOnDetailedGraphBuilds(): Mock {
  for (const build of [detailed.buildSymbolGraphDetailed, reuse.buildDetailedGraphWithReuse]) {
    if (vi.isMockFunction(build)) build.mockRestore();
  }
  const builds = vi.fn();
  const buildFull = detailed.buildSymbolGraphDetailed;
  const fullSpy = vi.spyOn(detailed, "buildSymbolGraphDetailed").mockImplementation((...args) => {
    builds();
    return buildFull(...args);
  });
  const buildReusing = reuse.buildDetailedGraphWithReuse;
  const reusingSpy = vi.spyOn(reuse, "buildDetailedGraphWithReuse").mockImplementation((...args) => {
    builds();
    return buildReusing(...args);
  });
  const restoreCount = builds.mockRestore.bind(builds);
  builds.mockRestore = () => {
    fullSpy.mockRestore();
    reusingSpy.mockRestore();
    restoreCount();
  };
  return builds;
}
