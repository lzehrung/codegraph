import { keepLines } from "./doc-examples-format.mjs";
import { commandExample } from "./tour-examples.mjs";

const PAGE = "docs/installation.md";

/**
 * Examples for `docs/installation.md`, run in the sample project as a reader's first commands after an install: the
 * quick help that bare `codegraph` prints and a preview of the setup that `codegraph install` would write. The home
 * folder of the example run is its scratch folder, so the preview names no real settings files.
 */
export function installExamples({ tour }) {
  const example = (id, ...steps) => commandExample(tour, { id, page: PAGE, state: "pristine", steps });
  return [
    example("install-help", { args: [] }),
    example("install-preview", {
      args: ["install", "--all", "--dry-run"],
      shape: (raw) => keepLines(raw, (line) => /^(?:Previewed |claude: )/u.test(line)),
    }),
  ];
}
