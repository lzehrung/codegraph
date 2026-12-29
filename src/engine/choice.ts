export type EngineChoice = { isRust: boolean; isByHand: boolean; trial: string | undefined };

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
  const trial = isRust && process.env.CODEGRAPH_RUST_JAVA === "1" ? "java" : undefined;
  return { isRust, isByHand: !!value, trial };
}

/** Caches and shared servers cannot be exchanged between trials. */
export function engineName(): string {
  const { isRust, trial } = engineChoice();
  if (!isRust) return "typescript";
  return trial ? `rust+${trial}` : "rust";
}
