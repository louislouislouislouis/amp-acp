import { execFile } from 'node:child_process';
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
 * With shared threads or Spaces on, a session opened from a thread takes the
 * thread's ID as its session ID, and continues it only if the user owns it.
 * Without them, a thread ID session is one of the user's own Amp threads.
 */
export function isSharedSessionId(sessionId: string): boolean {
  return isAmpThreadId(sessionId) && (sharedThreadsQuery() !== undefined || spaceIds().length > 0);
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

export interface SpaceConfig {
  id: string;
  /** Amp project for threads started in the Space (`--project`). */
  project?: string;
}

const THREAD_ID = /T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** `AMP_ACP_SPACES`: Space IDs or URLs, each with an optional `=<Amp project>`, separated by spaces or commas. */
export function spaceConfigs(value = process.env.AMP_ACP_SPACES): SpaceConfig[] {
  const configs = new Map<string, SpaceConfig>();
  for (const token of value?.split(/[\s,]+/) ?? []) {
    const separator = token.indexOf('=');
    const id = (separator === -1 ? token : token.slice(0, separator)).match(THREAD_ID)?.[0];
    const project = separator === -1 ? '' : token.slice(separator + 1).trim();
    if (id && !configs.has(id)) configs.set(id, { id, ...(project ? { project } : {}) });
  }
  return [...configs.values()];
}

export function spaceIds(value = process.env.AMP_ACP_SPACES): string[] {
  return spaceConfigs(value).map((config) => config.id);
}

export interface SpaceThread {
  thread: SharedThread;
  spaceId: string;
  spaceTitle: string;
  kind: 'space' | 'thread';
  /** The user created it, so turns can continue it in place. */
  owned: boolean;
}

/** A Space and the threads it created. Amp search only finds direct children. */
export async function findSpaceThreads(search: ThreadSearch, spaceId: string, limit: number): Promise<SpaceThread[]> {
  const [space, children, mine] = await Promise.all([
    search(`id:${spaceId}`, 1),
    search(`parent:${spaceId}`, limit),
    search(`parent:${spaceId} author:me`, limit),
  ]);
  const spaceTitle = space[0]?.title?.trim() || spaceId;
  const own = new Set(mine.map((thread) => thread.id));
  return [
    { thread: space[0] ?? { id: spaceId }, spaceId, spaceTitle, kind: 'space', owned: false },
    ...children
      .filter((thread) => isAmpThreadId(thread.id) && thread.id !== spaceId)
      .map((thread): SpaceThread => ({ thread, spaceId, spaceTitle, kind: 'thread', owned: own.has(thread.id) })),
  ];
}

/** Rows of one Space share a title prefix, so they sit together in a client's list. */
export function spaceThreadTitle(row: SpaceThread, chatWritable = false): string {
  if (row.kind === 'space') return `${row.spaceTitle} · Space${chatWritable ? '' : ' (read-only)'}`;
  const title = row.thread.title?.trim() || row.thread.id;
  return `${row.spaceTitle} › ${title}${row.owned ? '' : ' (read-only)'}`;
}

export async function ownsThread(search: ThreadSearch, threadId: string): Promise<boolean> {
  return (await search(`id:${threadId} author:me`, 1)).some((thread) => thread.id === threadId);
}

/** How a thread the user owns continues: Spaces refuse the CLI, so they get none. */
export function executorForThread(executorType: string | undefined): 'local' | 'orb' | undefined {
  if (executorType === 'local-client' || executorType === 'local') return 'local';
  if (executorType === 'sandbox' || executorType === 'orb') return 'orb';
  return undefined;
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

/** A new thread in a Space that starts from another user's thread there. */
export function spaceThreadReference(threadId: string): string {
  return `Continue from the Amp thread ${ampThreadUrl(threadId)} in this Space. Another user owns it: read it for context, but do not post to it or change it.\n\n`;
}

/** Messages before the first one Amp is still writing; only those count as seen. */
export function settledLength(messages: ExportedThreadMessage[]): number {
  const index = messages.findIndex((message) => {
    const state = (message as { state?: { type?: unknown } }).state?.type;
    return message.role === 'assistant' && (state === 'streaming' || state === 'in_progress');
  });
  return index === -1 ? messages.length : index;
}

const GROUP_COLORS = ['sky', 'violet', 'emerald', 'amber', 'rose', 'teal', 'indigo', 'orange'] as const;

/** One T3 thread group per Space, stable across machines. */
export function spaceGroup(spaceId: string, spaceTitle: string) {
  const color = GROUP_COLORS[[...spaceId].reduce((sum, char) => sum + char.charCodeAt(0), 0) % GROUP_COLORS.length]!;
  return {
    id: `amp-space-${spaceId.slice(2).toLowerCase()}`,
    name: spaceTitle.slice(0, 80),
    icon: { kind: 'lucide', name: 'users', color },
  };
}

/** The first turn starts a new thread and points Amp at the shared one. */
export function sharedThreadReference(threadId: string): string {
  return `Continue from the Amp thread ${ampThreadUrl(threadId)}. Another user owns it: read it for context, but do not post to it or change it.\n\n`;
}

interface ExportedBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  text?: unknown;
  input?: { text?: unknown };
  toolUseID?: unknown;
  hidden?: unknown;
}

const POST_MARKER = /<post id="[^"]*" \/>/g;
const QUOTED_MESSAGE = /<user_message[^>]*>\n?([\s\S]*?)\n?<\/user_message>/g;
const FINAL_ANSWER = /<\/?final_answer[^>]*>\n?/g;

