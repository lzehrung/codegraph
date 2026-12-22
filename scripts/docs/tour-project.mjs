import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeExample } from "./doc-examples-lib.mjs";
import { copyCommittedFixture, copyCommittedTree, runExampleGit, spawnExampleNode } from "./doc-examples-runtime.mjs";

/** The committed sample project that every documentation page shares: a small order service. */
export const TOUR_FIXTURE = "tests/fixtures/doc-tour";

const PRICING_SIGNATURE = {
  file: "src/pricing.ts",
  from: "priceWithTax(net: number, rate: number): number {\n  return Math.round(net * (1 + rate) * 100) / 100;",
  to: "priceWithTax(net: number, rate: number, discount: number): number {\n  return Math.round((net - discount) * (1 + rate) * 100) / 100;",
};
const SERVICE_CALL = {
  file: "src/order-service.ts",
  from: "priceWithTax(net, TAX_RATE)",
  to: "priceWithTax(net, TAX_RATE, 0)",
};
const INVOICE_CALL = {
  file: "src/invoice.ts",
  from: "priceWithTax(line.unitPrice * line.quantity, TAX_RATE)",
  to: "priceWithTax(line.unitPrice * line.quantity, TAX_RATE, 0)",
};

/**
 * Working-tree states of the sample project, each a list of exact text replacements on the committed files.
 * `signature` adds a required `discount` parameter to the price helper and updates no caller; the others update the
 * order service, then the invoice, as a person would while fixing the callers one by one.
 */
export const TOUR_STATES = {
  pristine: [],
  // The same files as `pristine`, in a copy that a program may edit while other examples read `pristine`.
  "session-edit": [],
  signature: [PRICING_SIGNATURE],
  "service-updated": [PRICING_SIGNATURE, SERVICE_CALL],
  done: [PRICING_SIGNATURE, SERVICE_CALL, INVOICE_CALL],
};

/**
 * Single edits that a cache example applies between runs. `comment` changes one file and nothing it exports;
 * `rename` renames an exported function and leaves its callers as they are.
 */
export const TOUR_EDITS = {
  comment: {
    file: "src/pricing.ts",
    from: "export const TAX_RATE = 0.2;",
    to: "export const TAX_RATE = 0.2; // standard rate",
  },
  rename: { file: "src/pricing.ts", from: "export function priceWithTax", to: "export function priceGross" },
};

const COMMIT_ENVIRONMENT = {
  GIT_AUTHOR_NAME: "Tour Author",
  GIT_AUTHOR_EMAIL: "tour@example.invalid",
  GIT_COMMITTER_NAME: "Tour Author",
  GIT_COMMITTER_EMAIL: "tour@example.invalid",
  GIT_AUTHOR_DATE: "2024-01-02T03:04:05Z",
  GIT_COMMITTER_DATE: "2024-01-02T03:04:05Z",
};

function replaceOnce(directory, { file, from, to }) {
  const target = path.join(directory, ...file.split("/"));
  const text = fs.readFileSync(target, "utf8");
  if (text.split(from).length !== 2) throw new Error(`Expected exactly one match for a tour edit in ${file}.`);
  fs.writeFileSync(
    target,
    text.replace(from, () => to),
  );
}

