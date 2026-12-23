import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AcpClient } from './acp-client.js';
import {
  buildAmpCliArgs,
  type AmpExecutionRequest,
  type AmpTransport,
} from './amp-transport.js';
import {
  DEFAULT_PLUGIN_READY_TIMEOUT_SEC,
  INSTRUCTIONS_ENV_VAR,
  installHiddenInstructionsPlugin,
  isHiddenInstructionsPluginInstalled,
  splitClientInstructions,
  splitPreparedPrompt,
} from './hidden-instructions.js';
import { AmpAcpAgent } from './server.js';
import { historyToNotifications, toStreamContent } from './thread-history.js';
import { toAcpNotifications } from './to-acp.js';

const T3_WRAPPED_PROMPT = [
  '<t3_code_orchestration_instructions>',
  'Use delegate_task for cross-provider children.',
  '</t3_code_orchestration_instructions>',
  '',
  '<user_request>',
  'envoye depuis t3',
  '</user_request>',
  '',
  '<runtime_info>You are running in T3 Code.</runtime_info>',
  '',
  '<pull_request_linking>Link each PR you create.</pull_request_linking>',
].join('\n');

const THREAD_ID = 'T-01234567-89ab-cdef-0123-456789abcdef';

function createFakeClient(): { client: AcpClient; updates: unknown[] } {
  const updates: unknown[] = [];
  return {
    updates,
    client: {
      async sessionUpdate(notification) {
        updates.push(notification);
      },
      async notify() {},
    },
  };
}

function createRecordingTransport(
  name: 'cli' | 'sdk' = 'cli',
  onExecute?: (request: AmpExecutionRequest) => void,
): { transport: AmpTransport; requests: AmpExecutionRequest[] } {
  const requests: AmpExecutionRequest[] = [];
  return {
    requests,
    transport: {
      name,
      async *execute(request) {
        requests.push(request);
        onExecute?.(request);
        yield { type: 'system', subtype: 'init', session_id: THREAD_ID };
        yield {
          type: 'assistant',
          session_id: THREAD_ID,
          message: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
        };
      },
    },
  };
}

const tempDirs: string[] = [];
const savedHiddenEnv = process.env.AMP_ACP_HIDDEN_INSTRUCTIONS;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (savedHiddenEnv === undefined) {
    delete process.env.AMP_ACP_HIDDEN_INSTRUCTIONS;
  } else {
    process.env.AMP_ACP_HIDDEN_INSTRUCTIONS = savedHiddenEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('splitClientInstructions', () => {
  it('extracts user_request and collects surrounding T3 harness blocks', () => {
    const result = splitClientInstructions(T3_WRAPPED_PROMPT);
    expect(result.userPrompt).toBe('envoye depuis t3');
    expect(result.hiddenInstructions).toContain('<t3_code_orchestration_instructions>');
    expect(result.hiddenInstructions).toContain('<runtime_info>You are running in T3 Code.</runtime_info>');
    expect(result.hiddenInstructions).toContain('<pull_request_linking>Link each PR you create.</pull_request_linking>');
    expect(result.hiddenInstructions).not.toContain('envoye depuis t3');
  });

  it('leaves ordinary prompts untouched even when they mention <user_request>', () => {
    const literal = 'Explain what <user_request>hello</user_request> means in XML.';
    expect(splitClientInstructions(literal)).toEqual({ userPrompt: literal });
  });

  it('preserves image blocks when splitting a multimodal prompt', () => {
    const split = splitPreparedPrompt({
      textInput: T3_WRAPPED_PROMPT,
      content: [
        { type: 'text', text: T3_WRAPPED_PROMPT },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
      hasImages: true,
    });
    expect(split.textInput).toBe('envoye depuis t3');
    expect(split.hiddenInstructions).toContain('<runtime_info>');
    expect(split.content).toEqual([
      { type: 'text', text: 'envoye depuis t3' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);
  });
});

describe('buildAmpCliArgs pluginReadyTimeout', () => {
  it('passes --plugin-ready-timeout for local turns and omits it for orbs', () => {
    const localArgs = buildAmpCliArgs({ cwd: '/tmp', executor: 'local', pluginReadyTimeout: 10 });
    expect(localArgs).toContain('--plugin-ready-timeout');
    expect(localArgs[localArgs.indexOf('--plugin-ready-timeout') + 1]).toBe('10');

    const orbArgs = buildAmpCliArgs({ cwd: '/tmp', executor: 'orb', pluginReadyTimeout: 10 });
    expect(orbArgs).not.toContain('--plugin-ready-timeout');
  });
});

describe('hidden block filtering on replay and notifications', () => {
  it('omits hidden:true text blocks from toStreamContent, historyToNotifications, and toAcpNotifications', () => {
    const exported = [
      { type: 'text', text: 'Say hello briefly.' },
      { type: 'text', text: '<t3_code_orchestration_instructions>secret</t3_code_orchestration_instructions>', hidden: true },
    ];
    expect(toStreamContent(exported)).toEqual([{ type: 'text', text: 'Say hello briefly.' }]);

    const replayed = historyToNotifications([{ role: 'user', content: exported }], 'S-test-123456');
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.update).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Say hello briefly.' },
    });

    const direct = toAcpNotifications(
      { type: 'user', message: { content: exported } },
      'S-test-123456',
    );
    expect(direct).toHaveLength(1);
    expect(direct[0]?.update).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Say hello briefly.' },
    });
  });
});

