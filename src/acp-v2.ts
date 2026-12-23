import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  type AgentApp,
  type AgentConnection,
  agent,
} from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  CancelNotification,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import packageJson from '../package.json';
import type { AcpClient } from './acp-client.js';
import { ampEventsApiFromEnv } from './amp-api.js';
import { isAmpThreadId } from './amp-transport.js';
import { LiveFollow, StreamLiveFollow, type Follow } from './live-follow.js';
import { AmpAcpAgent, preparePrompt } from './server.js';
import { spaceChatView, spaceIds } from './shared-threads.js';

const PACKAGE_VERSION: string = packageJson.version;
const PLAN_ID = 'amp-plan';
/** Listed while idle so the client keeps the session open for work Amp starts itself. */
const WATCH_BACKGROUND = [{ type: 'amp_thread_watch' }];

function toAcpV2ConfigOptions(
  options: NewSessionResponse['configOptions'],
): v2.NewSessionResponse['configOptions'] {
  return options?.map((option) => {
    const { id, ...rest } = option;
    return { ...rest, configId: id } as unknown as v2.SessionConfigOption;
  });
}

function toV1McpServers(
  servers: v2.NewSessionRequest['mcpServers'],
): NewSessionRequest['mcpServers'] | undefined {
  return servers?.map((server) => {
    if (server.type === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: server.args,
        env: server.env,
      } as unknown as NewSessionRequest['mcpServers'][number];
    }
    return server as unknown as NewSessionRequest['mcpServers'][number];
  });
}

/**
 * Translates ACP v1 session updates into the v2 shapes that changed. Updates
 * that are already shared between both protocol versions pass through.
 */
export function toAcpV2Update(update: SessionUpdate): v2.SessionUpdate {
  switch (update.sessionUpdate) {
    case 'tool_call':
      return {
        ...update,
        sessionUpdate: 'tool_call_update',
      } as unknown as v2.SessionUpdate;
    case 'plan':
      return {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: PLAN_ID,
          entries: update.entries,
        },
      } as unknown as v2.SessionUpdate;
    case 'config_option_update':
      return {
        ...update,
        configOptions: toAcpV2ConfigOptions(update.configOptions),
      } as unknown as v2.SessionUpdate;
    default:
      return update as unknown as v2.SessionUpdate;
  }
}