/** Worker reports wrap a person's message and the thread's answer in tags; show them as Markdown. */
function readableSpaceText(text: string): string {
  return text
    .replace(POST_MARKER, '')
    .replace(QUOTED_MESSAGE, (_, quoted: string) => quoted.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n'))
    .replace(FINAL_ANSWER, '')
    .trim();
}

const isText = (block: ExportedBlock): block is ExportedBlock & { text: string } =>
  block?.type === 'text' && typeof block.text === 'string';

/** Joins a person's text blocks with a break, since clients join them without one. */
function joinUserText(content: ExportedBlock[]): ExportedBlock[] {
  const last = content.filter((block) => block?.type === 'text').at(-1);
  return content.map((block) => (isText(block) && block !== last ? { ...block, text: `${block.text}\n\n` } : block));
}

/**
 * What the web shows in a Space chat: posts by people, which Amp marks with a hidden
 * `<post>` block, and the agent's `post` calls. Worker reports, setup messages, the
 * agent's own notes and its other tools stay out.
 */
function spaceChatMessage(message: ExportedThreadMessage): ExportedThreadMessage {
  const content = Array.isArray(message.content) ? (message.content as ExportedBlock[]) : [];
  if (message.role === 'user') {
    if (!content.some((block) => isText(block) && new RegExp(POST_MARKER.source).test(block.text))) return { ...message, content: [] };
    return {
      ...message,
      content: joinUserText(content.flatMap((block) => {
        if (!isText(block) || block.hidden === true) return [];
        const text = readableSpaceText(block.text);
        return text ? [{ ...block, text }] : [];
      })),
    };
  }
  return {
    ...message,
    content: content.flatMap((block) =>
      block?.type === 'tool_use' && block.name === 'post' && typeof block.input?.text === 'string' ? [{ type: 'text', text: block.input.text }] : []),
  };
}

/**
 * Space agents talk through the `post` tool, and user messages carry `<post>` markers.
 * Replay posts as plain agent text and drop the markers. `chat` keeps only what the
 * web shows in the Space chat.
 */
export function spacePostsAsText(
  messages: ExportedThreadMessage[],
  { posts = new Set<unknown>(), chat = false }: { posts?: Set<unknown>; chat?: boolean } = {},
): ExportedThreadMessage[] {
  if (chat) return messages.map(spaceChatMessage);
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content = (message.content as ExportedBlock[]).flatMap((block) => {
      if (block?.type === 'tool_use' && block.name === 'post' && typeof block.input?.text === 'string') {
        posts.add(block.id);
        return [{ type: 'text', text: block.input.text }];
      }
      if (block?.type === 'tool_result' && posts.has(block.toolUseID)) return [];
      if (message.role === 'user' && block?.type === 'text' && typeof block.text === 'string') {
        const text = readableSpaceText(block.text);
        return text ? [{ ...block, text }] : [];
      }
      return [block];
    });
    return { ...message, content: message.role === 'user' ? joinUserText(content) : content };
  });
}

/** `spacePostsAsText` for messages that arrive one at a time: remembers posts across calls. */
export function spaceChatView(chat = false): (messages: ExportedThreadMessage[]) => ExportedThreadMessage[] {
  const posts = new Set<unknown>();
  return (messages) => spacePostsAsText(messages, { posts, chat });
}
