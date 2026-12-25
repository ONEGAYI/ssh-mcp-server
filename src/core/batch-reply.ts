const BATCH_BYTES = 48 * 1024;
type Row = Record<string, unknown>;

/**
 * At most eight 4 KiB pages. Escaping quotes or newlines can double their
 * wire size. Prefer lossless Base64 over requiring another tool call.
 */
export function batchReply(payload: { binding?: string; results: Row[] }) {
  let text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > BATCH_BYTES) {
    const pages: { item: Row; key: string; size: number }[] = [];
    for (const item of payload.results) {
      for (const key of ["stdout", "stderr"]) {
        const page = item[key] as Row | undefined;
        if (!page) continue;
        if (typeof page.text === "string") {
          const { text: content, ...cursor } = page;
          const data = Buffer.from(content).toString("base64");
          if (data.length < Buffer.byteLength(JSON.stringify(content)) - 2) item[key] = { ...cursor, data };
        }
        pages.push({ item, key, size: Buffer.byteLength(JSON.stringify(item[key])) });
      }
    }
    text = JSON.stringify(payload);
    // Large errors can still crowd out a page. Keep the original status,
    // diagnostics and jobId; unread streams must resume at byte zero.
    for (const { item, key } of pages.sort((a, b) => b.size - a.size)) {
      if (Buffer.byteLength(text) <= BATCH_BYTES) break;
      const { data, text: content, ...cursor } = item[key] as Row;
      if (!data && !content) continue;
      item[key] = { ...cursor, hasMore: true, nextOffset: 0 };
      text = JSON.stringify(payload);
    }
  }
  return { content: [{ type: "text" as const, text }] };
}
