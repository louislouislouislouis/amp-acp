import { describe, expect, test } from 'bun:test';
import { AmpApi, createApiTransport, repositoryKey } from './amp-api.js';
import { parseServerSentEvents } from './amp-events.js';
import type { AmpStreamMessage } from './amp-transport.js';
import { TurnUsage } from './turn-usage.js';

const T = 'T-00000000-0000-4000-8000-000000000001';
const at = (seconds: number) => new Date(1_700_000_000_000 + seconds * 1000).toISOString();
const text = (id: string, role: string, value: string, seconds: number, blockState = 'complete') =>
  ({ messageID: id, role, createdAt: at(seconds), content: [{ type: 'text', text: value, ...(role === 'assistant' ? { blockState } : {}) }] });

/** Serves one snapshot per metadata read; the last one repeats. */
function fakeApi(steps: { state: string; stateAt: number; messages: unknown[] }[], options: { projects?: unknown[]; fail?: number } = {}) {
  let step = -1;
  /** Only cursors this server handed out are accepted. */
  const issued = new Map<string, number>();
  const issue = (offset: number) => { const cursor = `opaque-${offset * 7}`; issued.set(cursor, offset); return cursor; };
  const calls: { path: string; method: string; body?: any; auth: string | null }[] = [];
  let failures = options.fail ?? 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/api/v2', '');
    calls.push({ path, method: init.method!, auth: new Headers(init.headers).get('authorization'), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (failures-- > 0) return new Response('busy', { status: 503, headers: { 'retry-after': '0.01' } });
    // These tests cover the polling path, used when a thread has no event stream.
    if (path.endsWith('/events')) return new Response('no event stream', { status: 404 });
    if (init.method === 'POST') return Response.json(path === '/threads' ? { thread: { id: T } } : { messageID: 'mine' });
    if (path === '/user/projects') return Response.json({ projects: options.projects ?? [] });
    if (path.endsWith('/metadata')) step = Math.min(step + 1, steps.length - 1);
    const current = steps[Math.max(step, 0)]!;
    const thread = { id: T, updatedAt: at(0), agentState: { state: current.state, updatedAt: at(current.stateAt) } };
    if (path.endsWith('/metadata')) return Response.json(thread);
    const cursor = searchParams.get('cursor');
    if (cursor && !issued.has(cursor)) return new Response('unknown cursor', { status: 400 });
    const from = cursor ? issued.get(cursor)! : 0;
    const end = from + Number(searchParams.get('limit'));
    return Response.json({ messages: current.messages.slice(from, end), nextCursor: end < current.messages.length ? issue(end) : null });
  }) as unknown as typeof fetch;
  return { api: new AmpApi(() => 'secret', fetcher), calls, issued };
}

async function run(api: AmpApi, options = {}, signal = new AbortController().signal, content?: any) {
  const out: AmpStreamMessage[] = [];
  for await (const message of createApiTransport(api, 1).execute({ sessionId: 's', prompt: 'hi', ...(content ? { content } : {}), options: { cwd: '/', ...options }, signal })) out.push(message);
  return out;
}
const said = (messages: AmpStreamMessage[]) => messages.filter((m) => m.type === 'assistant').flatMap((m) => (m.message!.content as any[]).map((b) => b.text ?? b.name));

