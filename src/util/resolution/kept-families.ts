/**
 * What `engine/families.ts` has read of a project, by its root and language family. Only weakly held: a loop over the
 * files of a project reads it once, and a process that asks a single time does not keep it.
 */
export const keptFamilies = new Map<string, WeakRef<object>>();
