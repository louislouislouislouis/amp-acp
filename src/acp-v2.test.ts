import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type SessionUpdate as V2SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AmpTransport } from './amp-transport.js';
import { AcpV2Adapter, toAcpV2Update } from './acp-v2.js';

describe('toAcpV2Update', () => {
  test('translates v1 plan into a v2 plan_update', () => {
    const update = {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect the repo', priority: 'high', status: 'completed' },
        { content: 'Add the adapter', priority: 'medium', status: 'in_progress' },
      ],
    } as SessionUpdate;

    expect(toAcpV2Update(update)).toEqual({
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'amp-plan',
        entries: [
          { content: 'Inspect the repo', priority: 'high', status: 'completed' },
          { content: 'Add the adapter', priority: 'medium', status: 'in_progress' },
        ],
      },
    });
  });

  test('translates v1 tool_call into a v2 tool_call_update', () => {
    const update = {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Edit README.md',
      kind: 'edit',
      status: 'in_progress',
      content: [{ type: 'diff', path: '/tmp/README.md', newText: 'hello' }],
      rawInput: { path: '/tmp/README.md' },
    } as SessionUpdate;

    expect(toAcpV2Update(update)).toEqual({
      ...update,
      sessionUpdate: 'tool_call_update',
    });
  });

  test('renames option ids in a config_option_update', () => {
    const update = {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'default', options: [] }],
    } as SessionUpdate;

    expect(toAcpV2Update(update)).toEqual({
      sessionUpdate: 'config_option_update',
      configOptions: [{ configId: 'model', name: 'Model', type: 'select', currentValue: 'default', options: [] }],
    } as unknown as ReturnType<typeof toAcpV2Update>);
  });

  test('passes through updates shared by both protocol versions', () => {
    const update = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello' },
    } as SessionUpdate;

    expect(toAcpV2Update(update)).toBe(update);
  });
});

describe('AcpV2Adapter session/resume replayFrom: start', () => {
  const spaceId = 'T-88888888-8888-4888-8888-888888888888';
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;
  const originalSpaces = process.env.AMP_ACP_SPACES;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-v2-replay-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
    process.env.AMP_ACP_SPACES = spaceId;
  });

  afterEach(() => {
    process.env.AMP_ACP_STATE_DIR = originalStateDir;
    if (originalSpaces === undefined) delete process.env.AMP_ACP_SPACES;
    else process.env.AMP_ACP_SPACES = originalSpaces;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('prefixes colleagues, leaves self unprefixed, and fails open during v2 Space replay', async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const fakeTransport: AmpTransport = {
      name: 'cli',
      async *execute() {
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    const adapter = new AcpV2Adapter({
      transport: fakeTransport,
      agentOptions: {
        exportThread: async () => ({
          title: 'voize OS France',
          executorType: 'virtual',
          messages: [
            {
              role: 'user',
              protocolMessageID: 'M-rob',
              content: [
                { type: 'text', text: 'Can we ship today?' },
                { type: 'text', text: '<post id="M-rob" />', hidden: true },
              ],
            },
            {
              role: 'user',
              protocolMessageID: 'M-louis',
              content: [
                { type: 'text', text: 'Yes, pushing now.' },
                { type: 'text', text: '<post id="M-louis" />', hidden: true },
              ],
            },
            {
              role: 'user',
              protocolMessageID: 'M-multi',
              content: [
                { type: 'text', text: 'Line A' },
                { type: 'text', text: 'Line B' },
                { type: 'text', text: '<post id="M-multi" />', hidden: true },
              ],
            },
            {
              role: 'user',
              protocolMessageID: 'M-err',
              content: [
                { type: 'text', text: 'Fallback post' },
                { type: 'text', text: '<post id="M-err" />', hidden: true },
              ],
            },
            {
              role: 'assistant',
              protocolMessageID: 'M-bot',
              content: [{ type: 'tool_use', id: 'post-1', name: 'post', input: { text: 'Noted.' } }],
            },
          ],
        }),
        replayRetry: { attempts: 1, delayMs: 0 },
        discoverPluginModes: () => [],
        discoverModels: () => [],
        searchThreads: async () => [{ id: spaceId, title: 'voize OS France' }],
        resolveMessageAuthor: async (_threadId, message) => {
          if (message.protocolMessageID === 'M-rob' || message.protocolMessageID === 'M-multi') {
            return { name: 'Robert Ziegler', isSelf: false };
          }
          if (message.protocolMessageID === 'M-louis') {
            return { name: 'Louis Lombard', isSelf: true };
          }
          if (message.protocolMessageID === 'M-err') {
            throw new Error('lookup failed');
          }
          return undefined;
        },
      },
    });

    const received: V2SessionUpdate[] = [];
    const agentConn = adapter.connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const clientApp = client().onNotification(CLIENT_METHODS.session_update, ({ params }) => {
      received.push(params.update);
    });

    try {
      await clientApp.connectWith(ndJsonStream(clientToAgent.writable, agentToClient.readable), async (agent) => {
        await agent.request(AGENT_METHODS.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: { name: 'v2-unit-test', version: '0.0.0' },
          capabilities: {},
        });
        await agent.request(AGENT_METHODS.session_resume, {
          sessionId: spaceId,
          cwd: '/work',
          mcpServers: [],
          replayFrom: { type: 'start' },
        } as unknown as Parameters<typeof agent.request<typeof AGENT_METHODS.session_resume>>[1]);
      });
    } finally {
      await agentConn.closed.catch(() => {});
    }

    const relevant = received.filter((update) =>
      update.sessionUpdate === 'user_message_chunk'
      || update.sessionUpdate === 'agent_message_chunk'
      || update.sessionUpdate === 'state_update');

    expect(relevant.map((update) => {
      if (update.sessionUpdate === 'state_update') return `state_update:${update.state}`;
      const content = 'content' in update ? update.content : undefined;
      const text = content && 'text' in content ? content.text : '';
      return `${update.sessionUpdate}:${text}`;
    })).toEqual([
      'user_message_chunk:**Robert Ziegler**\n\nCan we ship today?',
      'user_message_chunk:Yes, pushing now.',
      'user_message_chunk:**Robert Ziegler**\n\nLine A\n\n',
      'user_message_chunk:Line B',
      'user_message_chunk:Fallback post',
      'agent_message_chunk:Noted.',
      'state_update:idle',
    ]);
  });
});
