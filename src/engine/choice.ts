export type EngineChoice = { isRust: boolean; isByHand: boolean; key: string };

export function readsRustSources(): boolean {
  return process.env.CODEGRAPH_RUST_RUSTLANG === "1";
}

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
  const key = readsRustSources() ? "rust+rustlang" : "rust";
  return { isRust, isByHand: !!value, key: isRust ? key : "typescript" };
}
