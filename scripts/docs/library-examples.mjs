import { diffExample, programExample } from "./tour-examples.mjs";

const PAGE = "docs/library-api.md";

/**
 * Examples for `docs/library-api.md`: four complete programs on the sample project, each run exactly as the page shows
 * it. The impact program needs a change to read, so it runs in the working-tree state that adds a parameter to the
 * price helper.
 */
export function libraryExamples({ tour }) {
  const program = (id, file, state = "pristine") => programExample(tour, { id, page: PAGE, file, state });
  return [
    program("library-references-output", "library-references.mts"),
    program("library-session-output", "library-session.mts"),
    diffExample(tour, { id: "library-impact-diff", page: PAGE, state: "signature" }),
    program("library-impact-output", "library-impact.mts", "signature"),
    program("library-chunks-output", "library-chunks.mts"),
  ];
}