describe('AmpAcpAgent hidden client instructions', () => {
  it('strips T3 harness instructions in Orb sessions and uses the clean prompt as session title', async () => {
    const pluginDir = await makeTempDir('amp-acp-plugins-');
    const { client } = createFakeClient();
    const local = createRecordingTransport('cli');
    const orb = createRecordingTransport('sdk');
    const agent = new AmpAcpAgent(client, local.transport, {
      orbTransport: orb.transport,
      discoverModels: () => [],
      discoverPluginModes: () => [],
      hiddenInstructionsPluginDir: pluginDir,
    });

    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId, configId: 'execution-environment', value: 'orb' });
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });

    expect(orb.requests).toHaveLength(1);
    expect(orb.requests[0]?.prompt).toBe('envoye depuis t3');
    expect(orb.requests[0]?.options.env?.[INSTRUCTIONS_ENV_VAR]).toBeUndefined();
    expect(agent.sessions.get(sessionId)?.title).toBe('envoye depuis t3');
    agent.close();
  });

  it('keeps full prompt in local sessions when the hidden-instructions plugin is not installed', async () => {
    const pluginDir = await makeTempDir('amp-acp-plugins-');
    const { client } = createFakeClient();
    const local = createRecordingTransport('cli');
    const agent = new AmpAcpAgent(client, local.transport, {
      discoverModels: () => [],
      discoverPluginModes: () => [],
      hiddenInstructionsPluginDir: pluginDir,
    });

    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });

    expect(local.requests).toHaveLength(1);
    expect(local.requests[0]?.prompt).toBe(T3_WRAPPED_PROMPT);
    expect(local.requests[0]?.options.env?.[INSTRUCTIONS_ENV_VAR]).toBeUndefined();
    expect(local.requests[0]?.options.pluginReadyTimeout).toBeUndefined();
    agent.close();
  });

  it('writes hidden instructions to AMP_ACP_INSTRUCTIONS_FILE across turns when plugin is installed and cleans up on close', async () => {
    const pluginDir = await makeTempDir('amp-acp-plugins-');
    installHiddenInstructionsPlugin(pluginDir);
    expect(isHiddenInstructionsPluginInstalled(pluginDir)).toBe(true);

    const { client } = createFakeClient();
    const snapshots: string[] = [];
    const local = createRecordingTransport('cli', (req) => {
      const file = req.options.env?.[INSTRUCTIONS_ENV_VAR];
      snapshots.push(file ? readFileSync(file, 'utf8') : '<missing>');
    });
    const agent = new AmpAcpAgent(client, local.transport, {
      discoverModels: () => [],
      discoverPluginModes: () => [],
      hiddenInstructionsPluginDir: pluginDir,
    });

    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // Turn 1: wrapped prompt
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });
    expect(local.requests[0]?.prompt).toBe('envoye depuis t3');
    expect(local.requests[0]?.options.pluginReadyTimeout).toBe(DEFAULT_PLUGIN_READY_TIMEOUT_SEC);
    expect(snapshots[0]).toContain('<t3_code_orchestration_instructions>');
    expect(snapshots[0]).toContain('<pull_request_linking>');

    const instructionsFile = local.requests[0]?.options.env?.[INSTRUCTIONS_ENV_VAR];
    expect(instructionsFile).toBeTruthy();

    // Turn 2: updated wrapper
    const turn2 = '<t3_code_instructions>Plan mode</t3_code_instructions>\n<user_request>deuxieme tour</user_request>';
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: turn2 }] });
    expect(local.requests[1]?.prompt).toBe('deuxieme tour');
    expect(local.requests[1]?.options.env?.[INSTRUCTIONS_ENV_VAR]).toBe(instructionsFile);
    expect(snapshots[1]).toBe('<t3_code_instructions>Plan mode</t3_code_instructions>');

    // Turn 3: plain prompt clears file so stale instructions are not re-injected
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'plain message' }] });
    expect(local.requests[2]?.prompt).toBe('plain message');
    expect(snapshots[2]).toBe('');

    // Closing the session removes the temp file
    await agent.closeSession({ sessionId });
    expect(existsSync(instructionsFile!)).toBe(false);
    agent.close();
  });

  it('auto-installs the plugin when AMP_ACP_HIDDEN_INSTRUCTIONS=1', async () => {
    process.env.AMP_ACP_HIDDEN_INSTRUCTIONS = '1';
    const pluginDir = await makeTempDir('amp-acp-plugins-');
    const { client } = createFakeClient();
    const local = createRecordingTransport('cli');
    const agent = new AmpAcpAgent(client, local.transport, {
      discoverModels: () => [],
      discoverPluginModes: () => [],
      hiddenInstructionsPluginDir: pluginDir,
    });

    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });

    expect(isHiddenInstructionsPluginInstalled(pluginDir)).toBe(true);
    expect(local.requests[0]?.prompt).toBe('envoye depuis t3');
    expect(local.requests[0]?.options.pluginReadyTimeout).toBe(DEFAULT_PLUGIN_READY_TIMEOUT_SEC);
    agent.close();
  });

  it('disables stripping when AMP_ACP_HIDDEN_INSTRUCTIONS=0', async () => {
    process.env.AMP_ACP_HIDDEN_INSTRUCTIONS = '0';
    const pluginDir = await makeTempDir('amp-acp-plugins-');
    installHiddenInstructionsPlugin(pluginDir);

    const { client } = createFakeClient();
    const orb = createRecordingTransport('sdk');
    const local = createRecordingTransport('cli');
    const agent = new AmpAcpAgent(client, local.transport, {
      orbTransport: orb.transport,
      discoverModels: () => [],
      discoverPluginModes: () => [],
      hiddenInstructionsPluginDir: pluginDir,
    });

    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });
    expect(local.requests[0]?.prompt).toBe(T3_WRAPPED_PROMPT);

    await agent.setSessionConfigOption({ sessionId, configId: 'execution-environment', value: 'orb' });
    await agent.prompt({ sessionId, prompt: [{ type: 'text', text: T3_WRAPPED_PROMPT }] });
    expect(orb.requests[0]?.prompt).toBe(T3_WRAPPED_PROMPT);
    agent.close();
  });
});
