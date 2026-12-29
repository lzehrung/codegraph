export type EngineChoice = { isRust: boolean; isByHand: boolean; trials: readonly string[] };

/**
 * Which engine builds want, and whether somebody has set that by hand. `CODEGRAPH_ENGINE` is read only here. An addon without
 * the Rust engine leaves every file to the TypeScript engine, so stored state and shared servers are told apart by this
 * choice and by the addon. Neither may load the addon only to ask what it has.
 */
export function engineChoice(): EngineChoice {
  const value = process.env.CODEGRAPH_ENGINE?.trim();
  if (value && value !== "rust" && value !== "typescript") {
    throw new Error(`CODEGRAPH_ENGINE must be "rust" or "typescript". Received: "${value}"`);
  }
  const isRust = value !== "typescript";
  // Only tests and the judge opt in to languages that do not yet answer every question.
  const trials: string[] = [];
  if (isRust && process.env.CODEGRAPH_RUST_JAVA === "1") trials.push("java");
  if (isRust && process.env.CODEGRAPH_RUST_KOTLIN === "1") trials.push("kotlin");
  return { isRust, isByHand: !!value, trials };
}

/** Caches and shared servers cannot be exchanged between trials. */
export function engineName(): string {
  const { isRust, trials } = engineChoice();
  if (!isRust) return "typescript";
  return trials.length ? `rust+${trials.join("+")}` : "rust";
}