function textFromPrompt(prompt: PromptRequest['prompt']): string {
  return prompt
    .filter((block): block is Extract<PromptRequest['prompt'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function messageIdFor(sessionId: string): string {
  return `M-${sessionId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Live follow is opt-in. With an API token it streams events; otherwise it polls the CLI. */
function createLiveFollow(): Follow | undefined {
  if (process.env.AMP_ACP_LIVE_FOLLOW !== '1') return undefined;
  const api = ampEventsApiFromEnv();
  return api ? new StreamLiveFollow(api) : new LiveFollow();
}

/**
 * Experimental ACP v2 adapter. The session, model, prompt queue, cancellation,
 * and Amp transport behavior stay in the v1 `AmpAcpAgent`; this class translates
 * v2 wire requests into those calls and translates the resulting v1 updates
 * back to v2.
 *
 * Enabled with `AMP_ACP_PROTOCOL=v2`; the default entry point keeps using the
 * v1 agent app so existing clients are unaffected.
 */
export class AcpV2Adapter {
  private readonly app: AgentApp;
  private connection?: AgentConnection;
  private readonly inner: AmpAcpAgent;
  private readonly inflightBySession = new Map<string, number>();
  /** Sessions replaying history, whose user messages pass through. */
  private readonly replaying = new Set<string>();
  private readonly live = createLiveFollow();

  constructor(createAgent: (client: AcpClient) => AmpAcpAgent = (client) => new AmpAcpAgent(client)) {
    const fakeClient: AcpClient = {
      sessionUpdate: (notification) => this.sendV1Notification(notification),
      notify: async () => {},
    };
    this.inner = createAgent(fakeClient);
    this.app = agent()
      .onConnect((connection) => {
        this.connection = connection;
      })
      .onRequest(AGENT_METHODS.initialize, ({ params }) => this.initialize(params))
      .onRequest(AGENT_METHODS.session_new, ({ params }) => this.newSession(params))
      .onRequest(AGENT_METHODS.session_resume, ({ params }) => this.resumeSession(params))
      .onRequest(AGENT_METHODS.session_close, ({ params }) => this.closeSession(params))
      .onRequest(AGENT_METHODS.session_list, ({ params }) => this.inner.listSessions(params))
      .onRequest(AGENT_METHODS.session_archive, ({ params }) => this.inner.archiveSession(params))
      .onRequest(AGENT_METHODS.session_unarchive, ({ params }) => this.inner.unarchiveSession(params))
      .onRequest(AGENT_METHODS.session_set_title, ({ params }) => this.inner.setSessionTitle(params))
      .onRequest(AGENT_METHODS.session_set_config_option, ({ params }) => this.setConfigOption(params))
      .onRequest(AGENT_METHODS.session_prompt, ({ params }) => this.prompt(params))
      .onNotification(AGENT_METHODS.session_cancel, ({ params }) => this.cancel(params));
  }

  connect(stream: v2.Stream): AgentConnection {
    return this.app.connect(stream);
  }

  close(): void {
    this.inner.close();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  private async initialize(request: v2.InitializeRequest): Promise<v2.InitializeResponse> {
    const response: InitializeResponse = await this.inner.initialize({
      protocolVersion: 1,
      clientCapabilities: request.capabilities as unknown as InitializeRequest['clientCapabilities'],
    });
    const v1Capabilities = response.agentCapabilities;
    return {
      protocolVersion: PROTOCOL_VERSION,
      info: {
        name: response.agentInfo?.name ?? 'amp-acp',
        title: response.agentInfo?.title ?? 'Amp ACP Agent',
        version: response.agentInfo?.version || PACKAGE_VERSION,
      },
      capabilities: {
        session: {
          prompt: {
            ...(v1Capabilities?.promptCapabilities?.image ? { image: {} } : {}),
            ...(v1Capabilities?.promptCapabilities?.embeddedContext ? { embeddedContext: {} } : {}),
          },
          mcp: {
            ...(v1Capabilities?.mcpCapabilities?.http || v1Capabilities?.mcpCapabilities?.sse
              ? { http: {} }
              : {}),
            stdio: {},
          },
          archive: {},
          title: {},
        },
      },
      authMethods: response.authMethods?.flatMap((method) => {
        if (!('type' in method) || method.type !== 'terminal') return [];
        const terminal = method as typeof method & { args?: string[] };
        return [{
          type: 'terminal' as const,
          methodId: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          args: terminal.args ?? [],
        }];
      }),
    };
  }

  private async newSession(request: v2.NewSessionRequest): Promise<v2.NewSessionResponse> {
    const session: NewSessionResponse = await this.inner.newSession({
      cwd: request.cwd,
      ...(request.additionalDirectories ? { additionalDirectories: request.additionalDirectories } : {}),
      mcpServers: toV1McpServers(request.mcpServers),
    } as NewSessionRequest);
    const availableCommands = (session as { availableCommands?: v2.NewSessionResponse['availableCommands'] })
      .availableCommands;
    return {
      sessionId: session.sessionId,
      configOptions: toAcpV2ConfigOptions(session.configOptions),
      ...(availableCommands ? { availableCommands } : {}),
    };
  }

  private async resumeSession(request: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    const params = { sessionId: request.sessionId, cwd: request.cwd, mcpServers: toV1McpServers(request.mcpServers) ?? [] };
    const replayFrom = (request as { replayFrom?: { type?: string } | null }).replayFrom;
    if (replayFrom && replayFrom.type !== 'start') {
      throw RequestError.invalidParams(undefined, `Unsupported replayFrom: ${replayFrom.type}`);
    }
    let configOptions: SessionConfigOption[] | undefined | null;
    if (replayFrom) {
      // v2 has no session/load: clients import a session by resuming it with a replay from the start.
      this.replaying.add(request.sessionId);
      try {
        configOptions = (await this.inner.loadSession(params)).configOptions;
      } finally {
        this.replaying.delete(request.sessionId);
      }
      await this.sendUpdate(request.sessionId, { sessionUpdate: 'state_update', state: 'idle', ...this.background(request.sessionId) } as v2.SessionUpdate);
    } else {
      configOptions = (await this.inner.resumeSession(params)).configOptions;
    }
    this.startFollowing(request.sessionId);
    return { configOptions: toAcpV2ConfigOptions(configOptions) };
  }

  private startFollowing(sessionId: string): void {
    // A session over a shared thread or a Space follows that thread until it continues in a thread of its own.
    const threadId = this.inner.sessions.get(sessionId)?.threadId ?? (isAmpThreadId(sessionId) ? sessionId : undefined);
    if (!this.live || !threadId) return;
    this.live.follow(sessionId, threadId, {
      // As in catch-up: a shared thread followed under its own ID may be a Space chat.
      ...(threadId === sessionId ? { view: spaceChatView(spaceIds().includes(threadId)) } : {}),
      update: (update) => this.sendUpdate(sessionId, toAcpV2Update(update as SessionUpdate)),
      state: async (state) => {
        await this.sendUpdate(sessionId, {
          sessionUpdate: 'state_update',
          state,
          ...(state === 'idle' ? { stopReason: 'end_turn' } : {}),
          background: WATCH_BACKGROUND,
        } as unknown as v2.SessionUpdate);
        if (state === 'idle') void this.inner.markShown(sessionId, threadId);
      },
    });
  }

  private background(sessionId: string): { background?: typeof WATCH_BACKGROUND } {
    return this.live && (this.inner.sessions.get(sessionId)?.threadId || isAmpThreadId(sessionId)) ? { background: WATCH_BACKGROUND } : {};
  }

  private async closeSession(request: v2.CloseSessionRequest): Promise<void> {
    await this.inner.closeSession({ sessionId: request.sessionId });
    // After the cancelled turn settled, which would otherwise start following again.
    this.live?.stop(request.sessionId);
  }

  private async setConfigOption(
    request: v2.SetSessionConfigOptionRequest,
  ): Promise<v2.SetSessionConfigOptionResponse> {
    const response = await this.inner.setSessionConfigOption(request as unknown as Parameters<AmpAcpAgent['setSessionConfigOption']>[0]);
    return { configOptions: toAcpV2ConfigOptions(response.configOptions) ?? [] };
  }

  private async prompt(request: v2.PromptRequest): Promise<v2.PromptResponse> {
    const prompt = request.prompt as unknown as PromptRequest['prompt'];
    // Reject invalid blocks before emitting messageId or a running update.
    preparePrompt(prompt);
    const messageId = messageIdFor(request.sessionId);
    const text = textFromPrompt(prompt);
    this.live?.get(request.sessionId)?.beginOwnTurn();
    this.inflightBySession.set(request.sessionId, (this.inflightBySession.get(request.sessionId) ?? 0) + 1);

    // v2 returns immediately; the turn runs in the background and reports its
    // state through session/update notifications.
    await this.sendUpdate(request.sessionId, {
      sessionUpdate: 'user_message_chunk',
      messageId,
      content: { type: 'text', text },
    });
    await this.sendUpdate(request.sessionId, { sessionUpdate: 'state_update', state: 'running', ...this.background(request.sessionId) } as v2.SessionUpdate);

    void this.inner
      .prompt({
        sessionId: request.sessionId,
        prompt: request.prompt as unknown as PromptRequest['prompt'],
      })
      .then(
        (response) => this.finishTurn(request.sessionId, response.stopReason, response.usage),
        (error: unknown) => this.failTurn(request.sessionId, error),
      );

    return { messageId };
  }

  private async cancel(request: v2.CancelSessionNotification): Promise<void> {
    await this.inner.cancel({ sessionId: request.sessionId } as CancelNotification);
  }

  private finishTurn(
    sessionId: string,
    stopReason: PromptResponse['stopReason'],
    usage: PromptResponse['usage'],
  ): void {
    // SDK 1.9 narrows the v2 idle state union separately from the v1 stop reason.
    void this.sendUpdate(sessionId, {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason,
      usage: usage as unknown as v2.Usage,
      ...this.background(sessionId),
    } as v2.SessionUpdate).finally(() => this.releaseTurn(sessionId));
  }

  private failTurn(sessionId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    void this.sendUpdate(sessionId, {
      sessionUpdate: 'notice',
      severity: 'error',
      title: 'Amp request failed',
      description: message,
    }).finally(() => {
      void this.sendUpdate(sessionId, {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: 'refusal',
        ...this.background(sessionId),
      } as v2.SessionUpdate).finally(() => this.releaseTurn(sessionId));
    });
  }

  private releaseTurn(sessionId: string): void {
    const next = (this.inflightBySession.get(sessionId) ?? 1) - 1;
    if (next <= 0) {
      this.inflightBySession.delete(sessionId);
      this.startFollowing(sessionId);
      const follower = this.live?.get(sessionId);
      for (const id of this.inner.postedMessageIds(sessionId)) follower?.skip(id);
      follower?.endOwnTurn();
    } else {
      this.inflightBySession.set(sessionId, next);
    }
  }

  private async sendV1Notification(notification: SessionNotification): Promise<void> {
    const update = notification.update;
    // The v2 facade emits the user message itself so the prompt response and
    // the echoed message always share one messageId.
    if (update.sessionUpdate === 'user_message_chunk' && !this.replaying.has(notification.sessionId)) return;

    await this.sendUpdate(notification.sessionId, toAcpV2Update(update));
  }

  private async sendUpdate(sessionId: string, update: v2.SessionUpdate): Promise<void> {
    if (!this.connection) return;
    try {
      await this.connection.client.notify(CLIENT_METHODS.session_update, { sessionId, update });
    } catch (error) {
      console.error('[acp-v2] session/update failed', error);
    }
  }
}
