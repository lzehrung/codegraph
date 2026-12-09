/** A row of the memory cache, tagged with its normalized project root and its file. */
export type MemoryCacheRow = { readonly root: string; readonly file: string };

/**
 * A bounded least-recently-used row cache, grouped by project root.
 *
 * Each root owns a bucket of its rows, so one root's rows never depend on how another root's spelling
 * is framed, and listing or clearing a root touches only that root. One recency order spans all roots,
 * so the capacity is shared and eviction removes the globally oldest row.
 * Within a bucket, rows keep the same relative order as in the global recency order.
 */
export class RootBucketedLru<V extends MemoryCacheRow> {
  private readonly buckets = new Map<string, Map<string, V>>();
  private readonly order = new Set<V>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.order.size;
  }

  /** The number of roots that hold a bucket. A root with no row holds none. */
  get rootCount(): number {
    return this.buckets.size;
  }

  /** The row, without changing its recency. */
  peek(root: string, file: string): V | undefined {
    return this.buckets.get(root)?.get(file);
  }

  /** Mark the row as the most recently used. */
  touch(row: V): void {
    this.order.delete(row);
    this.order.add(row);
    const bucket = this.buckets.get(row.root);
    if (!bucket) return;
    bucket.delete(row.file);
    bucket.set(row.file, row);
  }

  /** The row that the next insertion of a new file evicts when the cache is full. */
  oldest(): V | undefined {
    return this.order.values().next().value;
  }

  /**
   * Store the row as the most recently used, replacing any row for the same root and file.
   * Returns the row that it evicted to stay within capacity, if any.
   */
  set(row: V): V | undefined {
    const existing = this.peek(row.root, row.file);
    let evicted: V | undefined;
    if (existing) {
      this.remove(existing);
    } else if (this.order.size >= this.maxEntries) {
      evicted = this.oldest();
      if (evicted) this.remove(evicted);
    }
    let bucket = this.buckets.get(row.root);
    if (!bucket) {
      bucket = new Map();
      this.buckets.set(row.root, bucket);
    }
    bucket.set(row.file, row);
    this.order.add(row);
    return evicted;
  }

  delete(root: string, file: string): void {
    const row = this.peek(root, file);
    if (row) this.remove(row);
  }

  /** The files with a row under the root, oldest first. */
  files(root: string): string[] {
    const bucket = this.buckets.get(root);
    return bucket ? [...bucket.keys()] : [];
  }

  clearRoot(root: string): void {
    const bucket = this.buckets.get(root);
    if (!bucket) return;
    for (const row of bucket.values()) this.order.delete(row);
    this.buckets.delete(root);
  }

  clear(): void {
    this.buckets.clear();
    this.order.clear();
  }

  private remove(row: V): void {
    this.order.delete(row);
    const bucket = this.buckets.get(row.root);
    if (!bucket) return;
    bucket.delete(row.file);
    if (bucket.size === 0) this.buckets.delete(row.root);
  }
}
