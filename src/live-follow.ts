import { spawn } from 'node:child_process';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { ThreadEventsError, type ThreadEvent } from './amp-events.js';
import { createAcpConversionState } from './to-acp.js';
import { historyToNotifications, type ExportedThreadMessage } from './thread-history.js';

/**
 * Follows an Amp thread that can wake without this client: schedules, GitHub
 * events, subagents, or messages sent from another Amp client. A cheap thread
 * listing detects changes; the full export is read only after one.
 */
export type FollowState = 'running' | 'idle' | 'requires_action';

export interface ThreadSnapshot {
  messages: ExportedThreadMessage[];
  agentState?: string;
}

export interface FollowSource {
  /** Last-changed marker per thread id. */
  probe(): Promise<Map<string, string>>;
  read(threadId: string): Promise<ThreadSnapshot>;
}

export interface FollowSink {
  update(update: SessionUpdate): Promise<void>;
  state(state: FollowState): Promise<void>;
  /** Rewrites messages before they are shown, such as a Space's posts. */
  view?(messages: ExportedThreadMessage[]): ExportedThreadMessage[];
  /** Resolves the author heading for an outside human message, or undefined for the default. */
  author?(message: ExportedThreadMessage): Promise<string | undefined>;
}

const TERMINAL_RUN_STATUS = new Set(['done', 'error', 'cancelled', 'rejected-by-user']);

export function classifyAgentState(state: string | undefined): FollowState {
  if (!state || /^(idle|error|cancelled|done|complete)/i.test(state)) return 'idle';
  if (/approval|await|blocked|needs|user.?input/i.test(state)) return 'requires_action';
  return 'running';
}

