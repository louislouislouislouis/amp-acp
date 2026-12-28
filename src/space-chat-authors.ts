import type { SessionNotification } from '@agentclientprotocol/sdk';
import {
  defaultAmpBaseUrl,
  defaultSecretsFile,
  fetchThreadActorToken,
  jwtSubject,
  readAmpAccessToken,
  resolveRivetToken,
  type SpaceChatOptions,
} from './space-chat.js';
import type { ExportedThreadMessage } from './thread-history.js';

/**
 * Resolves human authors for outside messages in Amp Spaces and multiplayer
 * threads, mapping `messageId -> userId -> displayName` with in-memory caches.
 *
 * Strictly read-only and fail-open: any auth, network, or protocol error falls
 * back to `undefined`, so callers keep the default outside-message heading.
 */

const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_WS_TIMEOUT_MS = 4_000;
const DEFAULT_MEMBERS_TTL_MS = 15 * 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_CACHED_MESSAGES = 2_000;
const MAX_AUTHOR_LABEL_LENGTH = 80;

const POST_ID_PATTERN = /<post id="([^"]+)" \/>/;

export function spaceChatAuthorsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AMP_ACP_SPACE_CHAT_AUTHORS?.trim().toLowerCase();
  return value !== '0' && value !== 'false';
}

export interface MessageAuthorHint {
  messageId?: string;
  fromUserId?: string;
}

export interface ResolvedMessageAuthor {
  /** Sanitized human display name (or `'You'` when the current user has no resolved name). */
  name: string;
  isSelf: boolean;
}

export type MessageAuthorLookup = (
  threadId: string,
  message: ExportedThreadMessage,
  isSpace: boolean,
) => Promise<ResolvedMessageAuthor | undefined>;

export type OutsideAuthorLookup = (
  threadId: string,
  message: ExportedThreadMessage,
  isSpace: boolean,
) => Promise<string | undefined>;

export interface SpaceChatAuthorOptions extends SpaceChatOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  httpTimeoutMs?: number;
  wsTimeoutMs?: number;
  membersTtlMs?: number;
  negativeTtlMs?: number;
  failureCooldownMs?: number;
  maxCachedMessages?: number;
  env?: NodeJS.ProcessEnv;
}

interface InternalRpcResponse<T> {
  ok?: unknown;
  result?: T;
  error?: { code?: unknown; message?: unknown };
}

interface TranscriptPageResult {
  messages?: {
    protocolMessageID?: unknown;
    role?: unknown;
    meta?: { fromUserID?: unknown; fromUserId?: unknown };
  }[];
}

interface WorkspaceMembersResult {
  members?: {
    userID?: unknown;
    displayName?: unknown;
    username?: unknown;
  }[];
}

interface UserProfileFields {
  id?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  displayName?: unknown;
  username?: unknown;
}

