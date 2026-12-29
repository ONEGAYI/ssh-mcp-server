import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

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

export async function version(path: string): Promise<string> {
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

type HookHint = [recordStamp: string, sessionId: string, ackStamp?: string];

/** Hook invocations run in separate processes. This projection can only
 * exclude unchanged history, never authorize a task, handoff or delivery.
 * Candidate records and missing/invalid acknowledgements are read live. */
export class HookTaskIndex {
  private readonly hints = new Map<string, HookHint>();
  private changed = false;
  private constructor(readonly path: string, private readonly workspace: string) {}

  static async open(directory: string, workspace: string, names: string[]) {
    if (names.length < 64) return undefined;
    const index = new HookTaskIndex(join(directory, ".hook-index.json"), workspace);
    try {
      const file = await stat(index.path);
      if (!file.isFile() || file.size > 12 * 1024 * 1024) return index;
      const saved = JSON.parse(await readFile(index.path, "utf8"));
      if (saved?.version !== 1 || saved.workspace !== workspace || !Array.isArray(saved.rows)) return index;
      const live = new Set(names);
      for (const row of saved.rows) {
        if (!Array.isArray(row) || row.length < 3 || row.length > 4 || !row.every(s => typeof s === "string")) continue;
        const [id, stamp, session, ack] = row;
        if (!live.has(id)) { index.changed = true; continue; }
        if (index.hints.size < 16384) index.hints.set(id, ack ? [stamp, session, ack] : [stamp, session]);
      }
    } catch { /* Missing, inaccessible or damaged index: read canonical files. */ }
    return index;
  }

  async probe(id: string, path: string, sessionId: string) {
    const stamp = await version(join(path, "record.json")).catch(() => undefined);
    const hint = this.hints.get(id);
    if (stamp && hint && hint[0] === stamp) {
      if (hint[1] !== sessionId) return { skip: true };
      if (hint[2] && hint[2] === await version(join(path, "ack.json")).catch(() => undefined)) return { skip: true };
    }
    if (this.hints.delete(id)) this.changed = true;
    return { skip: false, stamp };
  }

  async remember(id: string, path: string, stamp: string | undefined, session: string, ack?: string) {
    if (!stamp || this.hints.size >= 16384 || typeof session !== "string" || session.length > 256) return;
    if (stamp !== await version(join(path, "record.json")).catch(() => undefined)) return;
    if (ack && ack !== await version(join(path, "ack.json")).catch(() => undefined)) return;
    this.hints.set(id, ack ? [stamp, session, ack] : [stamp, session]);
    this.changed = true;
  }

  snapshot() {
    if (this.changed) return { version: 1, workspace: this.workspace,
      rows: Array.from(this.hints, ([id, hint]) => [id, ...hint]) };
  }
}