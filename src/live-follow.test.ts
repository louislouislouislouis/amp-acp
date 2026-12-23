import { describe, expect, test } from 'bun:test';
import { ThreadEventsError, type ThreadEvent } from './amp-events.js';
import { spaceChatView } from './shared-threads.js';
import { classifyAgentState, quoteOutsideMessage, StreamFollower, StreamLiveFollow, ThreadFollower, type Follow, type FollowSink, type ThreadSnapshot } from './live-follow.js';

const at = (ms: number) => new Date(ms).toISOString();
const text = (id: string, role: string, value: string, ms: number, extra = {}) =>
  ({ protocolMessageID: id, role, createdAt: at(ms), content: [{ type: 'text', text: value }], ...extra });

function setup(initial: ThreadSnapshot, start = 1_000) {
  let clock = start;
  let reads = 0;
  let snapshot = initial;
  const log: string[] = [];
  const follower = new ThreadFollower('T-1', {
    probe: async () => new Map(),
    read: async () => { reads++; return snapshot; },
  }, {
    update: async (u) => {
      const c = (u as { content?: { text?: string } }).content;
      log.push(`${u.sessionUpdate}:${c?.text ?? (u as { toolCallId?: string }).toolCallId ?? ''}`);
    },
    state: async (s) => { log.push(`state:${s}`); },
  }, () => clock);
  return {
    follower, log,
    reads: () => reads,
    set: (next: ThreadSnapshot) => { snapshot = next; },
    advance: (ms: number) => { clock += ms; },
  };
}

const old = [text('m1', 'user', 'old question', 10), text('m2', 'assistant', 'old answer', 20)];

describe('ThreadFollower', () => {
  test('stays silent for existing history and does not re-read an unchanged thread', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    await t.follower.tick('a');
    expect(t.log).toEqual([]);
    expect(t.reads()).toBe(1);
  });

  test('reports a turn Amp started: running, messages once, then idle', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    const woke = [...old, text('m3', 'user', 'scheduled run', 2_000)];
    t.set({ messages: woke, agentState: 'streaming' });
    await t.follower.tick('b');
    t.set({ messages: [...woke, text('m4', 'assistant', 'all clear', 3_000)], agentState: 'idle' });
    await t.follower.tick('c');
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> scheduled run\n\n', 'agent_message_chunk:all clear', 'state:idle']);
  });

  test('a turn that finished between polls still opens and closes a run', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.set({ messages: [...old, text('m3', 'assistant', 'quick', 2_000)], agentState: 'idle' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:quick', 'state:idle']);
  });

  test('keeps reading while Amp works, even when the listing marker is unchanged, but shows nothing invisible', async () => {
    const t = setup({ messages: old, agentState: 'streaming' });
    await t.follower.tick('a');
    t.set({ messages: [...old, text('m3', 'assistant', 'done', 2_000)], agentState: 'idle' });
    await t.follower.tick('a');
    expect(t.reads()).toBe(2);
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:done', 'state:idle']);
  });

  test('holds a partial assistant message until it is complete', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.set({ messages: [...old, text('m3', 'assistant', 'hal', 2_000, { state: { type: 'streaming' } })], agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual([]);
    t.set({ messages: [...old, text('m3', 'assistant', 'half no more', 2_000, { state: { type: 'complete' } })], agentState: 'idle' });
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:half no more', 'state:idle']);
  });

  test('reports a tool result once, when it finishes, including failures', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    const call = { protocolMessageID: 'm3', role: 'assistant', createdAt: at(2_000), content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'ls' } }] };
    const result = (run: unknown) => ({ protocolMessageID: 'm4', role: 'user', createdAt: at(2_100), content: [{ type: 'tool_result', toolUseID: 'tool1', run }] });
    t.set({ messages: [...old, call, result({ status: 'in-progress' })], agentState: 'running-tools' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'tool_call:tool1']);
    t.set({ messages: [...old, call, result({ status: 'error', error: { message: 'boom' } })], agentState: 'idle' });
    await t.follower.tick('c');
    await t.follower.tick('d');
    expect(t.log).toEqual(['state:running', 'tool_call:tool1', 'tool_call_update:tool1', 'state:idle']);
  });

  test('surfaces an approval and then continues', async () => {
    const t = setup({ messages: old, agentState: 'awaiting-approval' });
    await t.follower.tick('a');
    t.set({ messages: old, agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'state:requires_action', 'state:running']);
  });

  test('does not repeat the client\'s own turn, but keeps work that starts right after it', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.follower.beginOwnTurn();
    const own = [...old, text('m3', 'user', 'mine', 2_000), text('m4', 'assistant', 'reply', 2_500)];
    t.set({ messages: own, agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual([]);
    t.advance(2_000);
    t.follower.endOwnTurn();
    t.set({ messages: [...own, text('m5', 'user', 'github event', 4_000)], agentState: 'streaming' });
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> github event\n\n']);
  });

  test('ignores a thread missing from the listing', async () => {
    const t = setup({ messages: old, agentState: 'streaming' });
    await t.follower.tick(undefined);
    expect(t.reads()).toBe(0);
  });

  test('shows resolved author names on polled outside messages and fails open on errors', async () => {
    let clock = 1_000;
    let snapshot: ThreadSnapshot = { messages: old, agentState: 'idle' };
    const log: string[] = [];
    const follower = new ThreadFollower('T-space', {
      probe: async () => new Map(),
      read: async () => snapshot,
    }, {
      update: async (u) => {
        const c = (u as { content?: { text?: string } }).content;
        log.push(`${u.sessionUpdate}:${c?.text ?? ''}`);
      },
      state: async (s) => { log.push(`state:${s}`); },
      author: async (msg) => {
        if (msg.protocolMessageID === 'm4') throw new Error('boom');
        return msg.protocolMessageID === 'm3' ? 'Erik Ziegler' : undefined;
      },
    }, () => clock);

    await follower.tick('a');
    snapshot = {
      messages: [...old, text('m3', 'user', 'From Amp', 2_000), text('m4', 'user', 'Errored lookup', 2_100)],
      agentState: 'idle',
    };
    await follower.tick('b');

    expect(log).toEqual([
      'state:running',
      'agent_message_chunk:> **Erik Ziegler**\n>\n> From Amp\n\n',
      'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> Errored lookup\n\n',
      'state:idle',
    ]);
  });
});

