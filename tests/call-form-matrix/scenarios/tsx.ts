/**
 * TSX scope and safety scenarios (see `../types.ts`): the TypeScript programs in `.tsx` files,
 * which parse with another grammar, plus JSX forms where TSX writes them differently.
 */
import type { LanguageScenarios, ScenarioCell } from "../types.js";
import { tsScenarios } from "./ts.js";

function asTsx(cell: ScenarioCell | string): ScenarioCell | string {
  if (typeof cell === "string") return cell;
  const files = Object.entries(cell.files).map(([file, source]) => [file.replace(/\.ts$/, ".tsx"), source]);
  return { ...cell, files: Object.fromEntries(files) };
}

const derived = Object.fromEntries(Object.entries(tsScenarios).map(([row, cell]) => [row, asTsx(cell)]));

export const tsxScenarios: LanguageScenarios = {
  ...(derived as LanguageScenarios),
  "header-bindings": {
    proof: "compiled",
    files: {
      "view.tsx": `declare global {
  namespace JSX {
    interface IntrinsicElements {
      ul: { children?: unknown };
      li: { key?: string };
    }
  }
}
declare const React: { createElement(...args: unknown[]): unknown };
const @[outer]item = "outer";
export function List({ values }: { values: string[] }) {
  return (
    <ul>
      {values.map((@[a]item) => (
        <li key={@[ua]item}>{@[ua2]item}</li>
      ))}
      {values.map((@[b]item) => (
        <li key={@[ub]item}>{@[ub2]item}</li>
      ))}
      {@[after]item}
    </ul>
  );
}
`,
    },
    uses: { ua: "a", ua2: "a", ub: "b", ub2: "b", after: "outer" },
    refs: { outer: ["after"], a: ["ua", "ua2"], b: ["ub", "ub2"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua", "ua2"] },
    ],
  },
  "unread-text": {
    proof: "compiled",
    files: {
      "view.tsx": `declare global {
  namespace JSX {
    interface IntrinsicElements {
      button: { onClick?: () => void; children?: unknown };
    }
  }
}
declare const React: { createElement(...args: unknown[]): unknown };
const actions = {
  @[fn]save() {
    return "saved";
  },
};
export function Toolbar() {
  const kind = "@[s]save" as const;
  return <button onClick={() => actions[kind]()}>{actions.@[u]save()}</button>;
}
`,
    },
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["s"] } },
    renames: [{ of: "fn", to: "persist", unsafe: true, edits: ["fn", "u", "s"] }],
  },
};
