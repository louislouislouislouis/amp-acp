import { describe, expect, test } from 'bun:test';
import { AmpApi } from './amp-api.js';
import { followThreadEvents, parseServerSentEvents, ThreadEventsError, type ThreadEvent } from './amp-events.js';

const sse = (...events: object[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    controller.close();
  },
});

test('parses Server-Sent Events split at any byte', async () => {
  const raw = 'id: 1\r\ndata: {"type":"ready",\r\ndata: "cursor":1}\r\n\r\n: comment\n\ndata: not json\n\ndata: {"type":"heartbeat"}\n\n';
  const bytes = new TextEncoder().encode(raw);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  });
  const events: unknown[] = [];
  for await (const value of parseServerSentEvents(stream)) events.push(value);
  expect(events).toEqual([{ type: 'ready', cursor: 1 }, { type: 'heartbeat' }]);
});

describe('following thread events', () => {
  test('reconnects from the last cursor when the server closes the stream', async () => {
    const opened: (number | undefined)[] = [];
    const controller = new AbortController();
    const streams = [
      sse({ type: 'ready', cursor: 3 }, { type: 'message', cursor: 4, message: { messageID: 'M-1', role: 'assistant', content: [] } }),
      sse({ type: 'agent_state', cursor: 5, state: 'idle' }),
    ];
    const seen: ThreadEvent[] = [];
    for await (const event of followThreadEvents(async (_id, cursor) => {
      opened.push(cursor);
      const next = streams.shift();
      if (!next) {
        controller.abort();
        throw new DOMException('aborted', 'AbortError');
      }
      return next;
    }, 'T-1', { cursor: 2, signal: controller.signal, retryMs: 1 })) {
      seen.push(event);
    }
    expect(opened).toEqual([2, 4, 5]);
    expect(seen.map((event) => event.type)).toEqual(['ready', 'message', 'agent_state']);
  });

  test('stops on a thread without an event stream', async () => {
    const run = async () => {
      for await (const _ of followThreadEvents(async () => {
        throw new ThreadEventsError(404, 'no stream');
      }, 'T-1', { signal: new AbortController().signal, retryMs: 1 })) { /* none */ }
    };
    await expect(run()).rejects.toMatchObject({ status: 404 });
  });

  test('reads the cursor and opens the stream from it through the API', async () => {
    const urls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/messages?limit=1')) return Response.json({ messages: [], eventCursor: 41 });
      return new Response(sse({ type: 'ready', cursor: 41 }), { headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;
    const api = new AmpApi(() => 'token', fetcher, 'https://amp.test/api/v2');
    const controller = new AbortController();
    const cursor = await api.eventCursor('T-1');
    for await (const event of api.events('T-1', { cursor, signal: controller.signal })) {
      expect(event).toMatchObject({ type: 'ready' });
      controller.abort();
      break;
    }
    expect(urls).toEqual(['https://amp.test/api/v2/threads/T-1/messages?limit=1', 'https://amp.test/api/v2/threads/T-1/events?cursor=41']);
  });
});
