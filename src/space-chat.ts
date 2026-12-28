import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Posts to an Amp Space chat the way the Amp web and desktop apps do: a thread-actor
 * token, then one JSON-RPC frame over the Space's Rivet WebSocket. Amp has no public
 * API or CLI command for this yet. Off unless `AMP_ACP_SPACE_CHAT_WRITE=1`; remove
 * this module once Amp supports Spaces officially.
 */

export function spaceChatWriteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AMP_ACP_SPACE_CHAT_WRITE?.trim() === '1';
}

export class SpaceChatError extends Error {}

export interface SpaceChatOptions {
  baseUrl?: string;
  secretsFile?: string;
  /** The Rivet publishable key; read from the Amp CLI binary when unset. */
  rivetToken?: string;
  /** Runs an Amp CLI command so the CLI refreshes its stored access token. */
  refreshToken?: () => Promise<void>;
  timeoutMs?: number;
  /** Wait for the actor's first frame before posting, at most this long. */
  settleMs?: number;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Amp's message ID format: `M-` and 22 base62 characters. */
export function newSpaceMessageId(): string {
  let value = BigInt(`0x${crypto.randomBytes(16).toString('hex')}`);
  let id = '';
  for (let i = 0; i < 22; i++) {
    id = BASE62[Number(value % 62n)] + id;
    value /= 62n;
  }
  return `M-${id}`;
}

export function defaultAmpBaseUrl(baseUrl?: string): string {
  return (baseUrl ?? process.env.AMP_URL ?? 'https://ampcode.com').replace(/\/$/, '');
}

/** The Amp CLI's stored sign-in; `AMP_ACP_AMP_SECRETS_FILE` points elsewhere, as tests do. */
export function defaultSecretsFile(): string {
  const override = process.env.AMP_ACP_AMP_SECRETS_FILE?.trim();
  if (override) return override;
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'amp', 'secrets.json');
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function expiresAt(jwt: string): number | undefined {
  const exp = decodeJwtPayload(jwt)?.exp;
  return typeof exp === 'number' ? exp * 1000 : undefined;
}

/** Subject claim (`user_...`) from an Amp CLI JWT, when present. */
export function jwtSubject(jwt: string): string | undefined {
  const sub = decodeJwtPayload(jwt)?.sub;
  return typeof sub === 'string' && sub.trim() ? sub.trim() : undefined;
}

function readSecrets(secretsFile: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function storedToken(secretsFile: string, baseUrl: string): string | undefined {
  const token = readSecrets(secretsFile)?.[`apiKey@${baseUrl}/`];
  return typeof token === 'string' && token ? token : undefined;
}

function hasStoredSignIn(secretsFile: string, baseUrl: string): boolean {
  const secrets = readSecrets(secretsFile);
  if (!secrets) return false;
  if (typeof secrets[`apiKey@${baseUrl}/`] === 'string') return true;
  return Object.keys(secrets).some((key) => key.startsWith('oauth-refresh-token@'));
}

const fresh = (token: string) => (expiresAt(token) ?? Infinity) > Date.now() + 60_000;

export interface AccessTokenOptions extends SpaceChatOptions {
  /** Skip calling `refreshToken` when no Amp CLI sign-in is stored (for best-effort lookups). */
  refreshOnlyIfSignedIn?: boolean;
  /** Force a refresh even if the stored token has not expired yet (e.g. after HTTP 401). */
  forceRefresh?: boolean;
}

/** The Amp CLI keeps a short-lived access token in its secrets file and refreshes it on use. */
export async function readAmpAccessToken(options: AccessTokenOptions = {}): Promise<string> {
  const baseUrl = defaultAmpBaseUrl(options.baseUrl);
  const secretsFile = options.secretsFile ?? defaultSecretsFile();
  let token = storedToken(secretsFile, baseUrl);
  const needsRefresh = options.forceRefresh || !token || !fresh(token);
  const canRefresh = options.refreshToken && (!options.refreshOnlyIfSignedIn || hasStoredSignIn(secretsFile, baseUrl));
  if (needsRefresh && canRefresh) {
    await options.refreshToken!();
    token = storedToken(secretsFile, baseUrl);
  }
  if (token && fresh(token)) return token;
  if (!token && process.env.AMP_API_KEY) return process.env.AMP_API_KEY;
  throw new SpaceChatError('Your Amp sign-in has expired. Run `amp login`, then send the message again.');
}

let cachedRivetToken: string | undefined;

/** The web and desktop apps ship this publishable key; the CLI binary carries it too. */
export function resolveRivetToken(explicit?: string): string {
  const fromExplicit = explicit?.trim();
  if (fromExplicit) return fromExplicit;
  const fromEnv = process.env.AMP_RIVET_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (cachedRivetToken) return cachedRivetToken;
  const candidates = [process.env.AMP_ACP_AMP_BINARY, path.join(os.homedir(), '.amp', 'bin', 'amp'), process.env.AMP_CLI_PATH];
  for (const file of candidates) {
    if (!file) continue;
    let binary: Buffer;
    try {
      binary = fs.readFileSync(file);
    } catch {
      continue;
    }
    for (let at = binary.indexOf('pk_'); at !== -1; at = binary.indexOf('pk_', at + 3)) {
      const match = /^pk_[A-Za-z0-9]{40,70}/.exec(binary.subarray(at, at + 80).toString('latin1'));
      if (match) return (cachedRivetToken = match[0]);
    }
  }
  throw new SpaceChatError('Could not find the Amp realtime key in the Amp CLI binary. Set AMP_RIVET_TOKEN.');
}

export interface ThreadActorCredentials {
  wsToken: string;
  userId?: string;
  ownerUserId?: string;
  capability?: string;
}

export async function fetchThreadActorToken(
  baseUrl: string,
  token: string,
  spaceId: string,
  capabilities: readonly string[] = ['contribute', 'write'],
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<ThreadActorCredentials> {
  const fetcher = options.fetcher ?? fetch;
  let status = 0;
  // `contribute` is what members of a shared Space get; owners may need `write`.
  for (const capability of capabilities) {
    const url = `${baseUrl}/api/thread-actors?threadId=${encodeURIComponent(spaceId)}&capability=${capability}`;
    const response = await fetcher(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: spaceId, capability }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    status = response.status;
    if (response.ok) {
      const body = await response.json() as {
        wsToken?: unknown;
        userId?: unknown;
        ownerUserId?: unknown;
        capability?: unknown;
      };
      if (typeof body.wsToken === 'string' && body.wsToken) {
        return {
          wsToken: body.wsToken,
          ...(typeof body.userId === 'string' && body.userId ? { userId: body.userId } : {}),
          ...(typeof body.ownerUserId === 'string' && body.ownerUserId ? { ownerUserId: body.ownerUserId } : {}),
          ...(typeof body.capability === 'string' && body.capability ? { capability: body.capability } : {}),
        };
      }
      throw new SpaceChatError('Amp answered without a realtime token.');
    }
    await response.body?.cancel();
    if (status !== 403) break;
  }
  if (status === 401) throw new SpaceChatError('Amp refused your sign-in (HTTP 401). Run `amp login`, then send the message again.');
  if (status === 403) throw new SpaceChatError('Amp does not let you post in this Space (HTTP 403).');
  if (status === 404) throw new SpaceChatError('Amp does not know this Space (HTTP 404).');
  throw new SpaceChatError(`Amp refused to open the Space chat (HTTP ${status}).`);
}

/** Posts one text message to a Space chat and resolves once Amp acknowledges it. */
export async function postSpaceChatMessage(spaceId: string, text: string, options: SpaceChatOptions = {}): Promise<{ messageId: string }> {
  const baseUrl = defaultAmpBaseUrl(options.baseUrl);
  const token = await readAmpAccessToken({ ...options, baseUrl });
  const rvtToken = resolveRivetToken(options.rivetToken);
  const { wsToken } = await fetchThreadActorToken(baseUrl, token, spaceId, ['contribute', 'write']);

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
  const messageId = newSpaceMessageId();
  const requestId = `thread-client-${Date.now()}-0`;
  const frame = JSON.stringify({
    jsonrpc: '2.0',
    id: requestId,
    method: 'client_post_space_chat_message',
    params: { messageId, content: [{ type: 'text', text }] },
  });

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    let sent = false;
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearTimeout(settle);
      ws.close(1000);
      if (error) reject(error);
      else resolve({ messageId });
    };
    const send = () => {
      if (sent || done) return;
      sent = true;
      ws.send(frame);
    };
    // Once the frame is out, Amp may have the message even without an ack: never post it twice.
    const timeout = setTimeout(() => finish(new SpaceChatError(sent
      ? 'Amp did not confirm the post. Check the Space on the web before you send it again.'
      : 'Could not reach the Space chat in time.')), options.timeoutMs ?? 15_000);
    let settle: ReturnType<typeof setTimeout> | undefined;
    ws.addEventListener('open', () => { settle = setTimeout(send, options.settleMs ?? 800); });
    ws.addEventListener('message', (event) => {
      send();
      if (typeof event.data !== 'string') return;
      let message: { id?: unknown; error?: { message?: unknown }; result?: unknown };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== requestId) return;
      if (message.error) {
        const reason = typeof message.error.message === 'string' ? message.error.message : 'unknown error';
        finish(new SpaceChatError(`Amp refused the post: ${reason}`));
      } else {
        finish();
      }
    });
    ws.addEventListener('error', () => finish(new SpaceChatError(sent
      ? 'The Space chat connection failed after sending. Check the Space on the web before you send it again.'
      : 'Could not connect to the Space chat.')));
    ws.addEventListener('close', () => finish(new SpaceChatError(sent
      ? 'The Space chat closed before Amp confirmed the post. Check the Space on the web before you send it again.'
      : 'The Space chat closed the connection.')));
  });
}
