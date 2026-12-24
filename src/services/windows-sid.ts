import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

// Cache the process-token lookup only. Concurrent checks share one launch;
// failures must not poison later calls in the long-lived MCP.
let sid: Promise<string> | undefined;

async function lookup() {
  const exe = join(process.env.SystemRoot!, "System32", "whoami.exe");
  const { stdout } = await promisify(execFile)(exe,
    ["/user", "/fo", "csv", "/nh"], { windowsHide: true, timeout: 1500 });
  const value = /"(S-[0-9-]+)"\s*$/.exec(stdout)?.[1];
  if (!value) throw new Error("Cannot verify Windows account");
  return value;
}

export function windowsSid(): Promise<string> {
  return sid ??= lookup().catch(error => { sid = undefined; throw error; });
}
