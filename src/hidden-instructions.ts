import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AmpPromptContent } from './amp-transport.js';
import { getSystemPluginDir } from './plugin-modes.js';

export const HIDDEN_INSTRUCTIONS_PLUGIN_FILENAME = 'amp-acp-hidden-instructions.ts';
export const INSTRUCTIONS_ENV_VAR = 'AMP_ACP_INSTRUCTIONS_FILE';
export const DEFAULT_PLUGIN_READY_TIMEOUT_SEC = 10;

const T3_HARNESS_TAG = /<(?:t3_code_instructions|t3_code_orchestration_instructions|runtime_info|pull_request_linking)\b/;
const USER_REQUEST_BLOCK = /<user_request>([\s\S]*?)<\/user_request>/;

/**
 * Amp system plugin that reads per-turn hidden client instructions from
 * `AMP_ACP_INSTRUCTIONS_FILE` and attaches them via `agent.start` with
 * `display: false`, keeping the visible user message clean on ampcode.com.
 */
export const HIDDEN_INSTRUCTIONS_PLUGIN_SOURCE = `import { readFileSync } from 'node:fs';

export default function (amp: {
  on(
    event: 'agent.start',
    handler: () => { message?: { content: string; display?: boolean } } | void,
  ): void;
}) {
  amp.on('agent.start', () => {
    const file = process.env.${INSTRUCTIONS_ENV_VAR}?.trim();
    if (!file) return;
    try {
      const content = readFileSync(file, 'utf8').trim();
      if (!content) return;
      return { message: { content, display: false } };
    } catch {
      return;
    }
  });
}
`;

/** True when text still carries T3 Code's wrapper; it must never reach a shared Space. */
export function containsClientInstructions(text: string): boolean {
  return T3_HARNESS_TAG.test(text) || /<\/?user_request>/.test(text);
}

export interface SplitPromptResult {
  userPrompt: string;
  hiddenInstructions?: string;
}

/**
 * Separate T3 Code's injected harness instructions from the user's own prompt.
 * Only splits when `<user_request>...</user_request>` is surrounded by known
 * T3 harness tags so ordinary prompts that mention `<user_request>` stay intact.
 */
export function splitClientInstructions(text: string): SplitPromptResult {
  const match = USER_REQUEST_BLOCK.exec(text);
  if (!match) return { userPrompt: text };

  const before = text.slice(0, match.index).trim();
  const after = text.slice(match.index + match[0].length).trim();
  const outside = [before, after].filter(Boolean).join('\n\n');
  if (!outside || !T3_HARNESS_TAG.test(outside)) {
    return { userPrompt: text };
  }

  return {
    userPrompt: match[1].trim(),
    hiddenInstructions: outside,
  };
}

export interface SplitPreparedPromptInput {
  textInput: string;
  content: AmpPromptContent[];
  hasImages: boolean;
}

export interface SplitPreparedPromptResult extends SplitPreparedPromptInput {
  hiddenInstructions?: string;
}

/**
 * Apply `splitClientInstructions` to a prepared prompt, keeping multimodal
 * image blocks intact while collecting any extracted harness instructions.
 */
export function splitPreparedPrompt(prepared: SplitPreparedPromptInput): SplitPreparedPromptResult {
  const textSplit = splitClientInstructions(prepared.textInput);
  if (!textSplit.hiddenInstructions) {
    return { ...prepared };
  }
  if (!textSplit.userPrompt && !prepared.hasImages) {
    return { ...prepared };
  }

  const hiddenParts: string[] = [];
  const nextContent: AmpPromptContent[] = [];
  for (const block of prepared.content) {
    if (block.type !== 'text') {
      nextContent.push(block);
      continue;
    }
    const split = splitClientInstructions(block.text);
    if (split.hiddenInstructions) {
      hiddenParts.push(split.hiddenInstructions);
      if (split.userPrompt) nextContent.push({ type: 'text', text: split.userPrompt });
    } else {
      nextContent.push(block);
    }
  }

  return {
    textInput: textSplit.userPrompt,
    content: nextContent,
    hasImages: prepared.hasImages,
    hiddenInstructions: hiddenParts.length > 0 ? hiddenParts.join('\n\n') : textSplit.hiddenInstructions,
  };
}

export function hiddenInstructionsPluginPath(pluginDir = getSystemPluginDir()): string {
  return path.join(pluginDir, HIDDEN_INSTRUCTIONS_PLUGIN_FILENAME);
}

export function isHiddenInstructionsPluginInstalled(pluginDir = getSystemPluginDir()): boolean {
  return existsSync(hiddenInstructionsPluginPath(pluginDir));
}

/**
 * Install or update the local Amp plugin that injects hidden client
 * instructions via `agent.start` (`display: false`).
 */
export function installHiddenInstructionsPlugin(pluginDir = getSystemPluginDir()): string {
  const filePath = hiddenInstructionsPluginPath(pluginDir);
  mkdirSync(pluginDir, { recursive: true });
  try {
    if (existsSync(filePath) && readFileSync(filePath, 'utf8') === HIDDEN_INSTRUCTIONS_PLUGIN_SOURCE) {
      return filePath;
    }
  } catch { /* rewrite below */ }
  writeFileSync(filePath, HIDDEN_INSTRUCTIONS_PLUGIN_SOURCE, { mode: 0o600 });
  return filePath;
}

const activeInstructionDirs = new Set<string>();
let instructionCleanupInstalled = false;

function cleanupInstructionDirs(): void {
  for (const dir of activeInstructionDirs) {
    activeInstructionDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort during shutdown */ }
  }
}

function installInstructionCleanup(): void {
  if (instructionCleanupInstalled) return;
  instructionCleanupInstalled = true;
  process.once('exit', cleanupInstructionDirs);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.once(signal, () => {
      cleanupInstructionDirs();
      process.exit(code);
    });
  }
}

/**
 * Stores one owner-only instructions file per ACP session so a persistent
 * local Amp CLI process can re-read updated instructions on every turn.
 */
export class HiddenInstructionsStore {
  private dir: string | undefined;
  private files = new Map<string, string>();

  private ensureDir(): string {
    if (!this.dir) {
      this.dir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-instructions-'));
      activeInstructionDirs.add(this.dir);
      installInstructionCleanup();
    }
    return this.dir;
  }

  private fileFor(sessionId: string): string {
    let filePath = this.files.get(sessionId);
    if (!filePath) {
      const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_');
      filePath = path.join(this.ensureDir(), `${safe}.txt`);
      this.files.set(sessionId, filePath);
    }
    return filePath;
  }

  async write(sessionId: string, content: string): Promise<string> {
    const filePath = this.fileFor(sessionId);
    await writeFile(filePath, content, { mode: 0o600 });
    return filePath;
  }

  removeSession(sessionId: string): void {
    const filePath = this.files.get(sessionId);
    if (!filePath) return;
    this.files.delete(sessionId);
    try {
      rmSync(filePath, { force: true });
    } catch { /* best effort */ }
  }

  closeAll(): void {
    this.files.clear();
    if (!this.dir) return;
    const dir = this.dir;
    this.dir = undefined;
    activeInstructionDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort */ }
  }
}
