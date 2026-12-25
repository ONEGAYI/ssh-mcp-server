import { pluginTransferNotice, transferStateNotice } from "../services/transfer-service.js";

type Payload = Record<string, unknown>;

function isPayload(value: unknown): value is Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function outputView(value: Payload): Payload {
  const result = { ...value };
  for (const stream of ["stdout", "stderr"]) {
    const chunk = value[stream];
    if (!isPayload(chunk) || typeof chunk.data !== "string") continue;
    const { data, ...cursor } = chunk;
    if (!data && cursor.startOffset === 0 && cursor.nextOffset === 0 && cursor.totalBytes === 0
        && cursor.hasMore === false && Object.keys(cursor).length === 4) {
      delete result[stream];
      continue;
    }
    // Byte pages (including tail) may bisect a code point. Only replace data
    // when re-encoding the exact text, including any BOM, recovers the page.
    const text = Buffer.from(data, "base64").toString("utf8");
    if (/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/.test(text) || Buffer.from(text).toString("base64") !== data) continue;
    result[stream] = { text, ...cursor };
  }
  // Escaped control characters can cost six JSON bytes each. The original
  // two 16,000-byte pages fit even in Base64; never truncate a byte cursor.
  return Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024 ? result : value;
}

/** Both inline receipts and batch reads start at byte zero on each stream. */
export function validFirstPage(output: Payload): boolean {
  for (const name of ["stdout", "stderr"]) {
    const chunk = output[name];
    if (!isPayload(chunk) || chunk.startOffset !== 0 || typeof chunk.data !== "string") return false;
    const { data, nextOffset, totalBytes, hasMore } = chunk;
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 4096 || bytes.toString("base64") !== data || nextOffset !== bytes.length ||
        typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes) || totalBytes < bytes.length ||
        hasMore !== (bytes.length < totalBytes) || (hasMore && !nextOffset)) return false;
  }
  return true;
}

/** Project the optional task_start page only. Never forward the raw task record. */
export function quickReceipt(jobId: string, binding: string, task: unknown) {
  if (!isPayload(task) || task.jobId !== jobId || task.state !== "exited" || !Number.isInteger(task.exitCode)) return;
  const output = task.output;
  if (!isPayload(output) || output.jobId !== jobId || output.state !== task.state || output.terminal !== true
      || !validFirstPage(output)) return;
  const result: Payload = { jobId, binding, state: task.state, exitCode: task.exitCode };
  if (typeof task.reason === "string") result.reason = task.reason;
  if (task.outputTruncated === true) result.outputTruncated = true;
  if (task.cancelRequested === true) result.cancelRequested = true;
  const page = outputView(output);
  for (const name of ["stdout", "stderr"]) {
    const chunk = page[name];
    if (chunk === undefined && isPayload(output[name])) continue; // empty stream
    if (!isPayload(chunk) || chunk.startOffset !== 0 || typeof chunk.hasMore !== "boolean") return;
    const { text, data, nextOffset, hasMore } = chunk;
    if (typeof text !== "string" && typeof data !== "string") return;
    result[name] = { text, data, ...(hasMore && { hasMore, nextOffset }) };
  }
  return result;
}

function discoveryView(value: Payload): Payload {
  const page = { ...value };
  if (Array.isArray(page.matches)) {
    page.matches = page.matches.map(match => {
      if (match?.lineTruncated !== false) return match;
      const { lineTruncated, ...snippet } = match;
      return snippet;
    });
  }
  if (!page.truncated && !page.reason && !page.nextCursor && !page.skippedFiles) {
    delete page.engine;
    delete page.scannedFiles;
    delete page.bytesScanned;
  }
  if (page.truncated === false) delete page.truncated;
  if (page.nextCursor === null) delete page.nextCursor;
  if (page.skippedFiles === 0) {
    delete page.skippedFiles;
    delete page.skippedDetail;
  }
  if (page.fallbackFiles === 0) delete page.fallbackFiles;
  if (page.gitignoreSupported === true) delete page.gitignoreSupported;
  if (Array.isArray(page.ignores) && page.ignores.length === 1 && page.ignores[0] === ".git") delete page.ignores;
  return page;
}

function transferView(name: string, value: Payload): Payload {
  if (value.error || value.resumeRequired || value.budgetExhausted
      || !["preparing", "prepared", "transferring", "verifying", "committing", "completed"].includes(String(value.state))) {
    return value;
  }
  const { diagnosticLog, ...result } = value;
  // Only suppress known boilerplate. Resume/cancel and exceptional snapshots
  // may carry instructions even without an error code.
  if (result.message === transferStateNotice(String(value.state))
      || result.message === pluginTransferNotice(name)) {
    delete result.message;
  }
  return result;
}

/** Compact only the v5 presentation, never the stored records or remote protocol. */
export function payloadView(name: string, value: unknown, input: Record<string, any>): unknown {
  if (!isPayload(value)) return value;
  switch (name) {
    case "remote_output":
      if (input.format === "base64") return value;
      return Array.isArray(value.results) ? { results: value.results.map(outputView) } : outputView(value);
    case "remote_upload":
    case "remote_download": return transferView(name, value);
    case "remote_transfer_pending": {
      const page = { ...value };
      if (page.nextOffset === null) delete page.nextOffset;
      if (page.registryIssueCount === 0) delete page.registryIssueCount;
      return page;
    }
    case "remote_workspace": {
      if (input.verbose || input.includeStorage) return value;
      const { capabilities, ...workspace } = value;
      return workspace;
    }
    case "remote_bindings": {
      if (!Array.isArray(value.bindings)) return value;
      const bindings = value.bindings.map(entry => {
        if (entry?.valid !== true) return entry;
        const { bindingName, profilePath, profileFileName, isDefault, ...summary } = entry;
        if (summary.workspaceId === summary.binding) delete summary.workspaceId;
        return summary;
      });
      return { ...value, bindings };
    }
    case "remote_search":
    case "remote_find":
    case "remote_list": return discoveryView(value);
    case "remote_read": {
      if (typeof value.text !== "string") return value;
      const result = { ...value };
      if (result.encoding === "utf8") delete result.encoding;
      if (result.bom === false) delete result.bom;
      if (result.newline === "LF" || result.newline === null) delete result.newline;
      if (result.nextOffset === null) delete result.nextOffset;
      return result;
    }
    default: return value;
  }
}
