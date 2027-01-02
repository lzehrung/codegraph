type NormalizedExtensionMap = Readonly<Record<string, string>>;

/** The longest matching suffix in a normalized extension map. */
export function mappedLanguageIdForFile(
  filename: string,
  extensions: NormalizedExtensionMap | undefined,
): string | undefined {
  if (!extensions) return undefined;
  // path-identity: spelling -- This is a case-insensitive suffix check, not a path identity comparison.
  const lowerFilename = filename.toLowerCase();
  let longest = 0;
  let languageId: string | undefined;
  for (const extension of Object.keys(extensions)) {
    if (extension.length <= longest || !lowerFilename.endsWith(extension)) continue;
    longest = extension.length;
    languageId = extensions[extension];
  }
  return languageId;
}
