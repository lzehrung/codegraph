import { normalizeKotlinIdentifier } from "../../util/identifiers.js";
import { kotlinExtensionReceiverType } from "../../languages/kotlin-graph.js";
import { jvmFilesWithUnboundImportOf, jvmUseBoundByOtherImport } from "../jvm-unbound-imports.js";
import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";

export const javaReferenceHooks: ReferenceHooks = {
  candidateName: normalizeKotlinIdentifier,
  unboundImportFiles: jvmFilesWithUnboundImportOf,
  useBoundByOtherImport: jvmUseBoundByOtherImport,
};

export const kotlinReferenceHooks: ReferenceHooks = {
  candidateName: normalizeKotlinIdentifier,
  unprobeableNameScan: "always",
  callableVerification: "binding-collisions",
  extensionDeclaration: { receiverType: kotlinExtensionReceiverType, wrapperType: "variable_declaration" },
  unboundImportFiles: jvmFilesWithUnboundImportOf,
  useBoundByOtherImport: jvmUseBoundByOtherImport,
};

export const kotlinGraphImportHooks: ImportNameHooks = { aliasKey: normalizeKotlinIdentifier };

/** A Java star import of a Kotlin package exposes Kotlin-spelled names. */
export const javaGraphImportHooks: ImportNameHooks = { starNamesUseTargetSpelling: true };
