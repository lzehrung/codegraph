// A module-level instance of a class that keeps entries across calls is module state, whichever class it is.
class RowCache {
  private readonly rows = new Map<string, number>();

  set(key: string, value: number): void {
    this.rows.set(key, value);
  }
}

const rowCache = new RowCache();
export function remember(key: string, value: number): void {
  rowCache.set(key, value);
}

// The same, through a property of the instance.
const holder = new RowCache() as RowCache & { hits?: number };
export function count(): void {
  holder.hits = (holder.hits ?? 0) + 1;
}
