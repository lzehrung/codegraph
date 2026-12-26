import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { tsCells } from "./call-form-matrix/languages/ts.js";
import { tsScenarios } from "./call-form-matrix/scenarios/ts.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: TypeScript", () => {
  registerMatrixSuite(tsCells);
  registerScenarioSuite("ts", tsScenarios);
});
