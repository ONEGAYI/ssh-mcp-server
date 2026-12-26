import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { RemoteAgentError } from "./remote-agent-client.js";
import { pinnedWorkspace } from "./pinned-workspace.js";
import { resolveWaitServiceStateDir } from "./wait-service-common.js";

function digest(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function normalized(path: string) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export async function zcodeProject(path: string) {
  try {
    const root = await realpath(path);
    const info = await stat(root, { bigint: true });
    if (info.isDirectory() && info.ino) return {
      root, key: digest(normalized(root), String(info.dev), String(info.ino), String(info.birthtimeNs)),
    };
  } catch { /* Never surface an untrusted path in an identity error. */ }
  throw new RemoteAgentError("WORKSPACE_UNREADABLE", "Reopen the local project in ZCode and retry");
}

/** The user/state-root namespace matches taskOriginFor's ZCode environment.
 * Keep pins separate from the optional wait service: idle hooks never start it
 * or create its directory. Persist neither session text nor workspace paths.
 * Route MCP calls and check hook cwd against the pin. A claim after hook
 * discovery must still match the exact directory that supplied the bindings. */
export async function pinZcodeProject(
  sessionId: string, project: Awaited<ReturnType<typeof zcodeProject>>, env: NodeJS.ProcessEnv = process.env,
  mode: "claim" | "check" | "route" = "claim",
): Promise<string | undefined> {
  try {
    const home = (process.platform === "win32" && env.USERPROFILE) || env.HOME || homedir();
    if (!isAbsolute(home)) throw new Error();
    const dir = join(home, ".ssh-mcp-zcode-v1");
    if (mode !== "check") await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir).catch(error => {
      if (mode === "check" && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()
        || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw new Error();
    const file = join(dir, digest(normalized(resolveWaitServiceStateDir({ env })), sessionId));
    const existing = async () => {
      const record = await lstat(file);
      if (!record.isFile() || record.size !== 64) throw new Error();
      return readFile(file, "utf8");
    };
    let key;
    try {
      key = await existing();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (mode === "check") return;
      // Atomic publish without replacement. Concurrent hooks/servers always
      // compare against the same complete value; rename would replace a rival.
      const temp = join(dir, randomUUID());
      await writeFile(temp, project.key, { flag: "wx", mode: 0o600 });
      try {
        await link(temp, file);
        return project.root;
      } catch (claimError) {
        if ((claimError as NodeJS.ErrnoException).code !== "EEXIST") throw claimError;
        key = await existing();
      } finally {
        await unlink(temp);
      }
    }
    if (key === project.key) return project.root;
    if (mode !== "claim") {
      const pinned = await pinnedWorkspace(project, zcodeProject, candidate => candidate.key === key);
      if (pinned) return pinned.root;
    }
    throw new RemoteAgentError("WORKSPACE_MISMATCH",
      "Cannot verify the original workspace here. Return to its root, or open a new conversation for a different project.");
  } catch (error) {
    if (error instanceof RemoteAgentError) throw error;
    throw new RemoteAgentError("IDENTITY_UNAVAILABLE", "Cannot verify the ZCode session. Check private home permissions and retry.");
  }
}
