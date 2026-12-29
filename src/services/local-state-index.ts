import { stat } from "node:fs/promises";

/** Bound open files on large registries, preserving directory order for callers. */
export async function mapStateFiles<T, U>(items: T[], load: (item: T) => Promise<U>): Promise<U[]> {
  const results = new Array<U>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await load(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, items.length) }, worker));
  return results;
}

async function version(path: string): Promise<string> {
  const s = await stat(path, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(":");
}

/**
 * Process-local index of small, read-only projections. Each scan enumerates
 * current names and validates versions, including atomic replacements by other
 * processes. Never cache missing/corrupt entries or use this for write decisions.
 */
export class StateFileIndex<T> {
  private readonly entries = new Map<string, { version: string; value: T }>();

  constructor(private readonly limit = 8192) {}

  retain(paths: string[]): void {
    const live = new Set(paths);
    for (const path of this.entries.keys()) if (!live.has(path)) this.entries.delete(path);
  }

  /** Only for immutable identity fields, never for mutable delivery state. */
  known(path: string): T | undefined {
    return this.entries.get(path)?.value;
  }

  async read(path: string, load: () => Promise<T>): Promise<T> {
    const stamp = await version(path);
    const cached = this.entries.get(path);
    if (cached?.version === stamp) return cached.value;
    this.entries.delete(path);
    const value = await load();
    // A rename racing the read must not associate new data with an old version.
    if (this.entries.size < this.limit && stamp === await version(path).catch(() => undefined)) {
      this.entries.set(path, { version: stamp, value });
    }
    return value;
  }
}
