import type { SessionNotification } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpClient } from './acp-client.js';
import type { AmpExecutionRequest, AmpStreamMessage, AmpTransport } from './amp-transport.js';
import { AmpAcpAgent } from './server.js';
import { findSharedThreads, sharedThreadsQuery, spacePostsAsText, type ThreadSearch } from './shared-threads.js';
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
