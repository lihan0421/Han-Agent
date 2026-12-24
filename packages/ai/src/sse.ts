export interface SSEEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Zero-dependency Server-Sent Events parser.
 * Handles arbitrary chunk boundaries, CRLF/LF/CR, comments, multi-line data fields, and [DONE].
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterable<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SSEEvent | null => {
    if (dataLines.length === 0) {
      eventName = undefined;
      eventId = undefined;
      return null;
    }
    const ev: SSEEvent = { data: dataLines.join("\n") };
    if (eventName !== undefined) ev.event = eventName;
    if (eventId !== undefined) ev.id = eventId;
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return ev;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("SSE stream aborted", "AbortError");
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);

        if (line === "") {
          const ev = flush();
          if (ev) {
            if (ev.data === "[DONE]") return;
            yield ev;
          }
          continue;
        }
        if (line.startsWith(":")) {
          continue; // SSE comment / keep-alive
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let fieldValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);

        if (field === "event") eventName = fieldValue;
        else if (field === "data") dataLines.push(fieldValue);
        else if (field === "id") eventId = fieldValue;
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split("\n")) {
        if (line.startsWith("data:")) {
          const v = line.slice(5);
          dataLines.push(v.startsWith(" ") ? v.slice(1) : v);
        }
      }
    }
    const finalEvent = flush();
    if (finalEvent && finalEvent.data !== "[DONE]") {
      yield finalEvent;
    }
  } finally {
    reader.releaseLock();
  }
}