function messageKey(message: ExportedThreadMessage): string | undefined {
  const id = message.protocolMessageID ?? message.messageId;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

function createdAt(message: ExportedThreadMessage): number {
  const value = (message as { createdAt?: unknown }).createdAt;
  const time = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? 0 : time;
}

function isPartial(message: ExportedThreadMessage): boolean {
  if (message.role !== 'assistant') return false;
  const state = (message as { state?: { type?: unknown } }).state?.type;
  return state === 'streaming' || state === 'in_progress';
}

type Block = { type?: string; text?: string; toolUseID?: string; run?: { status?: string; result?: unknown; error?: unknown } };
const blocks = (message: ExportedThreadMessage): Block[] =>
  Array.isArray(message.content) ? (message.content as Block[]) : [];

const QUOTE_LIMIT = 1_500;

/** Clients drop user messages they did not send, so show those as a quote instead. */
export function quoteOutsideMessage(update: SessionUpdate, author?: string): SessionUpdate {
  if (update.sessionUpdate !== 'user_message_chunk' || update.content.type !== 'text') return update;
  const text = update.content.text.trim();
  const shown = text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT)}…` : text;
  const heading = author?.trim() || 'Sent to Amp outside this app';
  const quote = [`**${heading}**`, '', ...shown.split('\n')].map((line) => `> ${line}`.trimEnd());
  return {
    ...update,
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `${quote.join('\n')}\n\n` },
  };
}

export class ThreadFollower {
  private readonly seen = new Set<string>();
  private readonly seenResults = new Set<string>();
  private conversion = createAcpConversionState();
  private marker: string | undefined;
  private baselined = false;
  private open: FollowState = 'idle';
  private ownTurn = false;
  private cutoff: number;
  private nextReadAt = 0;
  private settling = false;
  /** Amp is working, which the client may not see yet. */
  private busy = false;

  constructor(
    readonly threadId: string,
    private readonly source: FollowSource,
    private readonly sink: FollowSink,
    private readonly now: () => number = Date.now,
  ) {
    this.cutoff = now();
  }

  /** The client's own turn streams through the prompt path, so following pauses. */
  beginOwnTurn(): void {
    this.ownTurn = true;
    this.open = 'idle';
  }

  endOwnTurn(): void {
    this.ownTurn = false;
    this.cutoff = this.now();
    this.baselined = false;
    this.marker = undefined;
    this.nextReadAt = 0;
  }

  skip(messageId: string): void {
    this.seen.add(messageId);
  }

  private shown(message: ExportedThreadMessage): ExportedThreadMessage[] {
    return this.sink.view ? this.sink.view([message]) : [message];
  }

  private async author(message: ExportedThreadMessage): Promise<string | undefined> {
    if (!this.sink.author) return undefined;
    try {
      return await this.sink.author(message);
    } catch {
      return undefined;
    }
  }

  async tick(marker: string | undefined): Promise<void> {
    if (this.ownTurn || marker === undefined) return;
    const pending = this.open !== 'idle' || this.busy || this.settling || !this.baselined;
    if (marker === this.marker && !pending) return;
    if (this.now() < this.nextReadAt) return;

    const startedAt = this.now();
    const snapshot = await this.source.read(this.threadId);
    // Large threads take seconds to export; never spend most of the time reading.
    this.nextReadAt = this.now() + Math.min(60_000, 2 * (this.now() - startedAt));
    if (this.ownTurn) return;
    this.marker = marker;

    if (!this.baselined) this.baseline(snapshot);
    const { updates, complete } = await this.collect(snapshot);
    const state = classifyAgentState(snapshot.agentState);

    this.busy = state !== 'idle';
    // Amp also works on things the client does not show: only visible updates or an approval open a burst.
    if ((updates.length > 0 || state === 'requires_action') && this.open === 'idle') {
      this.open = 'running';
      await this.sink.state('running');
    }
    for (const update of updates) await this.sink.update(update);
    this.settling = !complete;
    if (this.open === 'idle' || this.open === state || (state === 'idle' && !complete)) return;
    this.open = state;
    await this.sink.state(state);
  }

  private baseline(snapshot: ThreadSnapshot): void {
    this.conversion = createAcpConversionState();
    for (const message of snapshot.messages) {
      if (createdAt(message) > this.cutoff) continue;
      const key = messageKey(message);
      if (key && !isPartial(message)) this.seen.add(key);
      for (const block of blocks(message)) {
        if (block.type === 'tool_result' && block.toolUseID) this.seenResults.add(block.toolUseID);
      }
    }
    this.baselined = true;
  }

  private async collect(snapshot: ThreadSnapshot): Promise<{ updates: SessionUpdate[]; complete: boolean }> {
    const updates: SessionUpdate[] = [];
    for (const message of snapshot.messages) {
      const key = messageKey(message);
      if (!key) continue;
      if (isPartial(message)) return { updates, complete: false };
      const fresh = !this.seen.has(key);
      this.seen.add(key);
      const content = blocks(message).flatMap((block): Block[] => {
        if (block.type !== 'tool_result') return fresh ? [block] : [];
        const id = block.toolUseID;
        const status = block.run?.status;
        if (!id || !status || this.seenResults.has(id) || !TERMINAL_RUN_STATUS.has(status)) return [];
        this.seenResults.add(id);
        if (status === 'done') return [block];
        const error = block.run?.error ?? status;
        return [{ ...block, run: { status: 'done', result: typeof error === 'string' ? error : JSON.stringify(error) } }];
      });
      if (content.length === 0) continue;
      const notifications = historyToNotifications(this.shown({ ...message, content }), '', this.conversion);
      const author = notifications.some((notification) => notification.update.sessionUpdate === 'user_message_chunk')
        ? await this.author(message)
        : undefined;
      for (const notification of notifications) {
        updates.push(quoteOutsideMessage(notification.update, author));
      }
    }
    return { updates, complete: true };
  }
}

function runAmp(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AMP_CLI_PATH ?? 'amp', args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
    });
    const stdout: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString());
      else reject(new Error(`amp ${args.slice(0, 2).join(' ')} exited with code ${code}`));
    });
  });
}

export const ampFollowSource: FollowSource = {
  async probe() {
    const threads = JSON.parse(await runAmp(['threads', 'list', '--json', '--include-archived', '--limit', '100'], 30_000)) as
      { id: string; updated: string; messageCount?: number }[];
    return new Map(threads.map((thread) => [thread.id, `${thread.updated}:${thread.messageCount ?? ''}`]));
  },
  async read(threadId) {
    const thread = JSON.parse(await runAmp(['threads', 'export', threadId], 120_000)) as {
      messages?: ExportedThreadMessage[];
      meta?: { lastKnownAgentState?: { state?: string } };
    };
    const agentState = thread.meta?.lastKnownAgentState?.state;
    return { messages: thread.messages ?? [], ...(agentState ? { agentState } : {}) };
  },
};

export class LiveFollow {
  private readonly followers = new Map<string, ThreadFollower>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;

  constructor(
    private readonly source: FollowSource = ampFollowSource,
    private readonly intervalMs = Math.max(2_000, Number(process.env.AMP_ACP_FOLLOW_INTERVAL_MS) || 4_000),
  ) {}

  get(sessionId: string): ThreadFollower | undefined {
    return this.followers.get(sessionId);
  }

  follow(sessionId: string, threadId: string, sink: FollowSink): ThreadFollower {
    const existing = this.followers.get(sessionId);
    if (existing?.threadId === threadId) return existing;
    const follower = new ThreadFollower(threadId, this.source, sink);
    this.followers.set(sessionId, follower);
    this.schedule();
    return follower;
  }

  stop(sessionId: string): void {
    this.followers.delete(sessionId);
    if (this.followers.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (this.timer || this.followers.size === 0) return;
    this.timer = setTimeout(() => void this.poll(), Math.min(60_000, this.intervalMs * 2 ** this.failures));
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    try {
      const markers = await this.source.probe();
      const results = await Promise.allSettled(
        [...this.followers.values()].map((follower) => follower.tick(markers.get(follower.threadId))),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
      this.failures = 0;
    } catch (error) {
      this.failures = Math.min(this.failures + 1, 5);
      console.error('[acp-follow] could not read Amp thread state', error);
    } finally {
      this.timer = undefined;
      this.schedule();
    }
  }
}

/** What a session's follower exposes to the turn code. */
export interface Follower {
  readonly threadId: string;
  beginOwnTurn(): void;
  endOwnTurn(): void;
  /** The client sent this message itself and shows it already. */
  skip(messageId: string): void;
}

export interface Follow {
  follow(sessionId: string, threadId: string, sink: FollowSink): Follower;
  get(sessionId: string): Follower | undefined;
  stop(sessionId: string): void;
}

/** The part of the API client a stream follower needs. */
export interface ThreadEventSource {
  eventCursor(threadId: string, signal?: AbortSignal): Promise<number>;
  events(threadId: string, options: { cursor?: number; signal: AbortSignal }): AsyncIterable<ThreadEvent>;
}

const isUnfinished = (content: unknown[]) =>
  content.some((block) => (block as { blockState?: string }).blockState !== undefined && (block as { blockState?: string }).blockState !== 'complete');

/** Follows one thread through its event stream, from now on. */
export class StreamFollower implements Follower {
  private readonly controller = new AbortController();
  private readonly seen = new Set<string>();
  private readonly seenResults = new Set<string>();
  private conversion = createAcpConversionState();
  private open: FollowState = 'idle';
  private ownTurn = false;
  /** Messages from before this time came from the client's own turn, which streamed them already. */
  private cutoff = 0;

  constructor(
    readonly threadId: string,
    private readonly source: ThreadEventSource,
    private readonly sink: FollowSink,
    private readonly onNoStream: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  beginOwnTurn(): void {
    this.ownTurn = true;
    this.open = 'idle';
  }

  endOwnTurn(): void {
    this.ownTurn = false;
    this.cutoff = this.now();
  }

  skip(messageId: string): void {
    this.seen.add(messageId);
  }

  private shown(message: ExportedThreadMessage): ExportedThreadMessage[] {
    return this.sink.view ? this.sink.view([message]) : [message];
  }

  private async author(message: ExportedThreadMessage): Promise<string | undefined> {
    if (!this.sink.author) return undefined;
    try {
      return await this.sink.author(message);
    } catch {
      return undefined;
    }
  }

  stop(): void {
    this.controller.abort();
  }

  async run(): Promise<void> {
    const signal = this.controller.signal;
    try {
      const cursor = await this.source.eventCursor(this.threadId, signal);
      for await (const event of this.source.events(this.threadId, { cursor, signal })) await this.handle(event);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ThreadEventsError && error.status === 404) {
        this.onNoStream();
        return;
      }
      console.error(`[acp-follow] stopped following ${this.threadId}`, error);
    }
  }

  private async handle(event: ThreadEvent): Promise<void> {
    if (event.type === 'agent_state') {
      const state = classifyAgentState(event.state);
      if (this.ownTurn || state === this.open) return;
      // Amp also works on things the client does not show: only an approval opens a burst by itself.
      if (this.open === 'idle' && state !== 'requires_action') return;
      this.open = state;
      await this.sink.state(state);
      return;
    }
    if (event.type !== 'message') return;
    const message = event.message;
    if (message.role === 'info' || !Array.isArray(message.content) || isUnfinished(message.content)) return;
    const fresh = !this.seen.has(message.messageID);
    this.seen.add(message.messageID);
    const content = (message.content as Block[]).filter((block) => {
      if (block.type !== 'tool_result') return fresh;
      if (!block.toolUseID || this.seenResults.has(block.toolUseID)) return false;
      this.seenResults.add(block.toolUseID);
      return true;
    });
    const created = message.createdAt ? Date.parse(message.createdAt) : NaN;
    if (this.ownTurn || content.length === 0 || created < this.cutoff) return;
    const notifications = historyToNotifications(this.shown({ ...message, content }), '', this.conversion);
    if (notifications.length === 0) return;
    const author = notifications.some((notification) => notification.update.sessionUpdate === 'user_message_chunk')
      ? await this.author(message)
      : undefined;
    const updates = notifications.map((notification) => quoteOutsideMessage(notification.update, author));
    if (this.open === 'idle') {
      this.open = 'running';
      await this.sink.state('running');
    }
    for (const update of updates) await this.sink.update(update);
  }
}

/**
 * Follows threads through Amp's event stream (`AMP_ACP_API_TOKEN_FILE`), and
 * falls back to polling for threads that have none, such as local threads.
 */
export class StreamLiveFollow implements Follow {
  private readonly streams = new Map<string, StreamFollower>();

  constructor(
    private readonly source: ThreadEventSource,
    private readonly fallback: Follow = new LiveFollow(),
  ) {}

  get(sessionId: string): Follower | undefined {
    return this.streams.get(sessionId) ?? this.fallback.get(sessionId);
  }

  follow(sessionId: string, threadId: string, sink: FollowSink): Follower {
    const existing = this.get(sessionId);
    if (existing?.threadId === threadId) return existing;
    this.stop(sessionId);
    const follower = new StreamFollower(threadId, this.source, sink, () => {
      if (this.streams.get(sessionId) !== follower) return;
      this.streams.delete(sessionId);
      this.fallback.follow(sessionId, threadId, sink);
    });
    this.streams.set(sessionId, follower);
    void follower.run();
    return follower;
  }

  stop(sessionId: string): void {
    this.streams.get(sessionId)?.stop();
    this.streams.delete(sessionId);
    this.fallback.stop(sessionId);
  }
}
