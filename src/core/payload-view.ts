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
  if (result.message === `The transfer stopped in state ${value.state}`
      || result.message === `Durably registered locally; check ${name} action=status in this session and resume this transferId if required`) {
    delete result.message;
  }
  return result;
}

/** Compact only the v5 presentation, never the stored records or remote protocol. */
export function payloadView(name: string, value: unknown, input: Record<string, any>): unknown {
  if (!isPayload(value)) return value;
  switch (name) {
    case "remote_output": return input.format === "base64" ? value : outputView(value);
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
    case "remote_edit": {
      const { editResults, ...summary } = value;
      if (value.written === true && value.rereadRequired === false && value.rebased === false
          && value.editsApplied === 1 && Array.isArray(editResults) && editResults.length === 1
          && editResults[0]?.scope === "file" && editResults[0].rangesTruncated === false) return summary;
      return value;
    }
    default: return value;
  }
}
