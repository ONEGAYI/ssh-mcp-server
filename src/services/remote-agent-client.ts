import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { posix } from "node:path";
import type { TaskFrame } from "./task-channel.js";

export type ExchangePhase = "ssh_connect" | "helper_install" | "exchange";

export interface ExchangeOptions {
  onLaunched?: () => void;
  onAssigned?: (jobId: string) => void;
  taskSession?: boolean;
  timeoutMs?: number;
  beforeSend?: () => void;
  signal?: AbortSignal;
  onPhase?: (phase: ExchangePhase) => void;
}

export interface HelperTransport {
  executeInputCommand(command: string, input: Buffer, name?: string, options?: { timeout?: number; beforeSend?: () => void; onConnecting?: (active: boolean) => void; taskFrame?: TaskFrame }):
    Promise<{ stdout: string; stderr: string; exitCode: number; signal?: string }>;
  /** Optional binary twin whose stdout stays a Buffer (issue #14): download
   * fetches return raw block bytes that a UTF-8 decode would corrupt. */
  executeBinaryInputCommand?(command: string, input: Buffer, name?: string, options?: { timeout?: number }):
    Promise<{ stdout: Buffer; stderr: string; exitCode: number; signal?: string }>;
}

export interface RemoteAgentOptions {
  remoteStateDir: string;
  pythonPath?: string;
  connectionName?: string;
  helperSourcePath?: string;
}

export class RemoteAgentError extends Error {
  constructor(public readonly code: string, message: string, readonly pathBoundary?: "remoteRoot" | "allowedRemotePaths") {
    super(message);
    this.name = "RemoteAgentError";
  }
}

