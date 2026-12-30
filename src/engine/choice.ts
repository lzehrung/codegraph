export type EngineChoice = { isRust: boolean; isByHand: boolean };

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
  return { isRust: value !== "typescript", isByHand: !!value };
}
