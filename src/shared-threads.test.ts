import type { SessionNotification } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpClient } from './acp-client.js';
import type { AmpExecutionRequest, AmpStreamMessage, AmpTransport } from './amp-transport.js';
import { AmpAcpAgent } from './server.js';
import { executorForThread, findSharedThreads, sharedThreadsQuery, spaceIds, spacePostsAsText, type ThreadSearch } from './shared-threads.js';
import type { ExportedThread } from './thread-history.js';

const sharedId = 'T-11111111-1111-4111-8111-111111111111';
const ownId = 'T-22222222-2222-4222-8222-222222222222';
const continuationId = 'T-33333333-3333-4333-8333-333333333333';

const spaceThread: ExportedThread = {
  title: 'Pilot Readiness',
  updatedAt: '2026-12-22T14:52:15.045Z',
  messages: [
    {
      role: 'user',
      content: [{ type: 'text', text: 'Draft the email' }, { type: 'text', text: '<post id="M-0" />' }],
      protocolMessageID: 'M-1',
    },
    {
      role: 'assistant',
      protocolMessageID: 'M-2',
      content: [
        { type: 'tool_use', id: 'TU-post', name: 'post', input: { text: 'Here is the email.' } },
        { type: 'tool_use', id: 'TU-status', name: 'set_thread_status', input: { status: 'Drafting' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', toolUseID: 'TU-post', run: { status: 'done', result: 'Posted.' } },
        { type: 'tool_result', toolUseID: 'TU-status', run: { status: 'done', result: 'Status published.' } },
      ],
    },
  ],
};

describe('shared thread helpers', () => {
  it('reads the search query from the environment value', () => {
    expect(sharedThreadsQuery(undefined)).toBeUndefined();
    expect(sharedThreadsQuery(' ')).toBeUndefined();
    expect(sharedThreadsQuery('0')).toBeUndefined();
    expect(sharedThreadsQuery('1')).toBe('after:14d');
    expect(sharedThreadsQuery(' author:robert ')).toBe('author:robert');
  });

  it('drops threads the user created', async () => {
    const queries: string[] = [];
    const search: ThreadSearch = async (query) => {
      queries.push(query);
      return query.endsWith('author:me')
        ? [{ id: ownId }]
        : [{ id: sharedId, title: 'Pilot Readiness' }, { id: ownId, title: 'Mine' }, { id: 'not-a-thread' }];
    };
    expect(await findSharedThreads(search, 'after:7d', 10)).toEqual([{ id: sharedId, title: 'Pilot Readiness' }]);
    expect(queries.sort()).toEqual(['after:7d', 'after:7d author:me']);
  });

  it('turns Space posts into agent text and drops their results and markers', () => {
    const [prompt, assistant, results] = spacePostsAsText(spaceThread.messages);
    expect(prompt!.content).toEqual([{ type: 'text', text: 'Draft the email' }]);
    expect(assistant!.content).toEqual([
      { type: 'text', text: 'Here is the email.' },
      { type: 'tool_use', id: 'TU-status', name: 'set_thread_status', input: { status: 'Drafting' } },
    ]);
    expect(results!.content).toEqual([
      { type: 'tool_result', toolUseID: 'TU-status', run: { status: 'done', result: 'Status published.' } },
    ]);
  });
});

describe('sessions over shared threads', () => {
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;
  const originalShared = process.env.AMP_ACP_SHARED_THREADS;
  let updates: SessionNotification[];
  let executions: AmpExecutionRequest[];
  let exported: string[];

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-shared-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
    updates = [];
    executions = [];
    exported = [];
  });

  afterEach(() => {
    process.env.AMP_ACP_STATE_DIR = originalStateDir;
    if (originalShared === undefined) delete process.env.AMP_ACP_SHARED_THREADS;
    else process.env.AMP_ACP_SHARED_THREADS = originalShared;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function createAgent() {
    const client = {
      sessionUpdate: async (notification: SessionNotification) => { updates.push(notification); },
      notify: async () => {},
    } as unknown as AcpClient;
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request): AsyncIterable<AmpStreamMessage> {
        executions.push(request);
        yield { type: 'system', subtype: 'init', session_id: continuationId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    return new AmpAcpAgent(client, transport, {
      exportThread: async (threadId) => {
        exported.push(threadId);
        return threadId === sharedId ? spaceThread : { title: 'Follow-up', messages: [{ role: 'user', content: [{ type: 'text', text: 'Next' }] }] };
      },
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
      searchThreads: async (query) => (query.endsWith('author:me') ? [] : [
        { id: sharedId, title: 'Pilot Readiness', updatedAt: '2026-12-22T14:52:15.045Z' },
      ]),
    });
  }

  it('lists shared threads only when enabled', async () => {
    delete process.env.AMP_ACP_SHARED_THREADS;
    expect((await createAgent().listSessions({ cwd: '/work' })).sessions).toEqual([]);

    process.env.AMP_ACP_SHARED_THREADS = 'author:robert';
    expect((await createAgent().listSessions({ cwd: '/work' })).sessions).toEqual([{
      sessionId: sharedId,
      cwd: '/work',
      title: 'Shared: Pilot Readiness',
      updatedAt: '2026-12-22T14:52:15.045Z',
    }]);
  });

  it('loads a shared thread without a mapping and replays it read-only', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: sharedId, cwd: '/work', mcpServers: [] });

    expect(exported).toEqual([sharedId]);
    const texts = updates.flatMap(({ update }) =>
      'content' in update && update.content && 'text' in update.content ? [`${update.sessionUpdate}:${update.content.text}`] : []);
    expect(texts).toEqual(['user_message_chunk:Draft the email', 'agent_message_chunk:Here is the email.']);
    expect(updates.find(({ update }) => update.sessionUpdate === 'session_info_update')?.update)
      .toMatchObject({ title: 'Shared: Pilot Readiness' });
    expect(executions).toEqual([]);
  });

  it('runs turns in a new thread that references the shared one', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: sharedId, cwd: '/work', mcpServers: [] });

    await agent.prompt({ sessionId: sharedId, prompt: [{ type: 'text', text: 'Shorten it' }] });
    await agent.prompt({ sessionId: sharedId, prompt: [{ type: 'text', text: 'Thanks' }] });

    expect(executions[0]!.options.continue).toBeUndefined();
    expect(executions[0]!.prompt).toStartWith(`Continue from the Amp thread https://ampcode.com/threads/${sharedId}.`);
    expect(executions[0]!.prompt).toEndWith('Shorten it');
    expect(executions[1]!.options.continue).toBe(continuationId);
    expect(executions[1]!.prompt).toBe('Thanks');
    expect(executions.some((execution) => execution.options.continue === sharedId)).toBe(false);
  });

  it('restores the continuation after a restart and replays both threads', async () => {
    const first = createAgent();
    await first.loadSession({ sessionId: sharedId, cwd: '/work', mcpServers: [] });
    await first.prompt({ sessionId: sharedId, prompt: [{ type: 'text', text: 'Shorten it' }] });

    exported = [];
    const second = createAgent();
    await second.loadSession({ sessionId: sharedId, cwd: '/work', mcpServers: [] });
    expect(exported).toEqual([sharedId, continuationId]);
    expect(updates.findLast(({ update }) => update.sessionUpdate === 'session_info_update')?.update)
      .toMatchObject({ title: 'Shared: Pilot Readiness' });

    await second.prompt({ sessionId: sharedId, prompt: [{ type: 'text', text: 'Again' }] });
    expect(executions.at(-1)!.options.continue).toBe(continuationId);
    expect(executions.at(-1)!.prompt).toBe('Again');
  });

  it('resumes a shared thread and deletes only the local record', async () => {
    process.env.AMP_ACP_SHARED_THREADS = '1';
    const agent = createAgent();
    await agent.resumeSession({ sessionId: sharedId, cwd: '/work' });
    await agent.prompt({ sessionId: sharedId, prompt: [{ type: 'text', text: 'Go' }] });
    expect(fs.existsSync(path.join(stateDir, 'sessions', `${sharedId}.json`))).toBe(true);

    const listed = await agent.listSessions({ cwd: '/work' });
    expect(listed.sessions.map((session) => session.sessionId)).toEqual([sharedId]);

    await agent.deleteSession({ sessionId: sharedId });
    expect(fs.existsSync(path.join(stateDir, 'sessions', `${sharedId}.json`))).toBe(false);
  });
});