interface ResolveWorkspaceUsersResult {
  users?: UserProfileFields[];
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function extractPostIdFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const match = POST_ID_PATTERN.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Reads any message ID and author user ID already attached to an exported or streamed message. */
export function extractMessageAuthorHint(message: ExportedThreadMessage): MessageAuthorHint {
  const raw = message as ExportedThreadMessage & {
    messageID?: unknown;
    meta?: { fromUserID?: unknown; fromUserId?: unknown };
    author?: { type?: unknown; userId?: unknown };
  };
  const messageId =
    nonEmptyString(raw.protocolMessageID)
    ?? nonEmptyString(raw.messageID)
    ?? nonEmptyString(raw.messageId)
    ?? extractPostIdFromContent(raw.content);
  const fromAuthor = raw.author?.type === 'user' ? nonEmptyString(raw.author.userId) : undefined;
  const fromUserId =
    nonEmptyString(raw.meta?.fromUserID)
    ?? nonEmptyString(raw.meta?.fromUserId)
    ?? fromAuthor;
  return {
    ...(messageId ? { messageId } : {}),
    ...(fromUserId ? { fromUserId } : {}),
  };
}

function nameFromProfile(profile: UserProfileFields): string | undefined {
  const display = nonEmptyString(profile.displayName);
  if (display) return display;
  const first = nonEmptyString(profile.firstName);
  const last = nonEmptyString(profile.lastName);
  const full = [first, last].filter((part): part is string => Boolean(part)).join(' ').trim();
  if (full) return full;
  const username = nonEmptyString(profile.username);
  return username ? `@${username.replace(/^@+/, '')}` : undefined;
}

function sanitizeDisplayName(name: string): string {
  return name
    .replace(/\s+/g, ' ')
    .replace(/[*`[\]<>]/g, '')
    .trim()
    .slice(0, MAX_AUTHOR_LABEL_LENGTH)
    .trim();
}

/** Formats a resolved name for the Markdown quote heading, marking the signed-in user's own posts. */
export function formatAuthorLabel(name: string | undefined, isCurrentUser: boolean): string | undefined {
  const clean = name ? sanitizeDisplayName(name) : '';
  if (clean) return isCurrentUser ? `${clean} (via Amp)` : clean;
  if (isCurrentUser) return 'You (via Amp)';
  return undefined;
}

/**
 * Prefixes a colleague's replayed `user_message_chunk` with `**<Name>**\n\n`.
 * Current-user messages (`isSelf`), unknown authors, and non-user updates pass
 * through unchanged. Multi-block messages are prefixed once on the first text
 * chunk, without adding extra blank lines or duplicating an existing heading.
 */
export function prefixReplayAuthor(
  notifications: SessionNotification[],
  author: ResolvedMessageAuthor | undefined,
): SessionNotification[] {
  if (!author || author.isSelf) return notifications;
  const name = sanitizeDisplayName(author.name);
  if (!name) return notifications;
  const heading = `**${name}**`;

  const firstTextIndex = notifications.findIndex(
    (notification) =>
      notification.update.sessionUpdate === 'user_message_chunk'
      && notification.update.content.type === 'text'
      && notification.update.content.text.trim().length > 0,
  );
  if (firstTextIndex !== -1) {
    return notifications.map((notification, index) => {
      if (index !== firstTextIndex) return notification;
      const update = notification.update;
      if (update.sessionUpdate !== 'user_message_chunk' || update.content.type !== 'text') return notification;
      const trimmedStart = update.content.text.replace(/^\n+/, '');
      if (trimmedStart === heading || trimmedStart.startsWith(`${heading}\n`)) return notification;
      return {
        ...notification,
        update: {
          ...update,
          content: {
            ...update.content,
            text: `${heading}\n\n${trimmedStart}`,
          },
        },
      };
    });
  }

  const firstUserIndex = notifications.findIndex(
    (notification) => notification.update.sessionUpdate === 'user_message_chunk',
  );
  if (firstUserIndex === -1) return notifications;
  const firstUser = notifications[firstUserIndex]!;
  const messageId = 'messageId' in firstUser.update ? firstUser.update.messageId : undefined;
  const headingNotification: SessionNotification = {
    sessionId: firstUser.sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: heading },
      ...(messageId ? { messageId } : {}),
    },
  };
  return [
    ...notifications.slice(0, firstUserIndex),
    headingNotification,
    ...notifications.slice(firstUserIndex),
  ];
}

class HttpStatusError extends Error {
  constructor(readonly status: number, readonly label: string) {
    super(`${label} failed (HTTP ${status})`);
  }
}

export class SpaceChatAuthorResolver {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly httpTimeoutMs: number;
  private readonly wsTimeoutMs: number;
  private readonly membersTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly failureCooldownMs: number;
  private readonly maxCachedMessages: number;
  private readonly env: NodeJS.ProcessEnv;

  /** `${threadId}:${messageId}` -> `userId` */
  private readonly messageAuthors = new Map<string, string>();
  /** `${threadId}:${messageId}` -> expiry timestamp */
  private readonly unresolvedMessages = new Map<string, number>();
  /** `userId` -> display name */
  private readonly userNames = new Map<string, string>();
  /** `userId` -> expiry timestamp */
  private readonly unresolvedUsers = new Map<string, number>();
  /** `threadId` -> cooldown-until timestamp after fetch errors */
  private readonly threadCooldownUntil = new Map<string, number>();
  /** `spaceId` -> cooldown-until timestamp after Space WS/actor errors */
  private readonly wsCooldownUntil = new Map<string, number>();

  private currentUserId: string | undefined;
  private userInfoLoaded = false;
  private userInfoCooldownUntil = 0;
  private membersLoadedAt = 0;
  private authCooldownUntil = 0;
  private membersCooldownUntil = 0;

  private tokenInFlight: Promise<string | undefined> | undefined;
  private readonly transcriptInFlight = new Map<string, Promise<void>>();
  private readonly wsInFlight = new Map<string, Promise<void>>();
  private membersInFlight: Promise<void> | undefined;
  private userInfoInFlight: Promise<void> | undefined;
  private readonly userResolveInFlight = new Map<string, Promise<void>>();

  constructor(private readonly options: SpaceChatAuthorOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.wsTimeoutMs = options.wsTimeoutMs ?? DEFAULT_WS_TIMEOUT_MS;
    this.membersTtlMs = options.membersTtlMs ?? DEFAULT_MEMBERS_TTL_MS;
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
    this.failureCooldownMs = options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
    this.maxCachedMessages = options.maxCachedMessages ?? DEFAULT_MAX_CACHED_MESSAGES;
    this.env = options.env ?? process.env;
  }

  /**
   * Resolves the structured human author (`{ name, isSelf }`) of a message,
   * or `undefined` when disabled, unauthenticated, unknown, or on any error.
   */
  async resolveAuthor(
    threadId: string,
    message: ExportedThreadMessage,
    isSpace = false,
  ): Promise<ResolvedMessageAuthor | undefined> {
    if (!spaceChatAuthorsEnabled(this.env)) return undefined;
    const hint = extractMessageAuthorHint(message);
    if (!hint.fromUserId && !hint.messageId) return undefined;

    try {
      const userId = hint.fromUserId ?? (await this.resolveMessageUserId(threadId, hint.messageId!, isSpace));
      if (!userId) return undefined;
      return await this.resolveUserAuthor(userId);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves a human-readable heading (e.g. `"Robert Ziegler"` or `"Louis Lombard (via Amp)"`)
   * for an outside user message, or `undefined` to fall back to the generic label.
   */
  async resolve(threadId: string, message: ExportedThreadMessage, isSpace = false): Promise<string | undefined> {
    const author = await this.resolveAuthor(threadId, message, isSpace);
    return author ? formatAuthorLabel(author.name, author.isSelf) : undefined;
  }

  private baseUrl(): string {
    return defaultAmpBaseUrl(this.options.baseUrl);
  }

  private cacheMessageAuthor(threadId: string, messageId: string, userId: string): void {
    const key = `${threadId}:${messageId}`;
    this.unresolvedMessages.delete(key);
    if (!this.messageAuthors.has(key) && this.messageAuthors.size >= this.maxCachedMessages) {
      const oldest = this.messageAuthors.keys().next().value;
      if (oldest !== undefined) this.messageAuthors.delete(oldest);
    }
    this.messageAuthors.set(key, userId);
  }

  private markUnresolvedMessage(key: string): void {
    if (!this.unresolvedMessages.has(key) && this.unresolvedMessages.size >= this.maxCachedMessages) {
      const oldest = this.unresolvedMessages.keys().next().value;
      if (oldest !== undefined) this.unresolvedMessages.delete(oldest);
    }
    this.unresolvedMessages.set(key, this.now() + this.negativeTtlMs);
  }

  private async getToken(forceRefresh = false): Promise<string | undefined> {
    if (!forceRefresh && this.now() < this.authCooldownUntil) return undefined;
    if (!forceRefresh && this.tokenInFlight) return this.tokenInFlight;
    let promise: Promise<string | undefined> | undefined;
    promise = (async () => {
      try {
        const token = await readAmpAccessToken({
          ...this.options,
          baseUrl: this.baseUrl(),
          secretsFile: this.options.secretsFile ?? defaultSecretsFile(),
          refreshOnlyIfSignedIn: true,
          forceRefresh,
        });
        this.authCooldownUntil = 0;
        const sub = jwtSubject(token);
        if (sub) this.currentUserId = sub;
        return token;
      } catch {
        this.authCooldownUntil = this.now() + this.failureCooldownMs;
        return undefined;
      } finally {
        if (this.tokenInFlight === promise) this.tokenInFlight = undefined;
      }
    })();
    this.tokenInFlight = promise;
    return promise;
  }

  private async internalRpc<T>(method: string, params: Record<string, unknown>): Promise<T | undefined> {
    let token = await this.getToken(false);
    if (!token) return undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetcher(`${this.baseUrl()}/api/internal?${encodeURIComponent(method)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(this.httpTimeoutMs),
      });
      if (response.status === 401 && attempt === 0 && this.options.refreshToken) {
        await response.body?.cancel();
        token = await this.getToken(true);
        if (!token) return undefined;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpStatusError(response.status, method);
      }
      const payload = (await response.json()) as InternalRpcResponse<T>;
      if (payload?.ok !== true || !payload.result) return undefined;
      return payload.result;
    }
    return undefined;
  }

