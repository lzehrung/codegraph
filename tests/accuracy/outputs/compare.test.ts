import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compareOutputs } from "../../../scripts/accuracy/outputs/compare.mjs";
import { readsRustSources } from "../../../src/engine/choice.js";

type Delta = { digest: string; removed: number; added: number };
type Reviewed = Record<string, { reason: string; before?: string; after?: string }>;

const routes = {
  csharp: ["csharp", "rust"],
  go: ["go", "rust"],
  rust: ["rust", readsRustSources() ? "rust" : "typescript"],
  typescript: ["js", "rust"],
} as const;

it.each(["csharp", "go", "rust", "typescript"] as const)(
  "compares reviewed %s outputs before and after an edit",
  async (project) => {
    const dist = fileURLToPath(new URL("../../../dist/", import.meta.url));
    const root = fileURLToPath(new URL(`./cases/${project}/`, import.meta.url));
    const plan = JSON.parse(fs.readFileSync(new URL(`./${project}-plan.json`, import.meta.url), "utf8"));
    const [family, rustModeOwner] = routes[project];
    const reviewed: Reviewed =
      rustModeOwner === "rust"
        ? JSON.parse(fs.readFileSync(new URL(`./${project}-reviewed.json`, import.meta.url), "utf8"))
        : {};
    const output = await compareOutputs(root, plan, { dist, engine: "typescript" }, { dist, engine: "rust" });
    expect(output.warm).toEqual([{}, {}]);
    expect(output.disk).toEqual([{}, {}]);
    expect(output.engines.map((route) => route[family]?.engine)).toEqual(["typescript", rustModeOwner]);
    for (const phase of ["before", "after"] as const) {
      const actual: Record<string, Delta> = output[phase];
      expect(Object.keys(actual)).toEqual(Object.keys(reviewed).filter((key) => reviewed[key][phase]));
      for (const [key, delta] of Object.entries(actual)) {
        const review = reviewed[key];
        expect(review.reason.trim(), key).not.toBe("");
        expect(delta.digest, `${key}: ${review.reason}`).toBe(review[phase]);
      }
    }
  },
  20_000,
);
