/** `trials` are the languages that somebody lets the Rust engine read although it only learns them at the moment. */
export type EngineChoice = { isRust: boolean; isByHand: boolean; trials: readonly string[] };

/** Only tests and the judges of the answers set these. Nobody else should find a half of a language. */
const TRIALS = { CODEGRAPH_RUST_PYTHON: "python", CODEGRAPH_RUST_CSHARP: "csharp" };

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
  const asked = Object.entries(TRIALS).filter(([variable]) => isRust && process.env[variable] === "1");
  return { isRust, isByHand: !!value, trials: asked.map(([, language]) => language) };
}

/** What names the engines of this process to stored state and to shared servers. */
export function engineName(): string {
  const { isRust, trials } = engineChoice();
  if (!isRust) return "typescript";
  return ["rust", ...trials].join("+");
}