  private async resolveMessageUserId(threadId: string, messageId: string, isSpace: boolean): Promise<string | undefined> {
    const key = `${threadId}:${messageId}`;
    const cached = this.messageAuthors.get(key);
    if (cached) return cached;

    const negativeUntil = this.unresolvedMessages.get(key);
    if (negativeUntil !== undefined && this.now() < negativeUntil) return undefined;
    if (this.now() < (this.threadCooldownUntil.get(threadId) ?? 0)) return undefined;

    await this.fetchTranscriptAuthors(threadId);
    const fromTranscript = this.messageAuthors.get(key);
    if (fromTranscript) return fromTranscript;

    if (isSpace) {
      await this.fetchSpaceChatSnapshot(threadId);
      const fromSnapshot = this.messageAuthors.get(key);
      if (fromSnapshot) return fromSnapshot;
    }

    this.markUnresolvedMessage(key);
    return undefined;
  }

  private async fetchTranscriptAuthors(threadId: string): Promise<void> {
    const existing = this.transcriptInFlight.get(threadId);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const result = await this.internalRpc<TranscriptPageResult>('getThreadInitialTranscriptPage', { thread: threadId });
        for (const msg of result?.messages ?? []) {
          const id = nonEmptyString(msg.protocolMessageID);
          const userId = nonEmptyString(msg.meta?.fromUserID) ?? nonEmptyString(msg.meta?.fromUserId);
          if (id && userId) this.cacheMessageAuthor(threadId, id, userId);
        }
      } catch (error) {
        this.threadCooldownUntil.set(threadId, this.now() + this.failureCooldownMs);
        this.logSafeError('getThreadInitialTranscriptPage', error);
      } finally {
        this.transcriptInFlight.delete(threadId);
      }
    })();

    this.transcriptInFlight.set(threadId, promise);
    return promise;
  }

  private async fetchSpaceChatSnapshot(spaceId: string): Promise<void> {
    if (this.now() < (this.wsCooldownUntil.get(spaceId) ?? 0)) return;
    const existing = this.wsInFlight.get(spaceId);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const token = await this.getToken(false);
        if (!token) return;
        const rvtToken = resolveRivetToken(this.options.rivetToken);
        const baseUrl = this.baseUrl();
        const creds = await fetchThreadActorToken(baseUrl, token, spaceId, ['read', 'contribute'], {
          fetcher: this.fetcher,
          signal: AbortSignal.timeout(this.httpTimeoutMs),
        });
        if (creds.userId) this.currentUserId = creds.userId;

        const messages = await this.readSpaceChatMessages(baseUrl, spaceId, rvtToken, creds.wsToken);
        if (messages.length > 0) this.threadCooldownUntil.delete(spaceId);
        for (const entry of messages) {
          this.cacheMessageAuthor(spaceId, entry.messageId, entry.userId);
        }
      } catch (error) {
        this.wsCooldownUntil.set(spaceId, this.now() + this.failureCooldownMs);
        this.logSafeError('space_chat snapshot', error);
      } finally {
        this.wsInFlight.delete(spaceId);
      }
    })();

    this.wsInFlight.set(spaceId, promise);
    return promise;
  }

  /** Opens a strictly read-only Rivet WebSocket, captures the initial `space_chat` frame, and closes. */
  private readSpaceChatMessages(
    baseUrl: string,
    spaceId: string,
    rvtToken: string,
    wsToken: string,
  ): Promise<{ messageId: string; userId: string }[]> {
    const query = new URLSearchParams({
      'rvt-namespace': 'default',
      'rvt-method': 'get',
      'rvt-key': spaceId,
      'rvt-token': rvtToken,
      'rvt-skip-ready-wait': 'true',
    });
    const url = `${baseUrl.replace(/^http/, 'ws')}/actors/gateway/threadActor/websocket/?${query}`;
    const protocols = [
      'rivet',
      'rivet_encoding.bare',
      'rivet_skip_ready_wait',
      `rivet_conn_params.${encodeURIComponent(JSON.stringify({ wsToken, transport: 'json-rpc' }))}`,
    ];

    return new Promise((resolve) => {
      const ws = new WebSocket(url, protocols);
      let done = false;
      const finish = (entries: { messageId: string; userId: string }[]) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        try {
          ws.close(1000);
        } catch {
          // Ignore close errors on already-closed sockets.
        }
        resolve(entries);
      };

      const timeout = setTimeout(() => finish([]), this.wsTimeoutMs);
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        let frame: { method?: unknown; params?: { messages?: unknown } };
        try {
          frame = JSON.parse(event.data) as { method?: unknown; params?: { messages?: unknown } };
        } catch {
          return;
        }
        if (frame.method !== 'space_chat' || !Array.isArray(frame.params?.messages)) return;
        const entries: { messageId: string; userId: string }[] = [];
        for (const item of frame.params.messages) {
          if (!item || typeof item !== 'object') continue;
          const record = item as { messageId?: unknown; author?: { type?: unknown; userId?: unknown } };
          const messageId = nonEmptyString(record.messageId);
          const userId = record.author?.type === 'user' ? nonEmptyString(record.author.userId) : undefined;
          if (messageId && userId) entries.push({ messageId, userId });
        }
        finish(entries);
      });
      ws.addEventListener('error', () => finish([]));
      ws.addEventListener('close', () => finish([]));
    });
  }

  private async resolveUserAuthor(userId: string): Promise<ResolvedMessageAuthor | undefined> {
    // Reading the token also extracts `currentUserId` from JWT `sub` at zero network cost.
    if (!this.currentUserId) await this.getToken(false);

    let name = this.userNames.get(userId);
    const membersStale = this.membersLoadedAt === 0 || this.now() - this.membersLoadedAt > this.membersTtlMs;
    if (!name && membersStale) {
      await this.loadWorkspaceMembers();
      name = this.userNames.get(userId);
    }

    if (!this.currentUserId && !this.userInfoLoaded) {
      await this.loadCurrentUserInfo();
      name = this.userNames.get(userId);
    }

    if (!name) {
      const negativeUntil = this.unresolvedUsers.get(userId);
      if (negativeUntil === undefined || this.now() >= negativeUntil) {
        if (userId === this.currentUserId && !this.userInfoLoaded) {
          await this.loadCurrentUserInfo();
        } else {
          await this.resolveSingleUser(userId);
        }
        name = this.userNames.get(userId);
        if (!name) this.unresolvedUsers.set(userId, this.now() + this.negativeTtlMs);
      }
    }

    const isSelf = this.currentUserId !== undefined && userId === this.currentUserId;
    const clean = name ? sanitizeDisplayName(name) : '';
    if (clean) return { name: clean, isSelf };
    if (isSelf) return { name: 'You', isSelf: true };
    return undefined;
  }

  private async loadWorkspaceMembers(): Promise<void> {
    if (this.now() < this.membersCooldownUntil) return;
    if (this.membersInFlight) return this.membersInFlight;

    this.membersInFlight = (async () => {
      try {
        const result = await this.internalRpc<WorkspaceMembersResult>('listWorkspaceMembers', {});
        if (!result) return;
        for (const member of result.members ?? []) {
          const id = nonEmptyString(member.userID);
          const name = nameFromProfile(member);
          if (id && name) {
            this.userNames.set(id, name);
            this.unresolvedUsers.delete(id);
          }
        }
        this.membersLoadedAt = this.now();
      } catch (error) {
        this.membersCooldownUntil = this.now() + this.failureCooldownMs;
        this.logSafeError('listWorkspaceMembers', error);
      } finally {
        this.membersInFlight = undefined;
      }
    })();

    return this.membersInFlight;
  }

  private async loadCurrentUserInfo(): Promise<void> {
    if (this.userInfoLoaded || this.now() < this.userInfoCooldownUntil) return;
    if (this.userInfoInFlight) return this.userInfoInFlight;

    this.userInfoInFlight = (async () => {
      try {
        const result = await this.internalRpc<UserProfileFields>('getUserInfo', {});
        if (!result) return;
        const id = nonEmptyString(result.id);
        const name = nameFromProfile(result);
        if (id) {
          this.currentUserId = id;
          if (name) {
            this.userNames.set(id, name);
            this.unresolvedUsers.delete(id);
          }
        }
        this.userInfoLoaded = true;
      } catch (error) {
        this.userInfoCooldownUntil = this.now() + this.failureCooldownMs;
        this.logSafeError('getUserInfo', error);
      } finally {
        this.userInfoInFlight = undefined;
      }
    })();

    return this.userInfoInFlight;
  }

  private async resolveSingleUser(userId: string): Promise<void> {
    const existing = this.userResolveInFlight.get(userId);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const result = await this.internalRpc<ResolveWorkspaceUsersResult>('resolveWorkspaceUsers', { userIDs: [userId] });
        for (const user of result?.users ?? []) {
          const id = nonEmptyString(user.id);
          const name = nameFromProfile(user);
          if (id && name) {
            this.userNames.set(id, name);
            this.unresolvedUsers.delete(id);
          }
        }
      } catch (error) {
        this.logSafeError('resolveWorkspaceUsers', error);
      } finally {
        this.userResolveInFlight.delete(userId);
      }
    })();

    this.userResolveInFlight.set(userId, promise);
    return promise;
  }

  /** Logs only safe operation metadata — never tokens, headers, cookies, emails, or raw payloads. */
  private logSafeError(operation: string, error: unknown): void {
    if (error instanceof HttpStatusError) {
      console.error(`[acp-authors] ${operation} failed (HTTP ${error.status})`);
      return;
    }
    const code = error instanceof Error ? error.name : 'Error';
    console.error(`[acp-authors] ${operation} failed (${code})`);
  }
}
