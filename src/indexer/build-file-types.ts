import type { NativeBloomFilterPayload } from "../worker/native-bloom-types.js";
import type { PreparedFileContext, PreparedFileParseAttempt } from "./parse-context.js";
import type { PhpModuleImportNames } from "./php-module-facts-types.js";
import type { ModuleIndex } from "./types.js";

export type PreparedFileContextWithWorkerBloomFilter = PreparedFileContext & {
  workerBloomFilter?: NativeBloomFilterPayload;
  /** The parse that gave the names of a PHP file before imports resolve; the module builder reuses it. */
  projectFactsParse?: PreparedFileParseAttempt;
  /** PHP locals/exports extracted before imports resolve; the module builder finishes this same module. */
  phpModule?: ModuleIndex;
  /** Names computed during early project preparation, shared with the resolver reader. */
  phpModuleImportNames?: PhpModuleImportNames | null;
};
