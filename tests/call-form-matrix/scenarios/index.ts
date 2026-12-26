/** Every language's scope and safety table, for the report and the cross-language checks. */
import type { Language, LanguageScenarios } from "../types.js";
import { cScenarios } from "./c.js";
import { cppScenarios } from "./cpp.js";
import { csharpScenarios } from "./csharp.js";
import { goScenarios } from "./go.js";
import { javaScenarios } from "./java.js";
import { jsScenarios } from "./js.js";
import { kotlinScenarios } from "./kotlin.js";
import { phpScenarios } from "./php.js";
import { pythonScenarios } from "./python.js";
import { rubyScenarios } from "./ruby.js";
import { rustScenarios } from "./rust.js";
import { swiftScenarios } from "./swift.js";
import { tsScenarios } from "./ts.js";
import { tsxScenarios } from "./tsx.js";
import { zigScenarios } from "./zig.js";

export const SCENARIOS: Readonly<Record<Language, LanguageScenarios>> = {
  ts: tsScenarios,
  tsx: tsxScenarios,
  js: jsScenarios,
  python: pythonScenarios,
  php: phpScenarios,
  go: goScenarios,
  java: javaScenarios,
  c: cScenarios,
  cpp: cppScenarios,
  csharp: csharpScenarios,
  kotlin: kotlinScenarios,
  ruby: rubyScenarios,
  rust: rustScenarios,
  swift: swiftScenarios,
  zig: zigScenarios,
};
