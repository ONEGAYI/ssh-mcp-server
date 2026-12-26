import { opendir } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { matchProfileFile } from "../config/workspace-profile-name.js";

// A gitdir file (worktree), a directory, a symlink or a broken profile all
// mark a boundary. Never follow a marker or parse a nested project's settings.
async function projectBoundary(path: string) {
  for await (const entry of await opendir(path)) {
    const name = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
    if (name === ".git" || matchProfileFile(name)) return true;
  }
  return false;
}

/** Recover only a previously pinned root. ZCode stores an opaque fingerprint,
 * so compare real ancestor identities first, then inspect names strictly below
 * the matching root. Unrelated paths never trigger binding discovery. */
export async function pinnedWorkspace<T extends { root: string }>(
  current: T, identify: (path: string) => Promise<T>, matches: (candidate: T) => boolean,
): Promise<T | undefined> {
  if (matches(current)) return current;
  const inside: string[] = [];
  let child = current.root;
  while (true) {
    const parent = dirname(child);
    if (parent === child) return undefined;
    inside.push(child);
    // Disappearing or unreadable directories mean the workspace cannot be
    // verified, not that the host's private identity store is broken.
    const candidate = await identify(parent).catch(() => undefined);
    if (!candidate || relative(parent, candidate.root)) return undefined;
    if (matches(candidate)) {
      for (const path of inside.reverse()) {
        if (await projectBoundary(path).catch(() => true)) return undefined;
      }
      return candidate;
    }
    child = parent;
  }
}