test('classifies agent states', () => {
  expect(classifyAgentState(undefined)).toBe('idle');
  expect(classifyAgentState('idle')).toBe('idle');
  expect(classifyAgentState('streaming')).toBe('running');
  expect(classifyAgentState('running-tools')).toBe('running');
  expect(classifyAgentState('awaiting-approval')).toBe('requires_action');
});

test('shortens a very long outside message', () => {
  const update = quoteOutsideMessage({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x'.repeat(5_000) } });
  const { text: shown } = (update as { content: { text: string } }).content;
  expect(shown.length).toBeLessThan(1_600);
  expect(shown).toContain('…');
});

test('uses a resolved author heading when provided, and falls back to the generic label', () => {
  const named = quoteOutsideMessage(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hello' } },
    'Robert Ziegler',
  );
  expect((named as { content: { text: string } }).content.text).toBe('> **Robert Ziegler**\n>\n> Hello\n\n');

  const self = quoteOutsideMessage(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi from web' } },
    'Louis Lombard (via Amp)',
  );
  expect((self as { content: { text: string } }).content.text).toBe('> **Louis Lombard (via Amp)**\n>\n> Hi from web\n\n');

  const fallback = quoteOutsideMessage(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi' } },
    '   ',
  );
  expect((fallback as { content: { text: string } }).content.text).toBe('> **Sent to Amp outside this app**\n>\n> Hi\n\n');
});

describe('stream follower', () => {
  const message = (id: string, role: string, value: string, ms: number, extra = {}) =>
    ({ type: 'message', cursor: 1, message: { messageID: id, role, createdAt: at(ms), content: [{ type: 'text', text: value }], ...extra } }) as ThreadEvent;

  /** Emits the events, then waits until stopped, like an open stream. */
  function source(events: ThreadEvent[], options: { missing?: boolean } = {}) {
    const cursors: (number | undefined)[] = [];
    return {
      cursors,
      eventCursor: async () => {
        if (options.missing) throw new ThreadEventsError(404, 'no event stream');
        return 42;
      },
      async *events(_threadId: string, { cursor, signal }: { cursor?: number; signal: AbortSignal }) {
        cursors.push(cursor);
        for (const event of events) yield event;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    };
  }

  function sink() {
    const log: string[] = [];
    const value: FollowSink = {
      update: async (u) => {
        const c = (u as { content?: { text?: string } }).content;
        log.push(`${u.sessionUpdate}:${c?.text ?? ''}`);
      },
      state: async (s) => { log.push(`state:${s}`); },
    };
    return { log, value };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test('shows new messages once, from the current cursor, and quotes other people', async () => {
    const events = source([
      { type: 'agent_state', state: 'working' },
      { type: 'ready', cursor: 42 },
      message('u1', 'user', 'Can you check?', 5_000),
      message('a1', 'assistant', 'Chec', 5_100, { content: [{ type: 'text', text: 'Chec', blockState: 'streaming' }] }),
      message('a1', 'assistant', 'Checked.', 5_100),
      message('a1', 'assistant', 'Checked.', 5_100),
      { type: 'agent_state', state: 'idle' },
    ]);
    const { log, value } = sink();
    const follower = new StreamFollower('T-1', events, value, () => {});
    void follower.run();
    await settle();
    follower.stop();
    expect(events.cursors).toEqual([42]);
    expect(log).toEqual([
      'state:running',
      'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> Can you check?\n\n',
      'agent_message_chunk:Checked.',
      'state:idle',
    ]);
  });

  test('opens no burst when only a worker report reaches a Space chat', async () => {
    const events = source([
      { type: 'agent_state', state: 'working' },
      { type: 'message', cursor: 2, message: { messageID: 'M-w1', role: 'user', createdAt: at(5_000), content: [
        { type: 'text', text: 'Worker report from https://ampcode.com/threads/T-1: A person wrote to the worker.' },
        { type: 'text', text: 'Sent by thread `T-1`', hidden: true },
      ] } } as ThreadEvent,
      { type: 'message', cursor: 3, message: { messageID: 'M-a1', role: 'assistant', createdAt: at(5_100), content: [
        { type: 'thinking', thinking: 'Nothing to post.' },
        { type: 'tool_use', id: 'status-1', name: 'set_thread_status', input: { status: 'Read report' } },
      ] } } as ThreadEvent,
      { type: 'agent_state', state: 'idle' },
    ]);
    const { log, value } = sink();
    const follower = new StreamFollower('T-1', events, { ...value, view: spaceChatView(true) }, () => {});
    void follower.run();
    await settle();
    follower.stop();
    expect(log).toEqual([]);
  });

  test('still reports an approval that Amp waits for', async () => {
    const events = source([{ type: 'agent_state', state: 'awaiting-approval' }, { type: 'agent_state', state: 'idle' }]);
    const { log, value } = sink();
    const follower = new StreamFollower('T-1', events, value, () => {});
    void follower.run();
    await settle();
    follower.stop();
    expect(log).toEqual(['state:requires_action', 'state:idle']);
  });

  test('skips a message the client posted and shows only Space posts', async () => {
    const events = source([
      message('M-mine', 'user', 'Hello team', 5_000),
      { type: 'message', cursor: 2, message: { messageID: 'M-a1', role: 'assistant', createdAt: at(5_100), content: [{ type: 'tool_use', id: 'post-1', name: 'post', input: { text: 'Hi Louis.' } }, { type: 'text', text: 'Replied to Louis.' }] } } as ThreadEvent,
      { type: 'message', cursor: 3, message: { messageID: 'M-r1', role: 'user', createdAt: at(5_200), content: [{ type: 'tool_result', toolUseID: 'post-1', run: { status: 'done' } }] } } as ThreadEvent,
    ]);
    const { log, value } = sink();
    const follower = new StreamFollower('T-1', events, { ...value, view: spaceChatView(true) }, () => {});
    follower.skip('M-mine');
    void follower.run();
    await settle();
    follower.stop();
    expect(log).toEqual(['state:running', 'agent_message_chunk:Hi Louis.']);
  });

  test('stays quiet during the client\'s own turn and skips what it streamed', async () => {
    let clock = 1_000;
    const events: ThreadEvent[] = [];
    let push: (() => void) | undefined;
    const live = {
      eventCursor: async () => 1,
      async *events(_id: string, { signal }: { cursor?: number; signal: AbortSignal }) {
        for (;;) {
          while (events.length > 0) yield events.shift()!;
          await new Promise<void>((resolve) => { push = resolve; signal.addEventListener('abort', () => resolve(), { once: true }); });
          if (signal.aborted) return;
        }
      },
    };
    const send = async (...next: ThreadEvent[]) => { events.push(...next); push?.(); await settle(); };
    const { log, value } = sink();
    const follower = new StreamFollower('T-1', live, value, () => {}, () => clock);
    void follower.run();
    await settle();
    follower.beginOwnTurn();
    await send({ type: 'agent_state', state: 'working' }, message('mine', 'user', 'Go', 1_500), message('a1', 'assistant', 'Done', 1_600));
    clock = 2_000;
    follower.endOwnTurn();
    await send(message('a1', 'assistant', 'Done', 1_600), message('late', 'assistant', 'Late copy', 1_900), message('u2', 'user', 'Thanks', 2_500));
    follower.stop();
    expect(log).toEqual(['state:running', 'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> Thanks\n\n']);
  });

  test('falls back to polling for a thread without an event stream', async () => {
    const followed: string[] = [];
    const fallback: Follow = {
      follow: (sessionId, threadId) => { followed.push(`${sessionId}:${threadId}`); return { threadId, beginOwnTurn() {}, endOwnTurn() {} }; },
      get: () => undefined,
      stop: () => {},
    };
    const live = new StreamLiveFollow(source([], { missing: true }), fallback);
    live.follow('S-1', 'T-local', sink().value);
    await settle();
    expect(followed).toEqual(['S-1:T-local']);
  });

  test('shows resolved author names on Space chat SSE posts and skips author lookup for hidden reports', async () => {
    const lookedUp: string[] = [];
    const events = source([
      { type: 'agent_state', state: 'working' },
      { type: 'message', cursor: 2, message: { messageID: 'M-report', role: 'user', createdAt: at(5_000), content: [
        { type: 'text', text: 'Worker report from https://ampcode.com/threads/T-1: done.' },
        { type: 'text', text: 'Sent by thread `T-1`', hidden: true },
      ] } } as ThreadEvent,
      { type: 'message', cursor: 3, message: { messageID: 'M-rob', role: 'user', createdAt: at(5_100), content: [
        { type: 'text', text: 'Can we ship today?' },
        { type: 'text', text: '<post id="M-rob" />', hidden: true },
      ] } } as ThreadEvent,
      { type: 'message', cursor: 4, message: { messageID: 'M-fail', role: 'user', createdAt: at(5_200), content: [
        { type: 'text', text: 'Fallback test' },
        { type: 'text', text: '<post id="M-fail" />', hidden: true },
      ] } } as ThreadEvent,
      { type: 'message', cursor: 5, message: { messageID: 'M-bot', role: 'assistant', createdAt: at(5_300), content: [
        { type: 'tool_use', id: 'p-1', name: 'post', input: { text: 'Sure!' } },
      ] } } as ThreadEvent,
      { type: 'agent_state', state: 'idle' },
    ]);
    const { log, value } = sink();
    const follower = new StreamFollower('T-space', events, {
      ...value,
      view: spaceChatView(true),
      author: async (msg) => {
        const id = String((msg as { messageID?: string }).messageID ?? '');
        lookedUp.push(id);
        if (id === 'M-fail') throw new Error('network down');
        return id === 'M-rob' ? 'Robert Ziegler' : undefined;
      },
    }, () => {});
    void follower.run();
    await settle();
    follower.stop();

    expect(lookedUp).toEqual(['M-rob', 'M-fail']);
    expect(log).toEqual([
      'state:running',
      'agent_message_chunk:> **Robert Ziegler**\n>\n> Can we ship today?\n\n',
      'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> Fallback test\n\n',
      'agent_message_chunk:Sure!',
      'state:idle',
    ]);
  });
});