describe('Space threads', () => {
  const spaceId = 'T-44444444-4444-4444-8444-444444444444';
  const mineId = 'T-55555555-5555-4555-8555-555555555555';
  const theirsId = 'T-66666666-6666-4666-8666-666666666666';
  const newId = 'T-77777777-7777-4777-8777-777777777777';
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;
  const originalSpaces = process.env.AMP_ACP_SPACES;
  let executions: { via: 'cli' | 'orb'; request: AmpExecutionRequest }[];
  let exported: string[];
  let queries: string[];

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-spaces-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
    process.env.AMP_ACP_SPACES = `https://ampcode.com/threads/${spaceId}`;
    executions = [];
    exported = [];
    queries = [];
  });

  afterEach(() => {
    process.env.AMP_ACP_STATE_DIR = originalStateDir;
    if (originalSpaces === undefined) delete process.env.AMP_ACP_SPACES;
    else process.env.AMP_ACP_SPACES = originalSpaces;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function fakeTransport(via: 'cli' | 'orb'): AmpTransport {
    return {
      name: via === 'cli' ? 'cli' : 'sdk',
      async *execute(request): AsyncIterable<AmpStreamMessage> {
        executions.push({ via, request });
        const threadId = typeof request.options.continue === 'string' ? request.options.continue : newId;
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
  }

  function createAgent(owned = new Set([mineId])) {
    const client = { sessionUpdate: async () => {}, notify: async () => {} } as unknown as AcpClient;
    return new AmpAcpAgent(client, fakeTransport('cli'), {
      orbTransport: fakeTransport('orb'),
      exportThread: async (threadId) => {
        exported.push(threadId);
        return {
          title: threadId === spaceId ? 'voize OS France' : 'Some work',
          executorType: threadId === spaceId ? 'virtual' : 'sandbox',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        };
      },
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
      searchThreads: async (query) => {
        queries.push(query);
        if (query === `id:${spaceId}`) return [{ id: spaceId, title: 'voize OS France', updatedAt: '2026-12-23T12:24:52.466Z' }];
        if (query === `parent:${spaceId}`) return [{ id: mineId, title: 'Anne Boivent setup' }, { id: theirsId, title: 'NETFactu usage' }];
        if (query === `parent:${spaceId} author:me`) return [{ id: mineId }];
        const id = query.match(/^id:(\S+) author:me$/)?.[1];
        return id && owned.has(id) ? [{ id }] : [];
      },
    });
  }

  it('reads Space IDs from IDs or URLs', () => {
    expect(spaceIds('')).toEqual([]);
    expect(spaceIds(`https://ampcode.com/threads/${spaceId}, ${mineId} ${spaceId}`)).toEqual([spaceId, mineId]);
    expect(executorForThread('sandbox')).toBe('orb');
    expect(executorForThread('local-client')).toBe('local');
    expect(executorForThread('virtual')).toBeUndefined();
  });

  it('lists a Space and its threads under one title prefix', async () => {
    const { sessions } = await createAgent().listSessions({ cwd: '/work' });
    expect(sessions).toEqual([
      {
        sessionId: spaceId,
        cwd: '/work',
        title: 'voize OS France · Space (read-only)',
        updatedAt: '2026-12-23T12:24:52.466Z',
        _meta: { amp: { spaceId, spaceTitle: 'voize OS France', kind: 'space', owned: false } },
      },
      {
        sessionId: mineId,
        cwd: '/work',
        title: 'voize OS France › Anne Boivent setup',
        _meta: { amp: { spaceId, spaceTitle: 'voize OS France', kind: 'thread', owned: true } },
      },
      {
        sessionId: theirsId,
        cwd: '/work',
        title: 'voize OS France › NETFactu usage (read-only)',
        _meta: { amp: { spaceId, spaceTitle: 'voize OS France', kind: 'thread', owned: false } },
      },
    ]);
  });

  it('continues a Space thread the user owns in place, on its orb', async () => {
    const agent = createAgent();
    await agent.listSessions({ cwd: '/work' });
    await agent.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    await agent.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'Go on' }] });

    expect(executions).toHaveLength(1);
    expect(executions[0]!.via).toBe('cli');
    expect(executions[0]!.request.options).toMatchObject({ continue: mineId, executor: 'orb' });
    expect(executions[0]!.request.prompt).toBe('Go on');

    exported = [];
    const restarted = createAgent();
    await restarted.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    expect(exported).toEqual([mineId]);
    await restarted.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'More' }] });
    expect(executions.at(-1)!.request.options).toMatchObject({ continue: mineId, executor: 'orb' });
  });

  it('keeps other users\' threads and the Space read-only', async () => {
    const agent = createAgent(new Set([mineId, spaceId]));
    for (const id of [theirsId, spaceId]) {
      await agent.loadSession({ sessionId: id, cwd: '/work', mcpServers: [] });
      await agent.prompt({ sessionId: id, prompt: [{ type: 'text', text: 'Hello' }] });
    }
    expect(executions.map(({ via, request }) => [via, request.options.continue])).toEqual([['cli', undefined], ['cli', undefined]]);
    expect(executions.every(({ request }) => request.prompt.startsWith('Continue from the Amp thread'))).toBe(true);
  });

  it('refuses a stored in-place session once the thread is no longer the user\'s', async () => {
    const first = createAgent();
    await first.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });

    const second = createAgent(new Set());
    await second.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    await expect(second.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'Go' }] })).rejects.toThrow('Refusing to write');
    expect(executions).toEqual([]);
  });
});