export function quoteShell(value: string): string {
  if (value.includes("\0")) throw new RemoteAgentError("INVALID_PATH", "Shell values must not contain NUL");
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// A previous release can write state without updating the meter. Older
// installers always republish their modules, changing the image directory's
// ctime. Observe those images once on install, never on a log or job path.
// Identical reconnects neither rewrite modules nor invalidate a warm meter.
const INSTALL_HELPER = [
  "import base64,fcntl,hashlib,json,os,re,stat,sys,tempfile",
  "from pathlib import Path",
  "data=sys.stdin.buffer.read()",
  "target,digest=sys.argv[1:3]",
  "assert hashlib.sha256(data).hexdigest()==digest, 'Helper checksum mismatch'",
  "os.umask(0o077)",
  "parent=Path(target).parent",
  "parent.mkdir(mode=0o700,parents=True,exist_ok=True)",
  "ledger=parent.parents[1]/'ledger'",
  "ledger.mkdir(mode=0o700,exist_ok=True)",
  "others={}",
  "for folder in parent.parent.iterdir():",
  " if folder!=parent and re.fullmatch(r'[a-f0-9]{64}',folder.name):",
  "  try:",
  "   info=folder.lstat()",
  "   others[folder.name]=[info.st_ino,info.st_ctime_ns]",
  "  except FileNotFoundError: pass",
  "changes={}",
  "for name,payload in json.loads(data.decode('utf8'))['files'].items():",
  " assert re.fullmatch(r'[a-zA-Z0-9_-]+[.]py',name), 'Invalid helper module name'",
  " content=base64.b64decode(payload,validate=True)",
  " path=parent/name",
  " try:",
  "  info=path.lstat()",
  "  if stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode)==0o500 and info.st_size==len(content) and path.read_bytes()==content: continue",
  " except FileNotFoundError: pass",
  " changes[path]=content",
  "with (ledger/'ledger.lock').open('a') as lock:",
  " fcntl.flock(lock,fcntl.LOCK_EX)",
  " stamp=ledger/'installed.json'",
  " try: previous=json.loads(stamp.read_text())",
  " except (FileNotFoundError,ValueError): previous=None",
  " if changes or previous!=[digest,others]:",
  "  (ledger/'meter.invalid').touch()",
  "  for path,content in changes.items():",
  "   fd,tmp=tempfile.mkstemp(prefix='.install-',dir=str(parent))",
  "   try:",
  "    with os.fdopen(fd,'wb') as stream:",
  "     stream.write(content);stream.flush();os.fsync(stream.fileno())",
  "    os.chmod(tmp,0o500)",
  "    os.replace(tmp,str(path))",
  "   finally:",
  "    if os.path.exists(tmp):os.unlink(tmp)",
  "  stamp.write_text(json.dumps([digest,others]))",
  "print('installed')",
].join("\n");

/** Shared by MCP tools and the native background-Shell command entry point. */
export class RemoteAgentClient {
  private installation?: Promise<string>;
  private installing?: ExchangePhase;
  private readonly installListeners = new Set<(phase: ExchangePhase) => void>();
  private readonly python: string;

  constructor(private readonly transport: HelperTransport, private readonly options: RemoteAgentOptions) {
    this.python = options.pythonPath ?? "/usr/bin/python3";
    if (!posix.isAbsolute(options.remoteStateDir) || options.remoteStateDir === "/" || !posix.isAbsolute(this.python)) {
      throw new RemoteAgentError("INVALID_CONFIG", "Remote helper and state paths must be explicit absolute paths");
    }
    quoteShell(this.python);
    quoteShell(options.remoteStateDir);
  }

  private installProgress(phase: ExchangePhase) {
    this.installing = phase;
    for (const notify of this.installListeners) notify(phase);
  }

  private ensureInstalled(onPhase?: ExchangeOptions["onPhase"]): Promise<string> {
    if (!this.installation) {
      this.installing = "helper_install";
      this.installation = this.install().finally(() => {
        this.installing = undefined;
        this.installListeners.clear();
      }).catch(error => { this.installation = undefined; throw error; });
    }
    // A file tool or another launch may already be installing the same helper.
    if (this.installing && onPhase) {
      this.installListeners.add(onPhase);
      onPhase(this.installing);
    }
    return this.installation;
  }

  private async install(): Promise<string> {
    const files: Record<string, string> = {};
    if (this.options.helperSourcePath) {
      files["agent.py"] = (await readFile(this.options.helperSourcePath)).toString("base64");
    } else {
      const directory = new URL("../remote/", import.meta.url);
      for (const name of (await readdir(directory)).filter(name => /^[a-zA-Z0-9_-]+\.py$/.test(name)).sort()) {
        files[name] = (await readFile(new URL(name, directory))).toString("base64");
      }
    }
    if (!files["agent.py"]) throw new RemoteAgentError("HELPER_INSTALL_FAILED", "Missing agent.py. Repair the local MCP installation.");
    const data = Buffer.from(JSON.stringify({ files }), "utf8");
    const digest = createHash("sha256").update(data).digest("hex");
    const target = posix.join(this.options.remoteStateDir, "helpers", digest, "agent.py");
    const command = `${quoteShell(this.python)} -c ${quoteShell(INSTALL_HELPER)} ${quoteShell(target)} ${quoteShell(digest)}`;
    const result = await this.transport.executeInputCommand(command, data, this.options.connectionName, {
      onConnecting: active => this.installProgress(active ? "ssh_connect" : "helper_install"),
    });
    if (result.exitCode !== 0 || result.stdout.trim() !== "installed") {
      throw new RemoteAgentError("HELPER_INSTALL_FAILED", "Remote helper installation failed. Check pythonPath and write access to remoteStateDir.");
    }
    return target;
  }

  /** One helper protocol exchange with a raw stdin payload (issue #13).
   *
   * Same envelope contract as call(), but the caller frames the input bytes:
   * transfer blocks are a JSON control line plus raw binary, and the options
   * can extend the per-exchange timeout beyond the 30 s command default. */
  async exchange<T = Record<string, unknown>>(action: string, input: Buffer,
    options: ExchangeOptions = {}): Promise<T> {
    if (!/^[a-z][a-z0-9_-]*$/.test(action)) throw new RemoteAgentError("INVALID_ACTION", "Invalid helper action");
    const target = await this.ensureInstalled(options.onPhase);
    options.onPhase?.("exchange");
    // Installation is shared. Cancel only the pending exchange, never tear down
    // the connection or imply a write already dispatched has been rolled back.
    options.signal?.throwIfAborted();
    const prefix = `${quoteShell(this.python)} ${quoteShell(target)} --root ${quoteShell(this.options.remoteStateDir)}`;
    const command = `${prefix} ${quoteShell(action)}`;
    const response = await this.transport.executeInputCommand(command, input, this.options.connectionName, {
      ...(options.taskSession && !this.options.helperSourcePath &&
        (action === "task_register" || action === "task_start" || action === "ack_batch") &&
        { taskFrame: { command: prefix + " 'task_channel'", action, onLaunched: options.onLaunched, onAssigned: options.onAssigned } }),
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      ...(options.onPhase && { onConnecting: (active: boolean) => options.onPhase!(active ? "ssh_connect" : "exchange") }),
      ...(options.signal || options.beforeSend ? {
        beforeSend: () => {
          options.signal?.throwIfAborted();
          options.beforeSend?.();
        },
      } : {}),
    });
    if (response.exitCode !== 0) throw new RemoteAgentError("HELPER_EXECUTION_FAILED", "Remote helper did not complete its exchange");
    const lines = response.stdout.split(/\r?\n/).filter(line => line.startsWith("SSH_MCP_V1 "));
    if (lines.length !== 1 || !/^SSH_MCP_V1 [A-Za-z0-9+/]+={0,2}$/.test(lines[0])) {
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing or ambiguous remote helper response");
    }
    let envelope: { ok?: boolean; result?: T; error?: { code?: string; message?: string; pathBoundary?: RemoteAgentError["pathBoundary"] } };
    try { envelope = JSON.parse(Buffer.from(lines[0].slice(11), "base64").toString("utf8")); }
    catch { throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Malformed remote helper response"); }
    if (!envelope || typeof envelope !== "object" || typeof envelope.ok !== "boolean") {
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Invalid remote helper envelope");
    }
    if (!envelope.ok) throw new RemoteAgentError(envelope.error?.code ?? "HELPER_ERROR",
      envelope.error?.message ?? "Remote helper failed", envelope.error?.pathBoundary);
    return envelope.result as T;
  }

  /** A framed binary exchange: the helper answers a fetch with raw bytes (issue #14).
   *
   * Success framing on stdout: one bounded JSON control line, exactly `size`
   * raw payload bytes, a newline, then the regular SSH_MCP_V1 envelope. The
   * parse is structural -- the payload is located by the declared size, not
   * by scanning for the envelope prefix, so arbitrary binary content cannot
   * confuse it. Error paths keep the envelope-only shape. */
  async exchangeBinary(action: string, input: Buffer,
    options: { timeoutMs?: number } = {}): Promise<{ control: Record<string, unknown>; payload: Buffer; result: Record<string, unknown> }> {
    if (!/^[a-z][a-z0-9_-]*$/.test(action)) throw new RemoteAgentError("INVALID_ACTION", "Invalid helper action");
    const binary = this.transport.executeBinaryInputCommand;
    if (!binary) throw new RemoteAgentError("INVALID_TRANSPORT", "This transport cannot carry binary helper responses");
    const target = await this.ensureInstalled();
    const command = `${quoteShell(this.python)} ${quoteShell(target)} --root ${quoteShell(this.options.remoteStateDir)} ${quoteShell(action)}`;
    const response = await binary.call(this.transport, command, input, this.options.connectionName,
      options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs });
    if (response.exitCode !== 0) throw new RemoteAgentError("HELPER_EXECUTION_FAILED", "Remote helper did not complete its exchange");
    const stdout = response.stdout;
    const newline = stdout.indexOf(0x0a);
    if (newline === -1) throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing or ambiguous remote helper response");
    const firstLine = stdout.subarray(0, newline);
    if (firstLine.length >= 10 && firstLine.subarray(0, 10).toString("latin1") === "SSH_MCP_V1 ") {
      // No frame: an error or an observation answered in envelope-only form.
      const envelope = this.parseEnvelope(stdout.toString("utf8").trimEnd());
      if (envelope.ok) throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Expected a framed block, not a plain envelope");
      throw new RemoteAgentError(envelope.error?.code ?? "HELPER_ERROR", envelope.error?.message ?? "Remote helper failed");
    }
    let control: { size?: unknown };
    try { control = JSON.parse(firstLine.toString("utf8")); }
    catch { throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Malformed block control line"); }
    const size = (control as Record<string, unknown>).size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 8 * 1024 * 1024) {
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Block control line carries no usable size");
    }
    const payloadEnd = newline + 1 + size;
    if (stdout.length < payloadEnd + 1 || stdout[payloadEnd] !== 0x0a) {
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Framed payload ended before the declared size");
    }
    const payload = stdout.subarray(newline + 1, payloadEnd);
    const envelope = this.parseEnvelope(stdout.subarray(payloadEnd + 1).toString("utf8").trimEnd());
    if (!envelope.ok) throw new RemoteAgentError(envelope.error?.code ?? "HELPER_ERROR", envelope.error?.message ?? "Remote helper failed");
    return { control: control as Record<string, unknown>, payload, result: envelope.result ?? {} };
  }

  private parseEnvelope(line: string): { ok: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } } {
    if (!/^SSH_MCP_V1 [A-Za-z0-9+/]+={0,2}$/.test(line) || line.includes("\n")) {
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing or ambiguous remote helper response");
    }
    try {
      const envelope = JSON.parse(Buffer.from(line.slice(11), "base64").toString("utf8"));
      if (!envelope || typeof envelope !== "object" || typeof envelope.ok !== "boolean") {
        throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Invalid remote helper envelope");
      }
      return envelope;
    } catch (error) {
      if (error instanceof RemoteAgentError) throw error;
      throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Malformed remote helper response");
    }
  }

  async call<T = Record<string, unknown>>(action: string, request: Record<string, unknown>,
    options: ExchangeOptions = {}): Promise<T> {
    return this.exchange(action, Buffer.from(JSON.stringify(request), "utf8"), options);
  }
}
