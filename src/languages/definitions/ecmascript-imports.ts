import type { IdentifierValidation } from "../types.js";

const ECMASCRIPT_NAME_PATTERN = /^[$_\p{ID_Start}](?:[$_\p{ID_Continue}]|\u200c|\u200d)*$/u;

export const ECMASCRIPT_IDENTIFIER_VALIDATION: IdentifierValidation = {
  pattern: ECMASCRIPT_NAME_PATTERN,
  privatePrefix: "#",
  reservedPrivateNames: { "#constructor": true },
  reservedNames:
    /^(?:arguments|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|eval|export|extends|false|finally|for|function|if|implements|import|in|instanceof|interface|let|new|null|package|private|protected|public|return|static|super|switch|this|throw|true|try|typeof|undefined|var|void|while|with|yield)$/,
  fixedNames: /^(?:\.(?:constructor|prototype|then|toJSON|toString|valueOf)|IntrinsicElements)$/,
};

/** A component script block: its names may be written with `$`, but no new names are widened. */
export const SCRIPT_BLOCK_IDENTIFIER_VALIDATION: IdentifierValidation = {
  writtenPattern: ECMASCRIPT_NAME_PATTERN,
  reservedNames: ECMASCRIPT_IDENTIFIER_VALIDATION.reservedNames!,
  fixedNames: ECMASCRIPT_IDENTIFIER_VALIDATION.fixedNames!,
};
