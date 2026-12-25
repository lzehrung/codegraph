import type { IdentifierValidation } from "../types.js";

const ECMASCRIPT_NAME_PATTERN = /^[$_\p{ID_Start}](?:[$_\p{ID_Continue}]|\u200c|\u200d)*$/u;

/** A component script block: its names may be written with `$`, but no new names are widened. */
export const SCRIPT_BLOCK_IDENTIFIER_VALIDATION: IdentifierValidation = { writtenPattern: ECMASCRIPT_NAME_PATTERN };

export const ECMASCRIPT_IDENTIFIER_VALIDATION: IdentifierValidation = {
  pattern: ECMASCRIPT_NAME_PATTERN,
  privatePrefix: "#",
  reservedPrivateNames: { "#constructor": true },
};
