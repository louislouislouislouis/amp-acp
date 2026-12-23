import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractMessageAuthorHint,
  formatAuthorLabel,
  spaceChatAuthorsEnabled,
  SpaceChatAuthorResolver,
} from './space-chat-authors.js';

const spaceId = 'T-01a24223-b8d0-751c-98ff-b695896c89db';
const louisId = 'user_01LOUIS';
const robertId = 'user_01ROBERT';
const erikId = 'user_01ERIK';
const newcomerId = 'user_01NEWCOMER';
const handleOnlyId = 'user_01HANDLE';

function jwt(expiresInSec: number, sub?: string, marker = 'tok'): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({
    exp: Math.floor(Date.now() / 1000) + expiresInSec,
    ...(sub ? { sub } : {}),
    marker,
  })}.sig`;
}

interface FakeServerOptions {
  transcriptMessages?: { protocolMessageID: string; role: string; meta?: { fromUserID?: string } }[];
  spaceChatMessages?: { messageId: string; author: { type: string; userId?: string }; content: { type: string; text: string }[] }[];
  members?: { userID: string; displayName?: string | null; username?: string | null }[];
  resolvedUsers?: { id: string; firstName?: string | null; lastName?: string | null; username?: string | null; email?: string }[];
  userInfo?: { id: string; firstName?: string | null; lastName?: string | null; username?: string | null; email?: string };
  rpcStatus?: Record<string, number>;
  actorStatus?: number;
  failFirstToken?: string;
  wsBehavior?: 'snapshot' | 'close' | 'invalid-json';
}

interface FakeAmpAuthorsServer {
  baseUrl: string;
  rpcs: { method: string; params: unknown; auth: string | null }[];
  actorRequests: { capability: string | null; threadId: string | null }[];
  wsConnections: number;
  wsClientFrames: string[];
  stop(): void;
}

function startFakeServer(options: FakeServerOptions = {}): FakeAmpAuthorsServer {
  const state: Omit<FakeAmpAuthorsServer, 'baseUrl' | 'stop'> = {
    rpcs: [],
    actorRequests: [],
    wsConnections: 0,
    wsClientFrames: [],
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/api/internal' && req.method === 'POST') {
        const auth = req.headers.get('authorization');
        const body = (await req.json()) as { method: string; params: unknown };
        state.rpcs.push({ method: body.method, params: body.params, auth });

        if (options.failFirstToken && auth === `Bearer ${options.failFirstToken}`) {
          return Response.json({ status: 401, message: 'unauthorized', email: 'secret@example.com' }, { status: 401 });
        }
        const forcedStatus = options.rpcStatus?.[body.method];
        if (forcedStatus) {
          return Response.json({ error: 'failed', email: 'secret@example.com' }, { status: forcedStatus });
        }

        switch (body.method) {
          case 'getThreadInitialTranscriptPage':
            return Response.json({
              ok: true,
              result: {
                thread: { id: spaceId, creatorUserID: robertId },
                messages: options.transcriptMessages ?? [],
              },
            });
          case 'listWorkspaceMembers':
            return Response.json({
              ok: true,
              result: {
                workspace: { id: 'ws-1', name: 'acme' },
                members: options.members ?? [
                  { userID: louisId, displayName: 'Louis Lombard', username: null },
                  { userID: robertId, displayName: 'Robert Ziegler', username: null },
                  { userID: erikId, displayName: 'Erik Ziegler', username: 'erikz' },
                  { userID: handleOnlyId, displayName: null, username: 'alexs' },
                ],
              },
            });
          case 'resolveWorkspaceUsers': {
            const requested = ((body.params as { userIDs?: string[] })?.userIDs) ?? [];
            const users = (options.resolvedUsers ?? []).filter((u) => requested.includes(u.id));
            return Response.json({ ok: true, result: { users } });
          }
          case 'getUserInfo':
            return Response.json({
              ok: true,
              result: options.userInfo ?? {
                id: louisId,
                firstName: 'Louis',
                lastName: 'Lombard',
                username: null,
                email: 'secret@example.com',
              },
            });
          default:
            return Response.json({ ok: false, error: { code: 'unknown' } }, { status: 404 });
        }
      }

      if (url.pathname === '/api/thread-actors' && req.method === 'POST') {
        const capability = url.searchParams.get('capability');
        const threadId = url.searchParams.get('threadId');
        state.actorRequests.push({ capability, threadId });
        if (options.actorStatus) {
          return Response.json({ error: 'cannot open actor', email: 'secret@example.com' }, { status: options.actorStatus });
        }
        return Response.json({
          wsToken: 'ws_secret_token_999',
          userId: louisId,
          ownerUserId: robertId,
          capability: 'contribute',
        }, { status: 201 });
      }

      if (url.pathname === '/actors/gateway/threadActor/websocket/') {
        state.wsConnections += 1;
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': 'rivet' } })) return undefined;
        return new Response('upgrade failed', { status: 400 });
      }

      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        if (options.wsBehavior === 'close') {
          ws.close(1011, 'server error');
          return;
        }
        if (options.wsBehavior === 'invalid-json') {
          ws.send('not json');
          ws.close(1000);
          return;
        }
        ws.send('pong');
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'space_chat',
          params: { messages: options.spaceChatMessages ?? [] },
        }));
      },
      message(_ws, data) {
        state.wsClientFrames.push(String(data));
      },
    },
  });

  return {
    rpcs: state.rpcs,
    actorRequests: state.actorRequests,
    get wsConnections() { return state.wsConnections; },
    wsClientFrames: state.wsClientFrames,
    baseUrl: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

describe('space-chat-authors helpers', () => {
  it('is enabled unless AMP_ACP_SPACE_CHAT_AUTHORS is 0 or false', () => {
    expect(spaceChatAuthorsEnabled({})).toBe(true);
    expect(spaceChatAuthorsEnabled({ AMP_ACP_SPACE_CHAT_AUTHORS: '1' })).toBe(true);
    expect(spaceChatAuthorsEnabled({ AMP_ACP_SPACE_CHAT_AUTHORS: '0' })).toBe(false);
    expect(spaceChatAuthorsEnabled({ AMP_ACP_SPACE_CHAT_AUTHORS: 'false' })).toBe(false);
    expect(spaceChatAuthorsEnabled({ AMP_ACP_SPACE_CHAT_AUTHORS: 'FALSE' })).toBe(false);
  });

  it('extracts messageId and fromUserId across export, SSE, and post-marker shapes', () => {
    expect(extractMessageAuthorHint({
      role: 'user',
      protocolMessageID: 'M-1',
      meta: { fromUserID: robertId },
    } as never)).toEqual({ messageId: 'M-1', fromUserId: robertId });

    expect(extractMessageAuthorHint({
      role: 'user',
      messageID: 'M-sse-1',
      content: [{ type: 'text', text: 'hi' }],
    } as never)).toEqual({ messageId: 'M-sse-1' });

    expect(extractMessageAuthorHint({
      role: 'user',
      content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '<post id="M-marker" />', hidden: true }],
    })).toEqual({ messageId: 'M-marker' });

    expect(extractMessageAuthorHint({
      role: 'user',
      messageId: 'M-direct',
      author: { type: 'user', userId: erikId },
    } as never)).toEqual({ messageId: 'M-direct', fromUserId: erikId });
  });

  it('formats colleague and current-user labels safely', () => {
    expect(formatAuthorLabel('Robert Ziegler', false)).toBe('Robert Ziegler');
    expect(formatAuthorLabel('Louis Lombard', true)).toBe('Louis Lombard (via Amp)');
    expect(formatAuthorLabel(undefined, true)).toBe('You (via Amp)');
    expect(formatAuthorLabel(undefined, false)).toBeUndefined();
    expect(formatAuthorLabel('  **Robert**\nZiegler `<tag>` ', false)).toBe('Robert Ziegler tag');
  });
});

describe('SpaceChatAuthorResolver', () => {
  let dir: string;
  let secretsFile: string;
  let fake: FakeAmpAuthorsServer | undefined;
  let originalApiKey: string | undefined;

  const writeToken = (baseUrl: string, token: string) =>
    fs.writeFileSync(secretsFile, JSON.stringify({ [`apiKey@${baseUrl}/`]: token, 'oauth-refresh-token@x': 'r' }));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-authors-'));
    secretsFile = path.join(dir, 'secrets.json');
    originalApiKey = process.env.AMP_API_KEY;
    delete process.env.AMP_API_KEY;
  });

  afterEach(() => {
    fake?.stop();
    fake = undefined;
    if (originalApiKey === undefined) delete process.env.AMP_API_KEY;
    else process.env.AMP_API_KEY = originalApiKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolves colleague and current user directly from meta.fromUserID and caches workspace members', async () => {
    fake = startFakeServer();
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    const robert = await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-1',
      meta: { fromUserID: robertId },
    } as never, true);
    const louis = await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-2',
      meta: { fromUserID: louisId },
    } as never, true);
    const handleOnly = await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-3',
      meta: { fromUserID: handleOnlyId },
    } as never, true);

    expect(robert).toBe('Robert Ziegler');
    expect(louis).toBe('Louis Lombard (via Amp)');
    expect(handleOnly).toBe('@alexs');
    // Only one listWorkspaceMembers call — zero transcript or WS calls!
    expect(fake.rpcs.map((r) => r.method)).toEqual(['listWorkspaceMembers']);
    expect(fake.wsConnections).toBe(0);
  });

  it('resolves SSE messages via getThreadInitialTranscriptPage and caches all messages on the page', async () => {
    fake = startFakeServer({
      transcriptMessages: [
        { protocolMessageID: 'M-10', role: 'user', meta: { fromUserID: robertId } },
        { protocolMessageID: 'M-11', role: 'user', meta: { fromUserID: erikId } },
      ],
    });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-10' } as never, true)).toBe('Robert Ziegler');
    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-11' } as never, true)).toBe('Erik Ziegler');

    expect(fake.rpcs.map((r) => r.method)).toEqual(['getThreadInitialTranscriptPage', 'listWorkspaceMembers']);
    expect(fake.wsConnections).toBe(0);
  });

  it('falls back to a strictly read-only Rivet space_chat WS snapshot for Spaces when transcript lacks the message', async () => {
    fake = startFakeServer({
      transcriptMessages: [],
      spaceChatMessages: [
        { messageId: 'M-agent', author: { type: 'agent' }, content: [{ type: 'text', text: 'Welcome' }] },
        { messageId: 'M-live-1', author: { type: 'user', userId: robertId }, content: [{ type: 'text', text: 'Live post' }] },
        { messageId: 'M-live-2', author: { type: 'user', userId: louisId }, content: [{ type: 'text', text: 'My post' }] },
      ],
    });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-live-1' } as never, true)).toBe('Robert Ziegler');
    // Second message was cached from the same snapshot — no second WS connection!
    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-live-2' } as never, true)).toBe('Louis Lombard (via Amp)');

    expect(fake.actorRequests).toEqual([{ capability: 'read', threadId: spaceId }]);
    expect(fake.wsConnections).toBe(1);
    expect(fake.wsClientFrames).toEqual([]);
  });

  it('never opens a Space WebSocket for non-Space threads', async () => {
    fake = startFakeServer({ transcriptMessages: [] });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    expect(await resolver.resolve('T-regular', { role: 'user', messageID: 'M-unknown' } as never, false)).toBeUndefined();
    expect(fake.wsConnections).toBe(0);
    expect(fake.actorRequests).toEqual([]);
  });

  it('falls back to resolveWorkspaceUsers when a userId is missing from listWorkspaceMembers', async () => {
    fake = startFakeServer({
      members: [{ userID: louisId, displayName: 'Louis Lombard', username: null }],
      resolvedUsers: [{ id: newcomerId, firstName: 'Claire', lastName: 'Martin', username: 'cmartin', email: 'secret@example.com' }],
    });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    expect(await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-new',
      meta: { fromUserID: newcomerId },
    } as never, true)).toBe('Claire Martin');

    // Second lookup hits userNames cache without re-querying resolveWorkspaceUsers.
    expect(await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-new-2',
      meta: { fromUserID: newcomerId },
    } as never, true)).toBe('Claire Martin');

    expect(fake.rpcs.map((r) => r.method)).toEqual(['listWorkspaceMembers', 'resolveWorkspaceUsers']);
  });

  it('uses getUserInfo to detect current user when token is not a JWT', async () => {
    fake = startFakeServer({
      members: [],
      userInfo: { id: louisId, firstName: 'Louis', lastName: 'Lombard', username: null },
    });
    process.env.AMP_API_KEY = 'amp_pat_non_jwt_token';

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile: path.join(dir, 'missing.json'),
      rivetToken: 'pk_test_secret_rivet',
    });

    expect(await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-self',
      meta: { fromUserID: louisId },
    } as never, true)).toBe('Louis Lombard (via Amp)');

    expect(fake.rpcs.map((r) => r.method)).toEqual(['listWorkspaceMembers', 'getUserInfo']);
  });

  it('deduplicates concurrent transcript and member fetches in flight', async () => {
    fake = startFakeServer({
      transcriptMessages: [
        { protocolMessageID: 'M-a', role: 'user', meta: { fromUserID: robertId } },
        { protocolMessageID: 'M-b', role: 'user', meta: { fromUserID: erikId } },
      ],
    });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
    });

    const [a, b] = await Promise.all([
      resolver.resolve(spaceId, { role: 'user', messageID: 'M-a' } as never, true),
      resolver.resolve(spaceId, { role: 'user', messageID: 'M-b' } as never, true),
    ]);

    expect([a, b]).toEqual(['Robert Ziegler', 'Erik Ziegler']);
    expect(fake.rpcs.filter((r) => r.method === 'getThreadInitialTranscriptPage')).toHaveLength(1);
    expect(fake.rpcs.filter((r) => r.method === 'listWorkspaceMembers')).toHaveLength(1);
  });

  it('refreshes an expiring token and retries once on HTTP 401', async () => {
    const stale = jwt(300, louisId, 'revoked');
    const fresh = jwt(300, louisId, 'fresh');
    fake = startFakeServer({ failFirstToken: stale });
    writeToken(fake.baseUrl, stale);

    let refreshes = 0;
    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
      refreshToken: async () => {
        refreshes += 1;
        writeToken(fake!.baseUrl, fresh);
      },
    });

    const label = await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-1',
      meta: { fromUserID: robertId },
    } as never, true);

    expect(label).toBe('Robert Ziegler');
    expect(refreshes).toBe(1);
  });

  it('does not call refreshToken when no sign-in exists and fails open immediately', async () => {
    fake = startFakeServer();
    let refreshes = 0;
    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile: path.join(dir, 'none.json'),
      rivetToken: 'pk_test_secret_rivet',
      refreshToken: async () => { refreshes += 1; },
    });

    expect(await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-1',
      meta: { fromUserID: robertId },
    } as never, true)).toBeUndefined();
    expect(refreshes).toBe(0);
    expect(fake.rpcs).toEqual([]);
  });

  it('returns undefined when disabled via AMP_ACP_SPACE_CHAT_AUTHORS=0', async () => {
    fake = startFakeServer();
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
      env: { AMP_ACP_SPACE_CHAT_AUTHORS: '0' },
    });

    expect(await resolver.resolve(spaceId, {
      role: 'user',
      protocolMessageID: 'M-1',
      meta: { fromUserID: robertId },
    } as never, true)).toBeUndefined();
    expect(fake.rpcs).toEqual([]);
  });

  it('respects negative cache and refreshes workspace members after TTL', async () => {
    let clock = 10_000;
    fake = startFakeServer({ transcriptMessages: [] });
    writeToken(fake.baseUrl, jwt(300, louisId));

    const resolver = new SpaceChatAuthorResolver({
      baseUrl: fake.baseUrl,
      secretsFile,
      rivetToken: 'pk_test_secret_rivet',
      now: () => clock,
      membersTtlMs: 1_000,
      negativeTtlMs: 500,
    });

    // Unresolvable message is negatively cached.
    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-missing' } as never, false)).toBeUndefined();
    expect(await resolver.resolve(spaceId, { role: 'user', messageID: 'M-missing' } as never, false)).toBeUndefined();
    expect(fake.rpcs.filter((r) => r.method === 'getThreadInitialTranscriptPage')).toHaveLength(1);

    // Members TTL expiry triggers refresh on next uncached user lookup.
    expect(await resolver.resolve(spaceId, { role: 'user', meta: { fromUserID: robertId } } as never, false)).toBe('Robert Ziegler');
    clock += 2_000;
    expect(await resolver.resolve(spaceId, { role: 'user', meta: { fromUserID: 'user_01UNKNOWN' } } as never, false)).toBeUndefined();
    expect(fake.rpcs.filter((r) => r.method === 'listWorkspaceMembers')).toHaveLength(2);
  });

  it('fails open on HTTP/WS errors and never logs tokens, wsTokens, rivet keys, or emails', async () => {
    const secretJwt = jwt(300, louisId, 'super_secret_jwt_marker');
    const secretRivet = 'pk_super_secret_rivet_key_1234567890123456789012345';
    fake = startFakeServer({
      rpcStatus: {
        getThreadInitialTranscriptPage: 500,
        listWorkspaceMembers: 503,
      },
      actorStatus: 409,
    });
    writeToken(fake.baseUrl, secretJwt);

    const logs: string[] = [];
    const origError = console.error;
    const origLog = console.log;
    const origWarn = console.warn;
    const capture = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    console.error = capture;
    console.log = capture;
    console.warn = capture;

    try {
      const resolver = new SpaceChatAuthorResolver({
        baseUrl: fake.baseUrl,
        secretsFile,
        rivetToken: secretRivet,
      });

      const res1 = await resolver.resolve(spaceId, { role: 'user', messageID: 'M-fail' } as never, true);
      const res2 = await resolver.resolve(spaceId, { role: 'user', meta: { fromUserID: robertId } } as never, true);
      expect(res1).toBeUndefined();
      expect(res2).toBeUndefined();
    } finally {
      console.error = origError;
      console.log = origLog;
      console.warn = origWarn;
    }

    const combined = logs.join('\n');
    expect(combined).not.toContain(secretJwt);
    expect(combined).not.toContain('super_secret_jwt_marker');
    expect(combined).not.toContain(secretRivet);
    expect(combined).not.toContain('ws_secret_token_999');
    expect(combined).not.toContain('secret@example.com');
    expect(combined).not.toContain('Bearer ');
  });
});