describe('API transport', () => {
  test('starts an orb and streams the reply until Amp is idle', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'working', stateAt: 11, messages: [prompt] },
      { state: 'working', stateAt: 11, messages: [prompt, text('a1', 'assistant', 'par', 12, 'streaming')] },
      { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'partial done', 12)] },
    ]);
    const out = await run(api, { model: 'x/y', effort: 'high', project: 'me/repo' });
    expect(calls[0]).toEqual({ path: '/threads', method: 'POST', auth: 'Bearer secret', body: { message: 'hi', project: 'me/repo', model: 'x/y', reasoningEffort: 'high' } });
    expect(out[0]).toMatchObject({ type: 'system', session_id: T });
    expect(said(out)).toEqual(['partial done']);
    expect(out.at(-1)).toMatchObject({ type: 'result', is_error: false });
  });

  test('a follow-up ignores earlier replies and a stale idle state', async () => {
    const old = [text('u0', 'user', 'before', 1), text('a0', 'assistant', 'old answer', 2)];
    const mine = text('mine', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 3, messages: old },
      { state: 'idle', stateAt: 3, messages: [...old, mine] },
      { state: 'idle', stateAt: 3, messages: [...old, mine, text('a1', 'assistant', 'first', 11)] },
      { state: 'idle', stateAt: 13, messages: [...old, mine, text('a1', 'assistant', 'first', 11), text('a2', 'assistant', 'second', 12)] },
    ]);
    const out = await run(api, { continue: T });
    expect(calls.find((call) => call.method === 'POST')).toMatchObject({ path: `/threads/${T}/messages`, body: { message: 'hi' } });
    expect(said(out)).toEqual(['first', 'second']);
  });

  test('keeps streaming after a long turn pushes the prompt out of the tail', async () => {
    const mine = text('mine', 'user', 'hi', 10);
    const many = Array.from({ length: 350 }, (_, i) => text(`a${i}`, 'assistant', `m${i}`, 11 + i));
    const { api } = fakeApi([
      { state: 'working', stateAt: 11, messages: [mine, ...many.slice(0, 150)] },
      { state: 'working', stateAt: 11, messages: [mine, ...many.slice(0, 300)] },
      { state: 'idle', stateAt: 500, messages: [mine, ...many] },
    ]);
    expect(said(await run(api, { continue: T }))).toEqual(many.map((_, i) => `m${i}`));
  });

  test('shows work Amp is still finishing while the prompt is queued', async () => {
    const now = Math.round((Date.now() - 1_700_000_000_000) / 1000);
    const old = text('a0', 'assistant', 'old answer', now - 60);
    const busy = text('a1', 'assistant', 'still busy', now + 5);
    const { api } = fakeApi([
      { state: 'working', stateAt: now - 90, messages: [old] },
      { state: 'working', stateAt: now - 90, messages: [old, busy] },
      { state: 'idle', stateAt: now + 6, messages: [old, busy] },
      { state: 'idle', stateAt: now + 8, messages: [old, busy, text('mine', 'user', 'hi', now + 7)] },
      { state: 'idle', stateAt: now + 10, messages: [old, busy, text('mine', 'user', 'hi', now + 7), text('a2', 'assistant', 'your answer', now + 9)] },
    ]);
    expect(said(await run(api, { continue: T }))).toEqual(['still busy', 'your answer']);
  });

  test('reports finished and failed tools once', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const use = { messageID: 'a1', role: 'assistant', createdAt: at(11), content: ['t1', 't2'].map((id) => ({ type: 'tool_use', id, name: id, input: {}, blockState: 'complete' })) };
    const results = (second: string) => ({ messageID: 'r1', role: 'user', createdAt: at(12), content: [
      { type: 'tool_result', toolUseID: 't1', run: { status: 'done', result: 'ok' } },
      { type: 'tool_result', toolUseID: 't2', run: { status: second, error: 'boom' } },
    ] });
    const { api } = fakeApi([
      { state: 'working', stateAt: 11, messages: [prompt, use, results('in-progress')] },
      { state: 'idle', stateAt: 15, messages: [prompt, use, results('error')] },
    ]);
    const out = await run(api);
    expect(out.filter((m) => m.type === 'user').flatMap((m) => (m.message!.content as any[]).map((b) => [b.tool_use_id, b.content]))).toEqual([['t1', 'ok'], ['t2', 'boom']]);
  });

  test('passes on the token usage of each reply', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const reply = { ...text('a1', 'assistant', 'done', 11), usage: { inputTokens: 5, outputTokens: 7, cacheCreationInputTokens: null, cacheReadInputTokens: 90 } };
    const out = await run(fakeApi([{ state: 'idle', stateAt: 12, messages: [prompt, reply] }]).api);
    const turn = new TurnUsage();
    for (const message of out) turn.add(message);
    expect(turn.toAcp()).toEqual({ inputTokens: 5, outputTokens: 7, cachedReadTokens: 90, totalTokens: 102 });
  });

  test('reports an error state, and stops when cancelled', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    expect((await run(fakeApi([{ state: 'error', stateAt: 12, messages: [prompt] }]).api)).at(-1)).toMatchObject({ is_error: true, subtype: 'error_during_execution' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(run(fakeApi([{ state: 'working', stateAt: 11, messages: [prompt] }]).api, {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('refuses images instead of dropping them, and never repeats a failed create', async () => {
    const image = fakeApi([]);
    await expect(run(image.api, {}, undefined, [{ type: 'image' }])).rejects.toThrow('Images are not supported');
    expect(image.calls).toEqual([]);
    const failing = fakeApi([], { fail: 1 });
    await expect(run(failing.api, { project: 'me/repo' })).rejects.toThrow('503');
    expect(failing.calls).toHaveLength(1);
  });
});

test('matches a repository across remote URL styles', async () => {
  expect(repositoryKey('git@github.com:Me/Repo.git')).toBe(repositoryKey('https://github.com/me/repo'));
  const { api } = fakeApi([], { projects: [{ id: 'p1', repository: { url: 'https://github.com/me/repo' } }], fail: 1 });
  expect(await api.projectForRepository('ssh://git@github.com/me/repo.git')).toBe('p1');
});

test('reads a long thread once, then only its last pages, with cursors the API issued', async () => {
  const all = Array.from({ length: 1_000 }, (_, i) => text(`m${i}`, 'assistant', `m${i}`, i));
  const { api, calls, issued } = fakeApi([{ state: 'idle', stateAt: 1, messages: all.slice(0, 750) }, { state: 'idle', stateAt: 2, messages: all }]);
  await api.thread(T);
  expect(await api.tail(T)).toHaveLength(750);
  calls.length = 0;
  expect(await api.tail(T)).toHaveLength(150);
  expect(calls).toHaveLength(2);
  await api.thread(T);
  expect((await api.tail(T)).map((message) => message.protocolMessageID)).toEqual(all.slice(600).map((message) => message.messageID));
  issued.clear();
  expect(await api.tail(T)).toHaveLength(1_000);
});

/** Serves each event stream connection from a script; `hold` keeps the last one open until aborted. */
function fakeEventApi(connections: unknown[][], options: { hold?: boolean } = {}) {
  const calls: { path: string; method: string; cursor: string | null }[] = [];
  const encoder = new TextEncoder();
  let connection = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/api/v2', '');
    calls.push({ path, method: init.method ?? 'GET', cursor: searchParams.get('cursor') });
    if (init.method === 'POST') return Response.json(path === '/threads' ? { thread: { id: T } } : path.endsWith('/interrupt') ? {} : { messageID: 'mine' });
    if (path.endsWith('/messages')) return Response.json({ messages: [], eventCursor: 5 });
    const events = connections[connection++] ?? [];
    const last = connection >= connections.length;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          const id = (event as { cursor?: number }).cursor;
          controller.enqueue(encoder.encode(`${id === undefined ? '' : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`));
        }
        if (last && options.hold) init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        else controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  return { api: new AmpApi(() => 'secret', fetcher), calls };
}

const event = (cursor: number, message: object) => ({ type: 'message', cursor, message });

describe('API transport over the event stream', () => {
  test('follows a turn across reconnects, from the cursor read before posting', async () => {
    const { api, calls } = fakeEventApi([
      [
        event(6, text('mine', 'user', 'hi', 10)),
        event(7, text('a1', 'assistant', 'fir', 11, 'streaming')),
        { type: 'agent_state', state: 'working' },
        { type: 'ready', cursor: 7 },
        event(7, { ...text('a1', 'assistant', 'first', 11), stopReason: 'tool_use' }),
      ],
      [
        { type: 'agent_state', state: 'working' },
        { type: 'ready', cursor: 7 },
        { type: 'heartbeat' },
        event(8, { ...text('a2', 'assistant', 'second', 12), stopReason: 'end_turn' }),
        { type: 'agent_state', state: 'idle' },
      ],
    ]);
    const out = await run(api, { continue: T });
    expect(said(out)).toEqual(['first', 'second']);
    expect(out.find((m) => m.type === 'assistant' && (m.message as any).stop_reason === 'end_turn')).toBeDefined();
    expect(out.at(-1)).toMatchObject({ type: 'result', is_error: false });
    expect(calls.map((call) => [call.method, call.path, call.cursor])).toEqual([
      ['GET', `/threads/${T}/messages`, null],
      ['POST', `/threads/${T}/messages`, null],
      ['GET', `/threads/${T}/events`, '5'],
      ['GET', `/threads/${T}/events`, '7'],
    ]);
  });

  test('ignores the idle state that predates the prompt', async () => {
    const { api } = fakeEventApi([[
      { type: 'agent_state', state: 'idle' },
      { type: 'ready', cursor: 5 },
      event(6, text('mine', 'user', 'hi', 10)),
      { type: 'agent_state', state: 'working' },
      event(7, { ...text('a1', 'assistant', 'answer', 11), stopReason: 'end_turn' }),
      { type: 'agent_state', state: 'idle' },
    ]]);
    expect(said(await run(api, { continue: T }))).toEqual(['answer']);
  });

  test('finishes a turn that ended before the stream connected', async () => {
    const { api } = fakeEventApi([[
      event(1, text('u1', 'user', 'hi', 10)),
      event(2, { ...text('a1', 'assistant', 'done', 11), stopReason: 'end_turn' }),
      { type: 'agent_state', state: 'idle' },
      { type: 'ready', cursor: 2 },
    ]]);
    const out = await run(api);
    expect(said(out)).toEqual(['done']);
    expect(out.at(-1)).toMatchObject({ type: 'result', is_error: false });
  });

  test('reports an error state', async () => {
    const { api } = fakeEventApi([[
      { type: 'ready', cursor: 5 },
      event(6, text('mine', 'user', 'hi', 10)),
      { type: 'agent_state', state: 'error', error: 'model overloaded' },
    ]]);
    expect((await run(api, { continue: T })).at(-1)).toMatchObject({ is_error: true, error: 'Amp stopped this turn: model overloaded' });
  });

  test('interrupts the turn in Amp when the client cancels', async () => {
    const { api, calls } = fakeEventApi([[{ type: 'ready', cursor: 5 }, event(6, text('mine', 'user', 'hi', 10))]], { hold: true });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await run(api, { continue: T }, controller.signal).catch(() => {});
    expect(calls.some((call) => call.method === 'POST' && call.path === `/threads/${T}/interrupt`)).toBe(true);
  });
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
