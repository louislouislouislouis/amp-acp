import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep test sessions out of the user's real state dir. Spawned binaries inherit it through process.env.
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-test-state-'));
process.env.AMP_ACP_STATE_DIR = stateDir;
// Nor read the user's Amp plugins, such as an installed hidden-instructions plugin.
const pluginDir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-test-plugins-'));
process.env.AMP_ACP_SYSTEM_PLUGIN_DIR = pluginDir;
// Nor the user's Amp sign-in: Space chat posts and author lookups would reach ampcode.com with it.
process.env.AMP_ACP_AMP_SECRETS_FILE = path.join(pluginDir, 'no-amp-secrets.json');
afterAll(() => {
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(pluginDir, { recursive: true, force: true });
});

// Bun drops pending native MessagePort messages while `bun test` awaits a
// promise, which stalls the ACP SDK's one-message-per-task scheduling. Remove
// MessageChannel so the SDK falls back to setImmediate, which bun test drains.
delete (globalThis as unknown as { MessageChannel?: unknown }).MessageChannel;
