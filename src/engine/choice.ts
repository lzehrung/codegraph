export type EngineChoice = {
  isRust: boolean;
  isByHand: boolean;
  /** The language families on trial. */
  trials: ReadonlySet<string>;
  /** Tells stored state and shared servers apart. */
  name: string;
};

/** Families whose rules in the Rust engine are not finished. Only tests and the answer checkers ask for them. */
const TRIALS: Readonly<Record<string, string>> = {
  cfamily: "CODEGRAPH_RUST_CPP",
  ruby: "CODEGRAPH_RUST_RUBY",
  terraform: "CODEGRAPH_RUST_TERRAFORM",
  sql: "CODEGRAPH_RUST_SQL",
  zig: "CODEGRAPH_RUST_ZIG",
  swift: "CODEGRAPH_RUST_SWIFT",
};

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
  const trials = Object.keys(TRIALS).filter((family) => isRust && process.env[TRIALS[family]!] === "1");
  return {
    isRust,
    isByHand: !!value,
    trials: new Set(trials),
    name: isRust ? ["rust", ...trials].join("+") : "typescript",
  };
}
