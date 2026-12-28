import type { ExportedThreadMessage } from './thread-history.js';

/** A message as `GET /api/v2/threads/{id}/events` sends it. Its content fields are not stable yet. */
export interface ThreadEventMessage extends ExportedThreadMessage {
  messageID: string;
  role: 'user' | 'assistant' | 'info';
  createdAt?: string;
  content: unknown[];
  stopReason?: 'end_turn' | 'tool_use' | 'cancelled';
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number | null;
    cacheReadInputTokens: number | null;
  };
}

export type AgentStateName = 'working' | 'idle' | 'awaiting_approval' | 'error';

export type ThreadEvent =
  | { type: 'message'; cursor: number; message: ThreadEventMessage }
  | { type: 'transcript_truncated'; cursor: number; fromMessageID: string }
  | { type: 'agent_state'; state: AgentStateName; error?: string }
  | { type: 'approvals'; approvals: unknown[] }
  | { type: 'cancelled'; cursor: number }
  | { type: 'ready'; cursor: number }
  | { type: 'archived' }
  | { type: 'heartbeat' };

export class ThreadEventsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Opens one SSE connection; the server closes it after about a minute. */
export type OpenEventStream = (threadId: string, cursor: number | undefined, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;

/** Splits an SSE byte stream into the JSON of each `data:` event. */
export async function* parseServerSentEvents(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = done ? '' : blocks.pop() ?? '';
      for (const block of blocks) {
        const data = block.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        try {
          yield JSON.parse(data);
        } catch {
          // A malformed event must not end the stream.
        }
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Follows a thread's event stream from `cursor`, reconnecting from the last
 * cursor whenever the server closes it. Ends when the thread is archived.
 * Errors that a retry cannot fix (404: no event stream, 401, 403) are thrown.
 */
export async function* followThreadEvents(
  open: OpenEventStream,
  threadId: string,
  options: { cursor?: number; signal: AbortSignal; retryMs?: number },
): AsyncIterable<ThreadEvent> {
  let cursor = options.cursor;
  let failures = 0;
  const retryMs = options.retryMs ?? 1_000;
  while (!options.signal.aborted) {
    try {
      const stream = await open(threadId, cursor, options.signal);
      let received = false;
      for await (const value of parseServerSentEvents(stream)) {
        const event = value as ThreadEvent;
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') continue;
        if ('cursor' in event && typeof event.cursor === 'number') cursor = Math.max(cursor ?? 0, event.cursor);
        received = true;
        failures = 0;
        if (event.type === 'heartbeat') continue;
        yield event;
        if (event.type === 'archived') return;
      }
      // The server closes each stream after about a minute; reconnect at once unless it sent nothing.
      if (!received) {
        failures += 1;
        await sleep(Math.min(30_000, retryMs * 2 ** Math.min(failures, 5)), options.signal).catch(() => {});
      }
    } catch (error) {
      if (options.signal.aborted) return;
      if (error instanceof ThreadEventsError && ![429, 500, 502, 503, 504].includes(error.status)) throw error;
      failures += 1;
      await sleep(Math.min(30_000, retryMs * 2 ** Math.min(failures, 5)), options.signal).catch(() => {});
    }
  }
}
