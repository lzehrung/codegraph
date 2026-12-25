import { describe } from "vitest";
import { isNativeTreeSitterAvailable } from "../src/native/tree-sitter-native.js";
import { registerMatrixSuite, registerScenarioSuite } from "./call-form-matrix/harness.js";
import { csharpCells } from "./call-form-matrix/languages/csharp.js";
import { csharpScenarios } from "./call-form-matrix/scenarios/csharp.js";

const suite = isNativeTreeSitterAvailable() ? describe : describe.skip;

suite("call-form matrix: C#", () => {
  registerMatrixSuite(csharpCells);
  registerScenarioSuite("csharp", csharpScenarios);
});
