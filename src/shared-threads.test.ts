import type { SessionNotification } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpClient } from './acp-client.js';
import type { AmpExecutionRequest, AmpStreamMessage, AmpTransport } from './amp-transport.js';
import { AmpAcpAgent } from './server.js';
import { executorForThread, findSharedThreads, sharedThreadsQuery, spaceConfigs, spaceIds, spacePostsAsText, type ThreadSearch } from './shared-threads.js';
import { SpaceChatAuthorResolver, type MessageAuthorLookup } from './space-chat-authors.js';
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

  it('keeps only posts by people in a Space chat, not worker reports or setup messages', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'The user just created this Space.', hidden: true }] },
      { role: 'user', content: [
        { type: 'text', text: 'Can we ship on Friday?' },
        { type: 'text', text: '<post id="M-0000000000000000000002" />', hidden: true },
      ] },
      { role: 'user', content: [
        { type: 'text', text: 'Worker report from https://ampcode.com/threads/T-1: A person wrote to the worker.' },
        { type: 'text', text: 'Sent by thread `T-1` titled "Fix"', hidden: true },
      ] },
      { role: 'user', content: [{ type: 'tool_result', toolUseID: 'TU-post', run: { status: 'done' } }] },
    ];
    expect(spacePostsAsText(messages, { chat: true }).map((message) => message.content)).toEqual([
      [],
      [{ type: 'text', text: 'Can we ship on Friday?' }],
      [],
      [],
    ]);
  });

  it('keeps only the posts of a Space chat agent', () => {
    const messages = [{ role: 'assistant', content: [
      { type: 'text', text: 'Posted the draft.' },
      { type: 'tool_use', id: 'TU-post', name: 'post', input: { text: 'Here is the email.' } },
      { type: 'tool_use', id: 'TU-status', name: 'set_thread_status', input: { status: 'Done' } },
    ] }, { role: 'user', content: [{ type: 'tool_result', toolUseID: 'TU-status', run: { status: 'done' } }] }];
    const [assistant, results] = spacePostsAsText(messages, { chat: true });
    expect(assistant!.content).toEqual([{ type: 'text', text: 'Here is the email.' }]);
    expect(results!.content).toEqual([]);
    expect(spacePostsAsText(messages)[0]!.content).toEqual([
      { type: 'text', text: 'Posted the draft.' },
      { type: 'text', text: 'Here is the email.' },
      { type: 'tool_use', id: 'TU-status', name: 'set_thread_status', input: { status: 'Done' } },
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
    process.env.AMP_ACP_SHARED_THREADS = 'author:robert';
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
      resolveMessageAuthor: async () => undefined,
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
      archived: false,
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
  const t3Bridge = {
    name: 't3-code',
    command: '/Applications/T3.app/T3',
    args: ['/app/bin.mjs', 'acp-mcp-bridge'],
    env: [{ name: 'T3_ACP_MCP_ENDPOINT', value: 'http://127.0.0.1:1/mcp' }],
  };
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;
  const originalSpaces = process.env.AMP_ACP_SPACES;
  const originalChatWrite = process.env.AMP_ACP_SPACE_CHAT_WRITE;
  let posts: { spaceId: string; text: string }[];
  let executions: { via: 'cli' | 'orb'; request: AmpExecutionRequest }[];
  let exported: string[];
  let updates: SessionNotification[];
  let groups: { command: string; id: string; name: string }[];
  let threads: Record<string, ExportedThread>;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-spaces-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
    process.env.AMP_ACP_SPACES = `https://ampcode.com/threads/${spaceId}=acme/web`;
    executions = [];
    exported = [];
    updates = [];
    groups = [];
    posts = [];
    delete process.env.AMP_ACP_SPACE_CHAT_WRITE;
    const message = (role: string, text: string) => ({ role, content: [{ type: 'text', text }] });
    threads = {
      [spaceId]: { title: 'voize OS France', executorType: 'virtual', messages: [message('user', 'Hi team')] },
      [mineId]: { title: 'Anne Boivent setup', executorType: 'sandbox', messages: [message('user', 'Set it up')] },
      [theirsId]: { title: 'NETFactu usage', executorType: 'sandbox', messages: [message('user', 'Count them')] },
      [newId]: { title: 'New work', executorType: 'sandbox', messages: [message('user', 'Go'), message('assistant', 'Done')] },
    };
  });

  afterEach(() => {
    process.env.AMP_ACP_STATE_DIR = originalStateDir;
    if (originalSpaces === undefined) delete process.env.AMP_ACP_SPACES;
    else process.env.AMP_ACP_SPACES = originalSpaces;
    if (originalChatWrite === undefined) delete process.env.AMP_ACP_SPACE_CHAT_WRITE;
    else process.env.AMP_ACP_SPACE_CHAT_WRITE = originalChatWrite;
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

  function createAgent(
    owned = new Set([mineId]),
    resolveOutsideAuthor?: (threadId: string, message: { protocolMessageID?: unknown }, isSpace: boolean) => Promise<string | undefined>,
    resolveMessageAuthor: MessageAuthorLookup = async () => undefined,
  ) {
    const client = {
      sessionUpdate: async (notification: SessionNotification) => { updates.push(notification); },
      notify: async () => {},
    } as unknown as AcpClient;
    return new AmpAcpAgent(client, fakeTransport('cli'), {
      orbTransport: fakeTransport('orb'),
      exportThread: async (threadId) => {
        exported.push(threadId);
        return structuredClone(threads[threadId]!);
      },
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
      searchThreads: async (query) => {
        if (query === `id:${spaceId}`) return [{ id: spaceId, title: 'voize OS France', updatedAt: '2026-12-23T12:24:52.466Z' }];
        if (query === `parent:${spaceId}`) return [{ id: mineId, title: 'Anne Boivent setup' }, { id: theirsId, title: 'NETFactu usage' }];
        if (query === `parent:${spaceId} author:me`) return [{ id: mineId }];
        const id = query.match(/^id:(\S+) author:me$/)?.[1];
        return id && owned.has(id) ? [{ id }] : [];
      },
      groupT3Thread: async (server, group) => { groups.push({ command: server.command, id: group.id, name: group.name }); },
      postSpaceChat: async (spaceId, text) => {
        posts.push({ spaceId, text });
        return { messageId: 'M-0000000000000000000001' };
      },
      resolveMessageAuthor,
      ...(resolveOutsideAuthor ? { resolveOutsideAuthor } : {}),
    });
  }

  const texts = () => updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? [update.content.text] : []);

  it('reads Space IDs and projects from IDs or URLs', () => {
    expect(spaceIds('')).toEqual([]);
    expect(spaceIds(`https://ampcode.com/threads/${spaceId}, ${mineId} ${spaceId}`)).toEqual([spaceId, mineId]);
    expect(spaceConfigs(`${spaceId}=acme/web,https://ampcode.com/threads/${mineId}`)).toEqual([
      { id: spaceId, project: 'acme/web' },
      { id: mineId },
    ]);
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
        archived: false,
      },
      {
        sessionId: mineId,
        cwd: '/work',
        title: 'voize OS France › Anne Boivent setup',
        _meta: { amp: { spaceId, spaceTitle: 'voize OS France', kind: 'thread', owned: true } },
        archived: false,
      },
      {
        sessionId: theirsId,
        cwd: '/work',
        title: 'voize OS France › NETFactu usage (read-only)',
        _meta: { amp: { spaceId, spaceTitle: 'voize OS France', kind: 'thread', owned: false } },
        archived: false,
      },
    ]);
  });

  it('continues a Space thread the user owns in place, on its orb, and groups the T3 thread', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [t3Bridge] });
    await agent.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'Go on' }] });

    expect(executions).toHaveLength(1);
    expect(executions[0]!.via).toBe('cli');
    expect(executions[0]!.request.options).toMatchObject({ continue: mineId, executor: 'orb' });
    expect(executions[0]!.request.options.space).toBeUndefined();
    expect(executions[0]!.request.prompt).toBe('Go on');
    expect(groups).toEqual([{ command: '/Applications/T3.app/T3', id: 'amp-space-44444444-4444-4444-8444-444444444444', name: 'voize OS France' }]);

    exported = [];
    const restarted = createAgent();
    await restarted.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    expect(exported).toEqual([mineId]);
    await restarted.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'More' }] });
    expect(executions.at(-1)!.request.options).toMatchObject({ continue: mineId, executor: 'orb' });
  });

  it('starts work from another user\'s Space thread in a new thread of that Space', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });
    await agent.prompt({ sessionId: theirsId, prompt: [{ type: 'text', text: 'Hello' }] });
    await agent.prompt({ sessionId: theirsId, prompt: [{ type: 'text', text: 'Again' }] });

    expect(executions[0]!.via).toBe('cli');
    expect(executions[0]!.request.options).toMatchObject({ executor: 'orb', space: spaceId, project: 'acme/web' });
    expect(executions[0]!.request.options.continue).toBeUndefined();
    expect(executions[0]!.request.prompt).toStartWith(`Continue from the Amp thread https://ampcode.com/threads/${theirsId} in this Space.`);
    expect(executions[1]!.request.options).toMatchObject({ continue: newId, executor: 'orb' });
    expect(executions[1]!.request.options.space).toBeUndefined();
    expect(executions.some(({ request }) => request.options.continue === theirsId)).toBe(false);
  });

  it('sends only the user request and the thread reference from a T3 prompt', async () => {
    const t3Prompt = (request: string) => [{
      type: 'text' as const,
      text: `<t3_code_instructions>Use t3 tools.</t3_code_instructions>\n<user_request>${request}</user_request>\n<runtime_info>T3</runtime_info>`,
    }];
    const agent = createAgent();
    await agent.loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });
    await agent.prompt({ sessionId: theirsId, prompt: t3Prompt('Count the invoices') });
    await agent.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    await agent.prompt({ sessionId: mineId, prompt: t3Prompt('Go on') });

    expect(executions.map(({ request }) => request.prompt)).toEqual([
      `Continue from the Amp thread https://ampcode.com/threads/${theirsId} in this Space. Another user owns it: read it for context, but do not post to it or change it.\n\nCount the invoices`,
      'Go on',
    ]);
    expect(executions[0]!.request.options.title).toBe('Count the invoices');
  });

  it('does not run Amp for a message in the Space chat', async () => {
    const agent = createAgent(new Set([mineId, spaceId]));
    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
    const response = await agent.prompt({ sessionId: spaceId, prompt: [{ type: 'text', text: 'Hello team' }] });
    expect(response.stopReason).toBe('end_turn');
    expect(executions).toEqual([]);
    expect(texts().join('')).toContain('/sync');
  });

  it('posts only what the user typed in the Space chat when chat writes are on', async () => {
    process.env.AMP_ACP_SPACE_CHAT_WRITE = '1';
    const agent = createAgent();
    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
    updates = [];
    const response = await agent.prompt({
      sessionId: spaceId,
      prompt: [{ type: 'text', text: '<t3_code_instructions>Use t3 tools.</t3_code_instructions>\n<user_request>\nHello team\n</user_request>\n<runtime_info>T3</runtime_info>' }],
    });

    expect(response.stopReason).toBe('end_turn');
    expect(posts).toEqual([{ spaceId, text: 'Hello team' }]);
    expect(executions).toEqual([]);
    expect(texts()).toEqual([]);

    // Amp stores the post and the Space agent answers through its post tool.
    threads[spaceId]!.messages.push(
      { role: 'user', protocolMessageID: 'M-0000000000000000000001', content: [{ type: 'text', text: 'Hello team' }, { type: 'text', text: '<post id="M-0000000000000000000001" />', hidden: true }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'post-1', name: 'post', input: { text: 'Hi Louis.' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseID: 'post-1', run: { status: 'done' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Replied to Louis. Started no thread.' }] },
    );
    await agent.prompt({ sessionId: spaceId, prompt: [{ type: 'text', text: '/sync' }] });
    expect(texts()).toEqual(['**New in Amp since you last looked**\n\n', 'Hi Louis.']);
    expect(posts).toHaveLength(1);
  });

  it('says nothing is new on /sync when only worker reports arrived in the Space chat', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
    threads[spaceId]!.messages.push(
      { role: 'user', content: [
        { type: 'text', text: 'Worker report from https://ampcode.com/threads/T-1: A person wrote to the worker.' },
        { type: 'text', text: 'Sent by thread `T-1`', hidden: true },
      ] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'status-1', name: 'set_thread_status', input: { status: 'Read report' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseID: 'status-1', run: { status: 'done' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Noted the report.' }] },
    );
    updates = [];
    await agent.prompt({ sessionId: spaceId, prompt: [{ type: 'text', text: '/sync' }] });
    expect(texts()).toEqual(['Nothing new in Amp since you last looked.']);
  });

  it('does not post commands or images in the Space chat', async () => {
    process.env.AMP_ACP_SPACE_CHAT_WRITE = '1';
    const agent = createAgent();
    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
    await agent.prompt({ sessionId: spaceId, prompt: [{ type: 'text', text: '<user_request>/handoff now</user_request>' }] });
    await expect(agent.prompt({
      sessionId: spaceId,
      prompt: [{ type: 'text', text: 'Look' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    })).rejects.toThrow('Only text');

    expect(posts).toEqual([]);
    expect(texts().join('')).toContain('commands do not work in a Space chat');
  });

  it('shows new messages on /sync, once, without an Amp turn', async () => {
    const agent = createAgent();
    await agent.loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });
    threads[theirsId]!.messages.push(
      { role: 'assistant', content: [{ type: 'text', text: 'There are 4.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Thanks' }] },
    );
    updates = [];
    await agent.prompt({ sessionId: theirsId, prompt: [{ type: 'text', text: '<user_request>\n/sync\n</user_request>' }] });
    expect(texts()).toEqual([
      '**New in Amp since you last looked**\n\n',
      'There are 4.',
      '> **Sent to Amp outside this app**\n>\n> Thanks\n\n',
    ]);

    updates = [];
    await agent.prompt({ sessionId: theirsId, prompt: [{ type: 'text', text: '/sync' }] });
    expect(texts()).toEqual(['Nothing new in Amp since you last looked.']);
    expect(executions).toEqual([]);
  });

  it('shows resolved author names on /sync in a Space chat and falls back when unresolved', async () => {
    const authors: Record<string, string> = {
      'M-rob': 'Robert Ziegler',
      'M-louis': 'Louis Lombard (via Amp)',
    };
    const seenCalls: { threadId: string; id: unknown; isSpace: boolean }[] = [];
    const agent = createAgent(new Set([mineId]), async (threadId, message, isSpace) => {
      seenCalls.push({ threadId, id: message.protocolMessageID, isSpace });
      if (message.protocolMessageID === 'M-err') throw new Error('lookup failed');
      return authors[String(message.protocolMessageID)];
    });
    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
    threads[spaceId]!.messages.push(
      {
        role: 'user',
        protocolMessageID: 'M-rob',
        content: [{ type: 'text', text: 'Check the pilot' }, { type: 'text', text: '<post id="M-rob" />', hidden: true }],
      },
      {
        role: 'user',
        protocolMessageID: 'M-louis',
        content: [{ type: 'text', text: 'On it' }, { type: 'text', text: '<post id="M-louis" />', hidden: true }],
      },
      {
        role: 'user',
        protocolMessageID: 'M-err',
        content: [{ type: 'text', text: 'Unknown sender' }, { type: 'text', text: '<post id="M-err" />', hidden: true }],
      },
    );
    updates = [];
    await agent.prompt({ sessionId: spaceId, prompt: [{ type: 'text', text: '/sync' }] });
    expect(seenCalls).toEqual([
      { threadId: spaceId, id: 'M-rob', isSpace: true },
      { threadId: spaceId, id: 'M-louis', isSpace: true },
      { threadId: spaceId, id: 'M-err', isSpace: true },
    ]);
    expect(texts()).toEqual([
      '**New in Amp since you last looked**\n\n',
      '> **Robert Ziegler**\n>\n> Check the pilot\n\n',
      '> **Louis Lombard (via Amp)**\n>\n> On it\n\n',
      '> **Sent to Amp outside this app**\n>\n> Unknown sender\n\n',
    ]);
  });

  it('still shows on /sync what arrived while the session was closed', async () => {
    await createAgent().loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });
    threads[theirsId]!.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Arrived while closed.' }] });

    const reopened = createAgent();
    await reopened.loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });
    updates = [];
    await reopened.prompt({ sessionId: theirsId, prompt: [{ type: 'text', text: '/sync' }] });
    expect(texts()).toEqual(['**New in Amp since you last looked**\n\n', 'Arrived while closed.']);
  });

  it('offers the Spaces to a new session and starts its first thread there', async () => {
    const agent = createAgent();
    const session = await agent.newSession({ cwd: '/work', mcpServers: [t3Bridge] });
    const option = session.configOptions?.find((candidate) => candidate.id === 'amp-space');
    expect(option).toMatchObject({ currentValue: 'none' });
    expect(option && 'options' in option ? option.options : []).toEqual([
      { value: 'none', name: 'No Space' },
      { value: spaceId, name: 'voize OS France' },
    ]);

    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-space', value: spaceId });
    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Fix the bug' }] });
    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Ship it' }] });

    expect(executions[0]!.via).toBe('cli');
    expect(executions[0]!.request.options).toMatchObject({ executor: 'orb', space: spaceId, project: 'acme/web', title: 'Fix the bug' });
    expect(executions[0]!.request.prompt).toBe('Fix the bug');
    expect(executions[1]!.request.options).toMatchObject({ continue: newId, executor: 'orb' });
    expect(groups.map((group) => group.id)).toEqual(['amp-space-44444444-4444-4444-8444-444444444444']);
    await expect(agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-space', value: 'none' }))
      .rejects.toThrow('before the first message');

    const listed = await agent.listSessions({ cwd: '/work' });
    expect(listed.sessions.filter((row) => row.sessionId === newId)).toEqual([]);
  });

  it('starts new sessions in the default Space', async () => {
    process.env.AMP_ACP_DEFAULT_SPACE = `https://ampcode.com/threads/${spaceId}`;
    try {
      const agent = createAgent();
      const session = await agent.newSession({ cwd: '/work', mcpServers: [] });
      await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Fix the bug' }] });
      expect(executions[0]!.request.options).toMatchObject({ executor: 'orb', space: spaceId, project: 'acme/web' });
    } finally {
      delete process.env.AMP_ACP_DEFAULT_SPACE;
    }
  });

  it('shows worker reports as Markdown', () => {
    const [report] = spacePostsAsText([{
      role: 'user',
      content: [
        { type: 'text', text: 'Worker report: A person wrote to the worker.\n\n<user_message from="@user_1" role="owner">\nBuild a map\nof services\n</user_message>' },
        { type: 'text', text: '<final_answer>\nDone.\n</final_answer>' },
      ],
    }]);
    expect(report!.content).toEqual([
      { type: 'text', text: 'Worker report: A person wrote to the worker.\n\n> Build a map\n> of services\n\n' },
      { type: 'text', text: 'Done.' },
    ]);
  });

  it('refuses a stored in-place session once the thread is no longer the user\'s', async () => {
    const first = createAgent();
    await first.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });

    const second = createAgent(new Set());
    await second.loadSession({ sessionId: mineId, cwd: '/work', mcpServers: [] });
    await expect(second.prompt({ sessionId: mineId, prompt: [{ type: 'text', text: 'Go' }] })).rejects.toThrow('Refusing to write');
    expect(executions).toEqual([]);
  });

  it('prefixes colleagues on session/load replay of a Space, leaves self and failed lookups unprefixed, and keeps multi-block intact', async () => {
    threads[spaceId] = {
      title: 'voize OS France',
      executorType: 'virtual',
      messages: [
        { role: 'user', protocolMessageID: 'M-setup', content: [{ type: 'text', text: 'The user just created this Space.', hidden: true }] },
        {
          role: 'user',
          protocolMessageID: 'M-rob',
          content: [{ type: 'text', text: 'Can we check the rollout?' }, { type: 'text', text: '<post id="M-rob" />', hidden: true }],
        },
        {
          role: 'user',
          protocolMessageID: 'M-louis',
          content: [{ type: 'text', text: 'On it right now' }, { type: 'text', text: '<post id="M-louis" />', hidden: true }],
        },
        {
          role: 'user',
          protocolMessageID: 'M-multi',
          content: [
            { type: 'text', text: 'Part 1' },
            { type: 'text', text: 'Part 2' },
            { type: 'text', text: '<post id="M-multi" />', hidden: true },
          ],
        },
        {
          role: 'user',
          protocolMessageID: 'M-err',
          content: [{ type: 'text', text: 'Fallback message' }, { type: 'text', text: '<post id="M-err" />', hidden: true }],
        },
        {
          role: 'assistant',
          protocolMessageID: 'M-bot',
          content: [{ type: 'tool_use', id: 'post-1', name: 'post', input: { text: 'Summary posted.' } }],
        },
        {
          role: 'user',
          protocolMessageID: 'M-res',
          content: [{ type: 'tool_result', toolUseID: 'post-1', run: { status: 'done' } }],
        },
      ],
    };

    const calls: { threadId: string; id: unknown; isSpace: boolean }[] = [];
    const agent = createAgent(new Set([mineId]), undefined, async (threadId, message, isSpace) => {
      calls.push({ threadId, id: message.protocolMessageID, isSpace });
      if (message.protocolMessageID === 'M-rob' || message.protocolMessageID === 'M-multi') {
        return { name: 'Robert Ziegler', isSelf: false };
      }
      if (message.protocolMessageID === 'M-louis') {
        return { name: 'Louis Lombard', isSelf: true };
      }
      if (message.protocolMessageID === 'M-err') {
        throw new Error('network error');
      }
      return undefined;
    });

    await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });

    // Hidden setup and tool_result messages are not looked up.
    expect(calls).toEqual([
      { threadId: spaceId, id: 'M-rob', isSpace: true },
      { threadId: spaceId, id: 'M-louis', isSpace: true },
      { threadId: spaceId, id: 'M-multi', isSpace: true },
      { threadId: spaceId, id: 'M-err', isSpace: true },
    ]);

    const chunks = updates.flatMap(({ update }) =>
      (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk')
      && update.content.type === 'text'
        ? [`${update.sessionUpdate}:${update.content.text}`]
        : []);
    expect(chunks).toEqual([
      'user_message_chunk:**Robert Ziegler**\n\nCan we check the rollout?',
      'user_message_chunk:On it right now',
      'user_message_chunk:**Robert Ziegler**\n\nPart 1\n\n',
      'user_message_chunk:Part 2',
      'user_message_chunk:Fallback message',
      'agent_message_chunk:Summary posted.',
    ]);
  });

  it('prefixes colleagues on session/load replay of a non-Space shared thread with isSpace=false', async () => {
    threads[theirsId] = {
      title: 'NETFactu usage',
      executorType: 'sandbox',
      messages: [
        { role: 'user', protocolMessageID: 'M-1', content: [{ type: 'text', text: 'Count the invoices' }] },
        { role: 'assistant', protocolMessageID: 'M-2', content: [{ type: 'text', text: 'There are 12.' }] },
        { role: 'user', protocolMessageID: 'M-3', content: [{ type: 'text', text: 'Thanks!' }] },
      ],
    };

    const calls: { threadId: string; id: unknown; isSpace: boolean }[] = [];
    const agent = createAgent(new Set([mineId]), undefined, async (threadId, message, isSpace) => {
      calls.push({ threadId, id: message.protocolMessageID, isSpace });
      if (message.protocolMessageID === 'M-1') return { name: 'Robert Ziegler', isSelf: false };
      if (message.protocolMessageID === 'M-3') return { name: 'Louis Lombard', isSelf: true };
      return undefined;
    });

    await agent.loadSession({ sessionId: theirsId, cwd: '/work', mcpServers: [] });

    expect(calls).toEqual([
      { threadId: theirsId, id: 'M-1', isSpace: false },
      { threadId: theirsId, id: 'M-3', isSpace: false },
    ]);
    const chunks = updates.flatMap(({ update }) =>
      (update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk')
      && update.content.type === 'text'
        ? [`${update.sessionUpdate}:${update.content.text}`]
        : []);
    expect(chunks).toEqual([
      'user_message_chunk:**Robert Ziegler**\n\nCount the invoices',
      'agent_message_chunk:There are 12.',
      'user_message_chunk:Thanks!',
    ]);
  });

  it('replays 50 Space messages via real SpaceChatAuthorResolver without N+1 calls and respects AMP_ACP_SPACE_CHAT_AUTHORS=0', async () => {
    const louisId = 'user_01LOUIS';
    const robertId = 'user_01ROBERT';
    const rpcs: string[] = [];
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const token = `${part({ alg: 'none' })}.${part({ exp: Math.floor(Date.now() / 1000) + 300, sub: louisId })}.sig`;

    const transcriptMessages = Array.from({ length: 50 }, (_, index) => ({
      protocolMessageID: `M-${index}`,
      role: 'user',
      meta: { fromUserID: index % 2 === 0 ? robertId : louisId },
    }));
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { method: string };
        rpcs.push(body.method);
        if (body.method === 'getThreadInitialTranscriptPage') {
          return Response.json({ ok: true, result: { messages: transcriptMessages } });
        }
        if (body.method === 'listWorkspaceMembers') {
          return Response.json({
            ok: true,
            result: {
              members: [
                { userID: louisId, displayName: 'Louis Lombard', username: null },
                { userID: robertId, displayName: 'Robert Ziegler', username: null },
              ],
            },
          });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    const secretsFile = path.join(stateDir, 'secrets.json');
    const baseUrl = `http://127.0.0.1:${server.port}`;
    fs.writeFileSync(secretsFile, JSON.stringify({ [`apiKey@${baseUrl}/`]: token }));

    threads[spaceId] = {
      title: 'voize OS France',
      executorType: 'virtual',
      messages: Array.from({ length: 50 }, (_, index) => ({
        role: 'user',
        protocolMessageID: `M-${index}`,
        content: [
          { type: 'text', text: `Message ${index}` },
          { type: 'text', text: `<post id="M-${index}" />`, hidden: true },
        ],
      })),
    };

    try {
      const resolver = new SpaceChatAuthorResolver({ baseUrl, secretsFile, rivetToken: 'pk_test' });
      const agent = createAgent(new Set([mineId]), undefined, (t, m, s) => resolver.resolveAuthor(t, m, s));
      await agent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });

      const userTexts = updates.flatMap(({ update }) =>
        update.sessionUpdate === 'user_message_chunk' && update.content.type === 'text' ? [update.content.text] : []);
      expect(userTexts).toHaveLength(50);
      expect(userTexts[0]).toBe('**Robert Ziegler**\n\nMessage 0');
      expect(userTexts[1]).toBe('Message 1');
      expect(userTexts[48]).toBe('**Robert Ziegler**\n\nMessage 48');
      expect(userTexts[49]).toBe('Message 49');
      // At most 1 transcript fetch + 1 workspace members fetch for all 50 messages.
      expect(rpcs.filter((m) => m === 'getThreadInitialTranscriptPage')).toHaveLength(1);
      expect(rpcs.filter((m) => m === 'listWorkspaceMembers')).toHaveLength(1);

      // Disabled via AMP_ACP_SPACE_CHAT_AUTHORS=0: zero RPCs, all texts unprefixed.
      updates = [];
      rpcs.length = 0;
      const disabledResolver = new SpaceChatAuthorResolver({
        baseUrl,
        secretsFile,
        rivetToken: 'pk_test',
        env: { AMP_ACP_SPACE_CHAT_AUTHORS: '0' },
      });
      const disabledAgent = createAgent(new Set([mineId]), undefined, (t, m, s) => disabledResolver.resolveAuthor(t, m, s));
      await disabledAgent.loadSession({ sessionId: spaceId, cwd: '/work', mcpServers: [] });
      const disabledTexts = updates.flatMap(({ update }) =>
        update.sessionUpdate === 'user_message_chunk' && update.content.type === 'text' ? [update.content.text] : []);
      expect(disabledTexts[0]).toBe('Message 0');
      expect(disabledTexts[1]).toBe('Message 1');
      expect(rpcs).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
