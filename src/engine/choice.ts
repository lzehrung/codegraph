/** `hasTrials` says whether the Rust engine also reads the languages that it only learns at the moment. */
export type EngineChoice = { isRust: boolean; isByHand: boolean; hasTrials: boolean };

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
  // Only tests and the judges of the answers set this. Nobody else should find a half of a language.
  return { isRust, isByHand: !!value, hasTrials: isRust && process.env.CODEGRAPH_RUST_PYTHON === "1" };
}

/** What names the engines of this process to stored state and to shared servers. */
export function engineName(): string {
  const { isRust, hasTrials } = engineChoice();
  if (!isRust) return "typescript";
  return hasTrials ? "rust+trials" : "rust";
}