/** Returns a function that runs a task as soon as fewer than `limit` tasks are in flight. */
export function createPool(limit) {
  let active = 0;
  const waiting = [];
  const release = () => {
    active -= 1;
    waiting.shift()?.();
  };
  return async (task) => {
    if (active >= limit) {
      const { promise, resolve } = Promise.withResolvers();
      waiting.push(resolve);
      await promise;
    }
    active += 1;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/**
 * Prepares scratch copies of the committed sample project and runs the built CLI in them with the example
 * environment. Every copy is a Git repository whose only commit is the pristine fixture; a state then edits the
 * working tree, so `review`, `impact`, and `affected` have a change to read. Results are memoized per state and command.
 */
export function createTour({ root, scratch, concurrency = 4 }) {
  const cli = path.join(root, "dist", "cli.js");
  const pool = createPool(concurrency);
  const states = new Map();
  const commands = new Map();
  let base;

  const createBase = () => {
    const directory = path.join(scratch, "tour-base", "doc-tour");
    copyCommittedTree(root, scratch, TOUR_FIXTURE, directory);
    const git = (...args) => runExampleGit(args, directory, scratch, COMMIT_ENVIRONMENT);
    git("init", "-q", "-b", "main");
    // Keep the index cache out of the working tree status without touching a tracked file.
    fs.appendFileSync(path.join(directory, ".git", "info", "exclude"), ".codegraph/\n");
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "Add the order service");
    return directory;
  };

  function state(name) {
    if (!Object.hasOwn(TOUR_STATES, name)) throw new Error(`Unknown tour state ${name}.`);
    if (!states.has(name)) {
      base ??= createBase();
      const directory = path.join(scratch, `tour-${name}`, "doc-tour");
      fs.cpSync(base, directory, { recursive: true });
      for (const edit of TOUR_STATES[name]) replaceOnce(directory, edit);
      states.set(name, directory);
    }
    return states.get(name);
  }

  /** Runs one CLI command in a tour state and returns its raw stdout. */
  function run(name, args, { statuses = [0] } = {}) {
    const key = `${name}\0${JSON.stringify(args)}`;
    if (!commands.has(key)) {
      const directory = state(name);
      const result = pool(async () => {
        const { status, stdout } = await spawnExampleNode([cli, ...args], scratch, { cwd: directory });
        if (!statuses.includes(status)) throw new Error(`The ${args[0]} command ended with status ${status}.`);
        return stdout;
      });
      // A failure is reported where the example awaits this result; do not let it escape as unhandled.
      result.catch(() => {});
      commands.set(key, result);
    }
    return commands.get(key);
  }

  /** Makes a private copy of the committed project (a Git repository with one commit) that a task may change freely. */
  function copy(name) {
    base ??= createBase();
    const directory = path.join(scratch, `tour-copy-${name}`, "doc-tour");
    fs.cpSync(base, directory, { recursive: true });
    return directory;
  }

  /** Runs `task` when a slot is free, with the other tour commands, and resolves with its result. */
  function pooled(task) {
    const result = pool(task);
    result.catch(() => {});
    return result;
  }

  /**
   * Runs steps one after another in a private copy of the pristine project, because a disk cache keeps its state
   * between runs. A step is `{ args }` (a CLI command, resolving with its stdout), `{ args, read }` (the command, then
   * the text of the project file `read` that it wrote), or `{ edit }` (a named edit of `TOUR_EDITS`). Resolves with the
   * output of every step, with the scratch location removed; an edit gives an empty string.
   */
  function sequence(name, steps) {
    const key = `sequence\0${name}`;
    if (!commands.has(key)) {
      const result = pool(async () => {
        base ??= createBase();
        const directory = path.join(scratch, `tour-sequence-${name}`, "doc-tour");
        fs.cpSync(base, directory, { recursive: true });
        const outputs = [];
        for (const step of steps) {
          if (step.edit) {
            replaceOnce(directory, TOUR_EDITS[step.edit]);
            outputs.push("");
            continue;
          }
          const { status, stdout } = await spawnExampleNode([cli, ...step.args], scratch, { cwd: directory });
          if (status !== 0) throw new Error(`The ${step.args[0]} command ended with status ${status}.`);
          const text = step.read ? fs.readFileSync(path.join(directory, step.read), "utf8") : stdout;
          outputs.push(normalizeExample(text, { projectRoot: directory, tempRoot: scratch }));
        }
        return outputs;
      });
      result.catch(() => {});
      commands.set(key, result);
    }
    return commands.get(key);
  }

  /**
   * Starts a real MCP server in a tour state, makes the `[tool, arguments]` calls over HTTP in order, and resolves
   * with `{ name, arguments, text }` per call: `text` is the JSON string the server returned.
   */
  function mcp(name, calls) {
    const key = `mcp\0${name}\0${JSON.stringify(calls)}`;
    if (!commands.has(key)) {
      const directory = state(name);
      const session = path.join(root, "scripts", "docs", "mcp-session.mjs");
      const result = pool(async () => {
        const args = [session, cli, directory, JSON.stringify(calls)];
        const { status, stdout } = await spawnExampleNode(args, scratch, { cwd: directory });
        if (status !== 0) throw new Error(`The MCP session ended with status ${status}.`);
        return JSON.parse(stdout);
      });
      result.catch(() => {});
      commands.set(key, result);
    }
    return commands.get(key);
  }

  /**
   * Runs a committed documentation program (a `.mts` file under `tests/fixtures/doc-programs`) with Node in a tour
   * state, as a reader would run it in the project root, and resolves with its stdout. The program imports the
   * published package names, which a module hook maps to this checkout's built packages.
   */
  function program(name, file) {
    const key = `program\0${name}\0${file}`;
    if (!commands.has(key)) {
      const directory = state(name);
      const source = copyCommittedFixture(root, scratch, `tests/fixtures/doc-programs/${file}`);
      const register = path.join(root, "scripts", "docs", "program-register.mjs");
      const result = pool(async () => {
        const { status, stdout } = await spawnExampleNode(
          ["--experimental-strip-types", "--import", pathToFileURL(register).href, source],
          scratch,
          {
            cwd: directory,
            variables: { CODEGRAPH_DOC_ROOT: root },
          },
        );
        if (status !== 0) throw new Error(`The ${file} program ended with status ${status}.`);
        return stdout;
      });
      result.catch(() => {});
      commands.set(key, result);
    }
    return commands.get(key);
  }

  /** Removes the scratch location from shaped output: project files become project-relative paths. */
  function clean(name, text) {
    return normalizeExample(text, { projectRoot: state(name), tempRoot: scratch });
  }

  /** Returns the working-tree diff of a state (or of `paths` only) against the pristine commit, without id headers. */
  function diff(name, paths = []) {
    const args = ["diff", "--no-color", "--no-ext-diff", "-U1", ...(paths.length ? ["--", ...paths] : [])];
    const text = runExampleGit(args, state(name), scratch);
    const lines = text.split("\n").filter((line) => !line.startsWith("diff --git ") && !line.startsWith("index "));
    return clean(name, lines.join("\n"));
  }

  return { state, run, sequence, copy, pooled, mcp, program, clean, diff };
}
