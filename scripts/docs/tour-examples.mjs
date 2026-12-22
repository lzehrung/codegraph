import fs from "node:fs";
import path from "node:path";
import { transcript } from "./doc-examples-format.mjs";

/**
 * Builders for documentation examples that run on the shared sample project (`tests/fixtures/doc-tour`). Each builder
 * starts its commands as soon as it is called, so the commands of a whole page run together while earlier examples
 * are still being collected.
 */

/**
 * A console transcript of CLI commands in one tour state. Each step is `{ args, shape }`: the command arguments and an
 * optional function that trims the raw stdout (it may return a `...` marked excerpt). The block shows what ran.
 */
export function commandExample(tour, { id, page, state, steps }) {
  const results = steps.map(({ args }) => tour.run(state, args));
  return {
    id,
    page,
    language: "console",
    async run() {
      const outputs = await Promise.all(results);
      // Clean first: line breaks and widths of the shaped output depend on the paths that stay.
      const shown = steps.map(({ args, shape = (text) => text }, index) => ({
        args,
        output: shape(tour.clean(state, outputs[index])),
      }));
      return transcript(...shown);
    },
  };
}

/** The unchanged text of tour files, each introduced by a comment with its project-relative path. */
export function sourceExample(tour, { id, page, language, files }) {
  return {
    id,
    page,
    language,
    run() {
      const directory = tour.state("pristine");
      const parts = files.map((file) => {
        const text = fs.readFileSync(path.join(directory, ...file.split("/")), "utf8").trimEnd();
        return `// ${file}\n${text}`;
      });
      return Promise.resolve(parts.join("\n\n"));
    },
  };
}

/** The working-tree diff of a tour state against the committed project. */
export function diffExample(tour, { id, page, state }) {
  return { id, page, language: "diff", run: () => Promise.resolve(tour.diff(state)) };
}

/**
 * The output of a committed documentation program (`tests/fixtures/doc-programs/<file>`): what `node <file>` printed
 * when it ran in a tour state. The page shows the program as a `ts` fence that a test compares with the file, because
 * the package name in its imports is not allowed in generated text. `shape` may trim the printed output.
 */
export function programExample(tour, { id, page, state = "pristine", file, shape = (text) => text }) {
  const output = tour.program(state, file);
  return {
    id,
    page,
    language: "console",
    async run() {
      return `$ node ${file}\n${shape(tour.clean(state, await output)).trimEnd()}`;
    },
  };
}
