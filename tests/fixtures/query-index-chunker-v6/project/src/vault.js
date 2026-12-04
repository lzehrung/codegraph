export class Vault {
  /** Seals the quillMarker entry. */
  seal(entry) {
    return entry.trim();
  }

  open(entry) {
    return entry;
  }
}
