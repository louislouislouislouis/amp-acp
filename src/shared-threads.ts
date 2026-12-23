import { execFile } from 'node:child_process';
import type { PromptRequest } from '@agentclientprotocol/sdk';
import { isAmpThreadId } from './amp-transport.js';
import type { ExportedThreadMessage } from './thread-history.js';

export interface SharedThread {
  id: string;
  title?: string;
  updatedAt?: string;
}

export type ThreadSearch = (query: string, limit: number) => Promise<SharedThread[]>;

export const SHARED_TITLE_PREFIX = 'Shared: ';

/** The Amp search query from `AMP_ACP_SHARED_THREADS`; undefined turns the feature off. */
export function sharedThreadsQuery(value = process.env.AMP_ACP_SHARED_THREADS): string | undefined {
  const query = value?.trim();
  if (!query || query === '0' || query === 'false') return undefined;
  return query === '1' || query === 'true' ? 'after:14d' : query;
}

/**
 * A session opened from another user's thread takes that thread's ID as its
 * session ID. Its Amp turns run in a new thread the user owns.
 */
export function isSharedSessionId(sessionId: string): boolean {
  return isAmpThreadId(sessionId);
}

export function ampThreadUrl(threadId: string): string {
  return `https://ampcode.com/threads/${threadId}`;
}

/** Threads matching the query that the user did not create. */
export async function findSharedThreads(search: ThreadSearch, query: string, limit: number): Promise<SharedThread[]> {
  // Amp keeps the last `author:` filter, so this one overrides any in the query.
  // Both lists are sorted by last update: every own thread in the first is in the second.
  const [all, mine] = await Promise.all([search(query, limit), search(`${query} author:me`, limit)]);
  const own = new Set(mine.map((thread) => thread.id));
  return all.filter((thread) => isAmpThreadId(thread.id) && !own.has(thread.id));
}

export const searchThreadsWithCli: ThreadSearch = (query, limit) => {
  const command = process.env.AMP_CLI_PATH ?? 'amp';
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['threads', 'search', query, '--json', '--limit', String(limit)],
      { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`amp threads search failed: ${stderr.trim() || error.message}`));
          return;
        }
        try {
          const rows: unknown = JSON.parse(stdout);
          resolve(Array.isArray(rows) ? rows.filter(isSharedThread) : []);
        } catch (e) {
          reject(new Error(`failed to parse amp threads search output: ${e}`));
        }
      },
    );
  });
};

function isSharedThread(value: unknown): value is SharedThread {
  return !!value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string';
}

/** The first turn starts a new thread and points Amp at the shared one. */
export function withSharedThreadReference(prompt: PromptRequest['prompt'], threadId: string): PromptRequest['prompt'] {
  return [
    {
      type: 'text',
      text: `Continue from the Amp thread ${ampThreadUrl(threadId)}. Another user owns it: read it for context, but do not post to it or change it.\n\n`,
    },
    ...prompt,
  ];
}

interface ExportedBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  text?: unknown;
  input?: { text?: unknown };
  toolUseID?: unknown;
}

const POST_MARKER = /<post id="[^"]*" \/>/g;

/**
 * Space agents talk through the `post` tool, and user messages carry `<post>` markers.
 * Replay posts as plain agent text and drop the markers.
 */
export function spacePostsAsText(messages: ExportedThreadMessage[]): ExportedThreadMessage[] {
  const posts = new Set<unknown>();
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content = (message.content as ExportedBlock[]).flatMap((block) => {
      if (block?.type === 'tool_use' && block.name === 'post' && typeof block.input?.text === 'string') {
        posts.add(block.id);
        return [{ type: 'text', text: block.input.text }];
      }
      if (block?.type === 'tool_result' && posts.has(block.toolUseID)) return [];
      if (message.role === 'user' && block?.type === 'text' && typeof block.text === 'string') {
        const text = block.text.replace(POST_MARKER, '').trim();
        return text ? [{ ...block, text }] : [];
      }
      return [block];
    });
    return { ...message, content };
  });
}
