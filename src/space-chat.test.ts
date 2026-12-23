import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newSpaceMessageId, postSpaceChatMessage, SpaceChatError, spaceChatWriteEnabled } from './space-chat.js';

const spaceId = 'T-01a2a483-551e-7123-a7d0-514ea1546abd';

function jwt(expiresInSec: number, marker: string): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ exp: Math.floor(Date.now() / 1000) + expiresInSec, marker })}.sig`;
}

interface FakeAmp {
  baseUrl: string;
  tokenRequests: { auth: string | null; capability: string | null }[];
  sockets: { key: string | null; rvtToken: string | null; protocols: string }[];
  frames: { id: string; method: string; params: { messageId: string; content: { type: string; text: string }[] } }[];
  stop(): void;
}

function fakeAmp(options: { refuseContribute?: boolean; reply?: 'ack' | 'error' | 'none' } = {}): FakeAmp {
  const fake: Omit<FakeAmp, 'baseUrl' | 'stop'> = { tokenRequests: [], sockets: [], frames: [] };
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/api/thread-actors' && req.method === 'POST') {
        const capability = url.searchParams.get('capability');
        fake.tokenRequests.push({ auth: req.headers.get('authorization'), capability });
        if (capability === 'contribute' && options.refuseContribute) return new Response('no', { status: 403 });
        return Response.json({ wsToken: 'ws-token-1', capability }, { status: 201 });
      }
      if (url.pathname === '/actors/gateway/threadActor/websocket/') {
        fake.sockets.push({
          key: url.searchParams.get('rvt-key'),
          rvtToken: url.searchParams.get('rvt-token'),
          protocols: req.headers.get('sec-websocket-protocol') ?? '',
        });
        if (srv.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': 'rivet' } })) return undefined;
        return new Response('upgrade failed', { status: 400 });
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'space_chat', params: { messages: [] } }));
      },
      message(ws, data) {
        const frame = JSON.parse(String(data));
        fake.frames.push(frame);
        if (options.reply === 'none') return;
        ws.send(JSON.stringify(options.reply === 'error'
          ? { jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'not a member' } }
          : { jsonrpc: '2.0', id: frame.id, result: { ok: true } }));
      },
    },
  });
  return { ...fake, baseUrl: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) } as FakeAmp;
}

describe('Space chat posting', () => {
  let dir: string;
  let secretsFile: string;
  let fake: FakeAmp | undefined;
  const writeToken = (baseUrl: string, token: string) =>
    fs.writeFileSync(secretsFile, JSON.stringify({ [`apiKey@${baseUrl}/`]: token, 'oauth-refresh-token@x': 'r' }));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-space-chat-'));
    secretsFile = path.join(dir, 'secrets.json');
  });

  afterEach(() => {
    fake?.stop();
    fake = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is off unless AMP_ACP_SPACE_CHAT_WRITE=1', () => {
    expect(spaceChatWriteEnabled({})).toBe(false);
    expect(spaceChatWriteEnabled({ AMP_ACP_SPACE_CHAT_WRITE: 'true' })).toBe(false);
    expect(spaceChatWriteEnabled({ AMP_ACP_SPACE_CHAT_WRITE: '1' })).toBe(true);
  });

  it('makes message IDs in Amp\'s format', () => {
    expect(newSpaceMessageId()).toMatch(/^M-[0-9A-Za-z]{22}$/);
  });

  it('posts one text message through the Space\'s actor socket', async () => {
    fake = fakeAmp();
    const token = jwt(300, 'fresh');
    writeToken(fake.baseUrl, token);

    const { messageId } = await postSpaceChatMessage(spaceId, 'Hello team', {
      baseUrl: fake.baseUrl, secretsFile, rivetToken: 'pk_test', settleMs: 5_000,
    });

    expect(fake.tokenRequests).toEqual([{ auth: `Bearer ${token}`, capability: 'contribute' }]);
    expect(fake.sockets).toHaveLength(1);
    expect(fake.sockets[0]).toMatchObject({ key: spaceId, rvtToken: 'pk_test' });
    expect(fake.sockets[0]!.protocols).toContain(`rivet_conn_params.${encodeURIComponent(JSON.stringify({ wsToken: 'ws-token-1', transport: 'json-rpc' }))}`);
    expect(fake.frames).toEqual([{
      jsonrpc: '2.0',
      id: expect.stringMatching(/^thread-client-\d+-0$/),
      method: 'client_post_space_chat_message',
      params: { messageId, content: [{ type: 'text', text: 'Hello team' }] },
    }] as never);
  });

  it('asks for write access when the Space refuses contribute', async () => {
    fake = fakeAmp({ refuseContribute: true });
    writeToken(fake.baseUrl, jwt(300, 'fresh'));

    await postSpaceChatMessage(spaceId, 'Hi', { baseUrl: fake.baseUrl, secretsFile, rivetToken: 'pk_test' });

    expect(fake.tokenRequests.map(({ capability }) => capability)).toEqual(['contribute', 'write']);
    expect(fake.frames).toHaveLength(1);
  });

  it('has the Amp CLI refresh an expiring token first', async () => {
    fake = fakeAmp();
    const baseUrl = fake.baseUrl;
    writeToken(baseUrl, jwt(10, 'old'));
    const refreshed = jwt(300, 'new');
    let refreshes = 0;

    await postSpaceChatMessage(spaceId, 'Hi', {
      baseUrl, secretsFile, rivetToken: 'pk_test',
      refreshToken: async () => { refreshes++; writeToken(baseUrl, refreshed); },
    });

    expect(refreshes).toBe(1);
    expect(fake.tokenRequests[0]!.auth).toBe(`Bearer ${refreshed}`);
  });

  it('says to sign in again when the token stays expired, and posts nothing', async () => {
    fake = fakeAmp();
    writeToken(fake.baseUrl, jwt(-60, 'old'));

    const post = postSpaceChatMessage(spaceId, 'Hi', { baseUrl: fake.baseUrl, secretsFile, rivetToken: 'pk_test', refreshToken: async () => {} });

    await expect(post).rejects.toThrow('Run `amp login`');
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it('reports a refused post', async () => {
    fake = fakeAmp({ reply: 'error' });
    writeToken(fake.baseUrl, jwt(300, 'fresh'));

    const post = postSpaceChatMessage(spaceId, 'Hi', { baseUrl: fake.baseUrl, secretsFile, rivetToken: 'pk_test' });

    await expect(post).rejects.toThrow('Amp refused the post: not a member');
  });

  it('never sends twice when Amp does not confirm', async () => {
    fake = fakeAmp({ reply: 'none' });
    writeToken(fake.baseUrl, jwt(300, 'fresh'));

    const post = postSpaceChatMessage(spaceId, 'Hi', { baseUrl: fake.baseUrl, secretsFile, rivetToken: 'pk_test', timeoutMs: 300 });

    await expect(post).rejects.toBeInstanceOf(SpaceChatError);
    await expect(post).rejects.toThrow('Check the Space on the web');
    expect(fake.frames).toHaveLength(1);
  });

  it('says to sign in when Amp stored no token', async () => {
    fake = fakeAmp();
    const apiKey = process.env.AMP_API_KEY;
    delete process.env.AMP_API_KEY;
    try {
      const post = postSpaceChatMessage(spaceId, 'Hi', { baseUrl: fake.baseUrl, secretsFile: path.join(dir, 'none.json'), rivetToken: 'pk_test' });
      await expect(post).rejects.toThrow('Run `amp login`');
    } finally {
      if (apiKey !== undefined) process.env.AMP_API_KEY = apiKey;
    }
    expect(fake.tokenRequests).toHaveLength(0);
  });
});
