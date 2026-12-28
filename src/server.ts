import { ampApiFromEnv, createApiHistoryExporter, createApiThreadLister, createApiTransport } from './amp-api.js';
import {
  RequestError,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type ClientCapabilities,
  type SessionConfigOption,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ArchiveSessionRequest,
  type ArchiveSessionResponse,
  type UnarchiveSessionRequest,
  type UnarchiveSessionResponse,
  type SetSessionTitleRequest,
  type SetSessionTitleResponse,
  type SessionOptionsRequest,
  type SessionOptionsResponse,
  type SessionStatusRequest,
  type SessionStatusResponse,
  type SessionInfo,
  type SessionNotification,
  type AvailableCommand,
} from '@agentclientprotocol/sdk/unstable';
import {
  createAmpTransport,
  isAmpThreadId,
  renameAmpThread,
  resolvePluginReadyTimeout,
  setAmpThreadArchived,
  type AmpApprovalDecision,
  type AmpApprovalRequest,
  type AmpEffort,
  type AmpExecutionOptions,
  type AmpPromptContent,
  type AmpThreadLifecycleOptions,
  type AmpThreadSpeed,
  type AmpThreadVisibility,
  type AmpTransport,
} from './amp-transport.js';
import type { AcpClient } from './acp-client.js';
import { convertAcpMcpServersToAmpConfig, type AmpMcpConfig } from './mcp-config.js';
import {
  FileThreadMappingStore,
  isAcpSessionId,
  type AmpThreadMapping,
  type ThreadMappingStore,
} from './thread-mapping-store.js';
import { discoverPluginModes as discoverPluginModesFromDir, type PluginAgentMode } from './plugin-modes.js';
import { discoverModels as discoverModelsFromCli, type AmpModel as DiscoveredAmpModel } from './agent-models.js';
import { TurnUsage } from './turn-usage.js';
import {
  contextWindowSize,
  isMcpProblemStatus,
  mcpNoticeSeverity,
  mcpStatusReports,
  permissionDenialNames,
  stopReasonFromAssistant,
} from './turn-events.js';
import { createAcpConversionState, toAcpNotifications, type AcpConversionState } from './to-acp.js';
import {
  exportThreadDetails,
  exportThreadHistory,
  historyToNotifications,
  listAmpThreadsFromCli,
  type AmpThreadLister,
  type AmpThreadSummary,
  type ExportedThread,
  type ThreadHistoryExporter,
} from './thread-history.js';
import {
  SHARED_TITLE_PREFIX,
  ampThreadUrl,
  executorForThread,
  findSharedThreads,
  findSpaceThreads,
  isSharedSessionId,
  ownsThread,
  searchThreadsWithCli,
  sharedThreadsQuery,
  settledLength,
  spaceConfigs,
  spaceGroup,
  spaceIds,
  spacePostsAsText,
  spaceThreadTitle,
  sharedThreadReference,
  spaceThreadReference,
  type ThreadSearch,
} from './shared-threads.js';
import { findT3McpServer, groupT3Thread, type GroupT3Thread, type T3McpServer } from './t3-groups.js';
import { quoteOutsideMessage } from './live-follow.js';
import { postSpaceChatMessage, spaceChatWriteEnabled } from './space-chat.js';
import {
  formatAuthorLabel,
  prefixReplayAuthor,
  SpaceChatAuthorResolver,
  type MessageAuthorLookup,
  type OutsideAuthorLookup,
  type ResolvedMessageAuthor,
} from './space-chat-authors.js';
import {
  containsClientInstructions,
  HiddenInstructionsStore,
  INSTRUCTIONS_ENV_VAR,
  installHiddenInstructionsPlugin,
  isHiddenInstructionsPluginInstalled,
  splitPreparedPrompt,
  type SplitPreparedPromptResult,
} from './hidden-instructions.js';
import path from 'node:path';
import packageJson from '../package.json';

const PACKAGE_VERSION: string = packageJson.version;
const CONFIG_PERMISSION = 'permission';
const CONFIG_AMP_MODEL = 'amp-model';
/** Select value meaning "no explicit selection; Amp picks the model". */
const MODEL_DEFAULT_VALUE = 'default';
const CONFIG_EXECUTOR = 'execution-environment';
const CONFIG_SPEED = 'speed';
const CONFIG_SPACE = 'amp-space';
const NO_SPACE = 'none';
const CONFIG_REASONING_EFFORT = 'reasoning-effort';
const THREAD_SPEEDS = ['standard', 'fast', 'plaid', 'pro'] as const;
const THREAD_VISIBILITIES = ['private', 'unlisted', 'public', 'workspace', 'group'] as const;
/** Maximum number of prompts accepted behind the active turn for one session. */
const MAX_QUEUED_PROMPTS = 32;
const MAX_SESSION_TITLE_LENGTH = 60;
const FALLBACK_SESSION_TITLE = 'Amp session';
const SESSION_LIST_PAGE_SIZE = 50;

function encodeSessionCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function decodeSessionCursor(cursor: string): number | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    if (!/^\d+$/.test(decoded)) return null;
    const value = Number.parseInt(decoded, 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

const CLIENT_WRAPPER_BLOCK = /<([A-Za-z][A-Za-z0-9_-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/g;
const IGNORED_TITLE_TAGS = /(?:instructions|context)$|^(?:runtime_info|pull_request_linking|environment_details|system-reminder)$/i;

/** Remove client instruction and metadata wrappers, keeping the user's request text. */
function stripClientWrappers(text: string): string {
  return text
    .replace(CLIENT_WRAPPER_BLOCK, (block, tag: string) => IGNORED_TITLE_TAGS.test(tag) ? '' : block)
    .replace(/<\/?(?:user_request|user_message|message)\b[^>]*>/gi, ' ')
    .replace(/^\s*\[T3 Code:[^\]]*\]\s*/i, '');
}

/** The user's own words: T3 wraps them in `<user_request>` after its instructions. */
function userRequestText(prompt: PromptRequest['prompt']): string {
  const text = prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
  return (text.match(/<user_request>([\s\S]*?)<\/user_request>/)?.[1] ?? text).trim();
}

/** Derive a stable title from the first user turn without calling a model. */
function titleFromPrompt(prompt: PromptRequest['prompt']): string {
  const text = stripClientWrappers(
    prompt
      .flatMap((chunk) => chunk.type === 'text' ? [chunk.text] : [])
      .join('\n'),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, MAX_SESSION_TITLE_LENGTH).trim() : FALLBACK_SESSION_TITLE;
}
const PERMISSION_MODES = ['default', 'bypass'] as const;
const EXECUTORS = ['local', 'orb'] as const;

function normalizeBase64ImageData(data: string): string | null {
  const normalized = data.replace(/\s+/g, '');
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) return null;
  const unpadded = normalized.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) return null;
  if (unpadded.length !== normalized.length && normalized.length % 4 !== 0) return null;
  return normalized;
}

export interface PreparedPrompt {
  textInput: string;
  content: AmpPromptContent[];
  hasImages: boolean;
}

/**
 * Validates and converts ACP prompt blocks into Amp text and image content.
 * Kept pure so protocol adapters can reject invalid input before acknowledging
 * a prompt or starting Amp.
 */
function withReference(prompt: PreparedPrompt, reference: string): PreparedPrompt {
  const [first, ...rest] = prompt.content;
  return {
    ...prompt,
    textInput: reference + prompt.textInput,
    content: first?.type === 'text' ? [{ ...first, text: reference + first.text }, ...rest] : [{ type: 'text', text: reference }, ...prompt.content],
  };
}

export function preparePrompt(prompt: PromptRequest['prompt']): PreparedPrompt {
  let textInput = '';
  let pendingText = '';
  const content: AmpPromptContent[] = [];
  for (const chunk of prompt) {
    const textStart = textInput.length;
    switch (chunk.type) {
      case 'text':
        if (chunk.text.trim() === '/init') {
          textInput += `Please analyze this codebase and create an AGENTS.md file containing:
1. Build/lint/test commands - especially for running a single test
2. Architecture and codebase structure information, including important subprojects, internal APIs, databases, etc.
3. Code style guidelines, including imports, conventions, formatting, types, naming conventions, error handling, etc.

The file you create will be given to agentic coding tools (such as yourself) that operate in this repository. Make it about 20 lines long.

If there are Cursor rules (in .cursor/rules/ or .cursorrules), Claude rules (CLAUDE.md), Windsurf rules (.windsurfrules), Cline rules (.clinerules), Goose rules (.goosehints), or Copilot rules (in .github/copilot-instructions.md), make sure to include them. Also, first check if there is an existing AGENTS.md or AGENT.md file, and if so, update it instead of overwriting it.`;
        } else {
          textInput += chunk.text;
        }
        break;
      case 'resource_link':
        textInput += `\n${chunk.uri}\n`;
        break;
      case 'resource':
        if (!('text' in chunk.resource)) {
          throw RequestError.invalidParams(undefined, 'Embedded binary resources are not supported. Use a text resource or an image prompt block.');
        }
        textInput += `\n<context ref="${chunk.resource.uri}">\n${chunk.resource.text}\n</context>\n`;
        break;
      case 'image': {
        if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(chunk.mimeType)) {
          throw RequestError.invalidParams(undefined, `Unsupported image MIME type: ${chunk.mimeType}. Use PNG, JPEG, GIF, or WebP.`);
        }
        const imageData = normalizeBase64ImageData(chunk.data);
        if (!imageData) {
          throw RequestError.invalidParams(undefined, 'Image data must be non-empty base64.');
        }
        if (pendingText) content.push({ type: 'text', text: pendingText });
        pendingText = '';
        content.push({ type: 'image', source: { type: 'base64', media_type: chunk.mimeType, data: imageData } });
        break;
      }
      default:
        break;
    }
    pendingText += textInput.slice(textStart);
  }
  if (pendingText) content.push({ type: 'text', text: pendingText });
  return { textInput, content, hasImages: content.some((block) => block.type === 'image') };
}

const REASONING_EFFORTS = ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type ReasoningEffort = typeof REASONING_EFFORTS[number];
const THREAD_LIFECYCLE_CAPABILITY = 'amp-acp/thread-lifecycle';
const NATIVE_METADATA_METHOD = 'amp-acp/session/native-metadata';
const SET_ARCHIVED_METHOD = 'amp-acp/thread/set-archived';
const STEERING_CAPABILITY = 'amp-acp/steering';
const STEER_METHOD = '_amp/session/steer';
const STEER_APPLIED_METHOD = '_amp/session/steer_applied';
const STEER_FAILED_METHOD = '_amp/session/steer_failed';

/**
 * Dial values the built-in `low`/`medium`/`high`/`ultra` modes used before
 * Amp replaced them with a model selector. A persisted session may still
 * carry one; it means no model selection now, so Amp picks.
 */
const LEGACY_DIAL_MODES = new Set(['low', 'medium', 'high', 'ultra']);

/**
 * Slash prompts supported by Amp itself, plus the adapter's own `/init`.
 * Amp handles `ship`, `update-base`, `refactor-commits`, and `review` when the
 * text reaches the agent; the adapter only advertises them.
 */
const AVAILABLE_COMMANDS: AvailableCommand[] = [
  {
    name: 'init',
    description: 'Generate an AGENTS.md file for the project',
  },
  {
    name: 'review',
    description: "Review the current changes with Amp's review prompt",
    input: { hint: 'optional focus for the review' },
  },
  {
    name: 'ship',
    description: "Commit, push, and open or update a pull request with Amp's ship prompt",
    input: { hint: 'optional shipping instructions' },
  },
  {
    name: 'update-base',
    description: "Rebase the current branch onto its base with Amp's update-base prompt",
    input: { hint: 'optional rebase instructions' },
  },
  {
    name: 'refactor-commits',
    description: "Restack and refactor the branch's commits with Amp's refactor-commits prompt",
    input: { hint: 'optional refactor instructions' },
  },
  {
    name: 'sync',
    description: 'Show what changed in the Amp thread since you last looked, without an Amp turn',
  },
];

type PermissionMode = typeof PERMISSION_MODES[number];
type Executor = typeof EXECUTORS[number];

interface AmpModel {
  modelId: string;
  name: string;
  description?: string;
  /** Efforts Amp accepts for this model; unset when unknown. */
  efforts?: string[];
}

function agentModeToModel(mode: PluginAgentMode): AmpModel {
  return {
    modelId: mode.modelId,
    name: mode.name,
    description: mode.source
      ? `Custom agent mode registered by the ${mode.source} plugin.`
      : 'Custom agent mode registered by an installed Amp plugin.',
  };
}

function isPermissionMode(mode: string): mode is PermissionMode {
  return PERMISSION_MODES.some((permissionMode) => permissionMode === mode);
}

function isExecutor(executor: string): executor is Executor {
  return EXECUTORS.some((candidate) => candidate === executor);
}

function isThreadSpeed(speed: string): speed is AmpThreadSpeed {
  return THREAD_SPEEDS.some((candidate) => candidate === speed);
}

function isThreadVisibility(visibility: string): visibility is AmpThreadVisibility {
  return THREAD_VISIBILITIES.some((candidate) => candidate === visibility);
}

/** Thread creation metadata passed through the environment, applied only to a new thread. */
function applyThreadCreationEnvironment(options: AmpExecutionOptions, executor: Executor): void {
  const labels = process.env.AMP_ACP_THREAD_LABELS
    ?.split(',')
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels && labels.length > 0) options.labels = labels;

  const visibility = process.env.AMP_ACP_THREAD_VISIBILITY?.trim();
  if (visibility) {
    if (isThreadVisibility(visibility)) options.visibility = visibility;
    else console.error(`[acp] ignoring invalid AMP_ACP_THREAD_VISIBILITY=${JSON.stringify(visibility)}`);
  }

  const space = process.env.AMP_ACP_THREAD_SPACE?.trim();
  if (space) options.space = space;

  if (executor === 'orb') {
    const orbSize = process.env.AMP_ACP_ORB_SIZE?.trim();
    if (orbSize) options.orbSize = orbSize;
    const orbProvider = process.env.AMP_ACP_ORB_PROVIDER?.trim();
    if (orbProvider) options.orbProvider = orbProvider;
    const orbSandbox = process.env.AMP_ACP_ORB_SANDBOX?.trim();
    if (orbSandbox) options.orbSandbox = orbSandbox;
    const orbProfile = process.env.AMP_ACP_ORB_PROFILE?.trim();
    if (orbProfile) options.orbProfile = orbProfile;
  } else {
    const runnerId = process.env.AMP_ACP_RUNNER_ID?.trim();
    if (runnerId) {
      options.runnerId = runnerId;
      const runnerDir = process.env.AMP_ACP_RUNNER_DIR?.trim();
      if (runnerDir) options.runnerDir = runnerDir;
    }
  }
}

/** Opt in to merging Amp threads into `session/list`; API-backed setups do so automatically. */
function ampThreadListingEnabled(): boolean {
  const flag = process.env.AMP_ACP_LIST_AMP_THREADS?.trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'no') return false;
  if (flag === '1' || flag === 'true' || flag === 'yes') return true;
  return Boolean(process.env.AMP_ACP_API_TOKEN_FILE?.trim());
}

function isReasoningEffort(effort: string): effort is ReasoningEffort {
  return REASONING_EFFORTS.some((candidate) => candidate === effort);
}

const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  auto: 'Auto',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

const REASONING_EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  auto: "Use the model's default reasoning effort.",
  none: 'Do not request additional reasoning.',
  minimal: 'Minimal reasoning for the fastest responses.',
  low: 'Light reasoning for straightforward tasks.',
  medium: 'Balanced reasoning for everyday coding tasks.',
  high: 'More reasoning for difficult problems.',
  xhigh: 'Extra-high reasoning for complex work.',
  max: 'Maximum reasoning effort.',
};

/**
 * Efforts the selection accepts besides `auto`. Amp takes `--effort` only with
 * `--model`, so Default and agent modes offer none. A model missing from
 * discovery offers all of them and Amp validates the choice.
 */
function availableEfforts(s: Pick<SessionState, 'model' | 'models'>): ReasoningEffort[] {
  if (!s.model) return [];
  const efforts = s.models.find((model) => model.modelId === s.model)?.efforts;
  return REASONING_EFFORTS.filter((effort) => effort !== 'auto' && (!efforts || efforts.includes(effort)));
}

function supportedEffort(s: Pick<SessionState, 'model' | 'models'>, effort: ReasoningEffort): ReasoningEffort {
  return availableEfforts(s).includes(effort) ? effort : 'auto';
}

function buildSessionConfigOptions(
  s: Pick<SessionState, 'mode' | 'model' | 'agentMode' | 'models' | 'agentModes' | 'executor' | 'speed' | 'effort' | 'space'>,
  spaces: { id: string; title: string }[] = [],
): SessionConfigOption[] {
  const spaceOption: SessionConfigOption[] = spaces.length === 0 ? [] : [{
    type: 'select',
    id: CONFIG_SPACE,
    name: 'Amp Space',
    description: "Start this thread in an Amp Space. It runs on an orb in the Space's project, and the Space's people see it.",
    category: 'mode',
    currentValue: s.space ?? NO_SPACE,
    options: [
      { value: NO_SPACE, name: 'No Space' },
      ...spaces.map((space) => ({ value: space.id, name: space.title })),
    ],
  }];
  const currentModel = s.model ?? s.agentMode;
  const modelOptions: { value: string; name: string; description?: string }[] = [
    {
      value: MODEL_DEFAULT_VALUE,
      name: 'Default',
      description: "Let Amp choose the model (Staff Pick).",
    },
    ...s.models.map((model) => ({
      value: model.modelId,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
    })),
    ...s.agentModes.map((mode) => ({
      value: mode.modelId,
      name: mode.name,
      ...(mode.description ? { description: mode.description } : {}),
    })),
  ];
  if (currentModel && !modelOptions.some((option) => option.value === currentModel)) {
    // Keep a persisted or passed-through custom selection selectable even
    // when it is not in the discovered list (e.g. its plugin is temporarily
    // unloaded), so the session does not silently fall back to another value.
    modelOptions.push({ value: currentModel, name: currentModel, description: 'Custom selection, resolved by Amp.' });
  }
  return [
    ...spaceOption,
    {
      type: 'select',
      id: CONFIG_EXECUTOR,
      name: 'Execution Environment',
      description: 'Choose whether Amp runs in the local project or a remote Amp Orb.',
      category: 'mode',
      currentValue: s.executor,
      options: [
        {
          value: 'local',
          name: 'Local',
          description: 'Run Amp on this machine in the directory supplied by the ACP client.',
        },
        {
          value: 'orb',
          name: 'Orb',
          description: 'Run Amp remotely. Project settings control permissions and MCP servers.',
        },
      ],
    },
    {
      type: 'select',
      id: CONFIG_PERMISSION,
      name: 'Permissions',
      description: 'Controls whether Amp uses configured permissions or force-allows tool calls.',
      category: 'mode',
      currentValue: s.mode,
      options: [
        {
          value: 'default',
          name: 'Default',
          description:
            "Use Amp's configured behavior. As of Amp Neo, tools run without prompts unless you've opted into permissions.",
        },
        {
          value: 'bypass',
          name: 'Bypass',
          description: 'Force-allow every tool call, overriding any configured permissions plugin.',
        },
      ],
    },
    {
      type: 'select',
      id: CONFIG_SPEED,
      name: 'Speed',
      description: 'Select the serving speed for a new Amp thread. Amp fixes speed when it creates the thread.',
      category: 'mode',
      currentValue: s.speed,
      options: [
        {
          value: 'standard',
          name: 'Standard',
          description: 'Use standard serving speed.',
        },
        {
          value: 'fast',
          name: 'Fast',
          description: 'Faster serving for supported models, billed at a premium.',
        },
        {
          value: 'plaid',
          name: 'Plaid',
          description: 'Ultrafast serving for supported models, billed at a steep premium.',
        },
        {
          value: 'pro',
          name: 'Pro',
          description: 'GPT-5.6 Pro mode (OpenAI API only, not supported by ChatGPT subscriptions).',
        },
      ],
    },
    {
      type: 'select',
      id: CONFIG_AMP_MODEL,
      name: 'Model',
      description: 'Select the model Amp uses for this session.',
      category: 'model',
      currentValue: currentModel ?? MODEL_DEFAULT_VALUE,
      options: modelOptions,
    },
    {
      type: 'select',
      id: CONFIG_REASONING_EFFORT,
      name: 'Reasoning Effort',
      description: 'How much reasoning the selected model applies. Pick a model to choose an effort.',
      category: 'thought_level',
      currentValue: s.effort,
      options: (['auto', ...availableEfforts(s)] as const).map((effort) => ({
        value: effort,
        name: REASONING_EFFORT_LABELS[effort],
        description: REASONING_EFFORT_DESCRIPTIONS[effort],
      })),
    },
  ];
}

interface ActiveTurn {
  controller: AbortController;
  cancelled: boolean;
  /** Send the first input of this turn with Amp's steer marker. */
  steer: boolean;
}

interface QueuedPrompt {
  params: PromptRequest;
  resolve: (response: PromptResponse) => void;
  reject: (error: unknown) => void;
  /** Set for a steered message so the client learns when it starts. */
  steerId?: string;
}

interface SteerRequest {
  sessionId: string;
  prompt: PromptRequest['prompt'];
  steerId: string;
}

type SteerOutcome = 'queued' | 'startedNewTurn' | 'failed';

interface SteerResponse {
  outcome: SteerOutcome;
  reason?: string;
}

interface SessionState {
  threadId: string | null;
  active: ActiveTurn | null;
  queue: QueuedPrompt[];
  /** Set by cancel to mark the replacement prompt as an Amp steer. */
  steerNextPrompt: boolean;
  /** A local CLI process owns the session's fixed execution options. */
  processStarted: boolean;
  mode: PermissionMode;
  /** Selected model id; unset lets Amp pick. */
  model?: string;
  /** Selected plugin agent-mode key, passed as `--mode`. */
  agentMode?: string;
  /** Models discovered from the installed Amp CLI. */
  models: AmpModel[];
  /** Agent modes registered by installed Amp plugins. */
  agentModes: AmpModel[];
  effort: ReasoningEffort;
  speed: AmpThreadSpeed;
  executor: Executor;
  mcpConfig: AmpMcpConfig;
  cwd: string;
  title?: string;
  updatedAt?: string;
  /** Last reported status per MCP server, used to avoid repeating notices. */
  mcpStatuses: Map<string, string>;
  /** Set by session/delete so a finishing turn cannot recreate the record. */
  deleted?: boolean;
  archived?: boolean;
  /** The client set the title before Amp created the thread; pass it as `--title`. */
  titlePending?: boolean;
  acpState: AcpConversionState;
  /** For a `T-…` session: whether its thread is the user's own, so turns continue it in place. */
  ownsSourceThread?: boolean;
  /** Amp Space of the session: a Space, one of its threads, or a new thread started in it. */
  space?: string;
  /** Messages already shown per Amp thread; `/sync` shows the rest. */
  seen: Record<string, number>;
  /** T3 Code's MCP bridge, used to put the T3 thread in its Space's group. */
  t3Mcp?: T3McpServer;
  /** Group the T3 thread was put in, or tried, during this process. */
  groupedAs?: string;
}

interface InitializeResponseWithAgentInfo extends InitializeResponse {
  agentInfo: {
    name: string;
    title: string;
    version: string;
  };
}

type SetThreadArchived = (
  threadId: string,
  archived: boolean,
  options?: AmpThreadLifecycleOptions,
) => Promise<void>;

type RenameThread = (
  threadId: string,
  title: string,
  options?: AmpThreadLifecycleOptions,
) => Promise<void>;

export interface AmpAcpAgentOptions {
  threadStore?: ThreadMappingStore;
  setThreadArchived?: SetThreadArchived;
  renameThread?: RenameThread;
  exportThread?: ThreadHistoryExporter;
  /** Transport used for Orb execution; defaults to the Amp SDK transport. */
  orbTransport?: AmpTransport;
  /** Retry policy for empty history exports on session/load; mainly for tests. */
  replayRetry?: { attempts: number; delayMs: number };
  /** Override plugin-mode discovery; tests pass a stub to isolate from local plugins. */
  discoverPluginModes?: (cwd: string) => PluginAgentMode[];
  /** Override model discovery; tests pass a stub to isolate from the Amp CLI. */
  discoverModels?: (cwd: string) => DiscoveredAmpModel[];
  /** Override Amp thread listing for `session/list`; tests inject a stub. */
  listAmpThreads?: AmpThreadLister;
  /** Thread search behind shared-thread listing; tests pass a stub. */
  searchThreads?: ThreadSearch;
  /** Puts a T3 thread in a group; tests pass a stub. */
  groupT3Thread?: GroupT3Thread;
  /** Posts to a Space chat (`AMP_ACP_SPACE_CHAT_WRITE=1`); tests pass a stub. */
  postSpaceChat?: (spaceId: string, text: string) => Promise<{ messageId: string }>;
  /** Resolves `{ name, isSelf }` for human messages; tests pass a stub. */
  resolveMessageAuthor?: MessageAuthorLookup;
  /** Resolves the author heading for outside messages; tests pass a stub. */
  resolveOutsideAuthor?: OutsideAuthorLookup;
  /** Override system plugin directory used for hidden client instructions; mainly for tests. */
  hiddenInstructionsPluginDir?: string;
}

export class AmpAcpAgent {
  private client: AcpClient;
  private transport: AmpTransport;
  private orbTransport: AmpTransport;
  private threadStore: ThreadMappingStore;
  private setThreadArchived: SetThreadArchived;
  private renameThread: RenameThread;
  sessions = new Map<string, SessionState>();
  private unusedSessions = new Set<string>();
  private shutdownPromise?: Promise<void>;
  private clientCapabilities?: ClientCapabilities;

  private exportThread: ThreadHistoryExporter;
  private replayRetry: { attempts: number; delayMs: number };
  private discoverPluginModes: (cwd: string) => PluginAgentMode[];
  private discoverModels: (cwd: string) => DiscoveredAmpModel[];
  private listAmpThreads?: AmpThreadLister;
  private searchThreads: ThreadSearch;
  /** Titles of the Space rows last listed, reused when a session loads. */
  private listedTitles = new Map<string, string>();
  private spaceTitles = new Map<string, string>();
  /** Space of each Space thread seen in a listing. */
  private spaceOfThread = new Map<string, string>();
  private groupThread: GroupT3Thread;
  private postSpaceChat: (spaceId: string, text: string) => Promise<{ messageId: string }>;
  private messageAuthor: MessageAuthorLookup;
  private outsideAuthor: OutsideAuthorLookup;
  /** Space chat messages this agent posted, per session, so catch-up and live follow skip them. */
  private posted = new Map<string, Set<string>>();
  private hiddenInstructionsPluginDir?: string;
  private hiddenInstructionsStore = new HiddenInstructionsStore();

  constructor(
    client: AcpClient,
    transport = createAmpTransport(),
    options: AmpAcpAgentOptions = {},
  ) {
    const api = ampApiFromEnv();
    this.client = client;
    this.transport = transport;
    this.orbTransport = options.orbTransport ?? (api ? createApiTransport(api) : createAmpTransport('sdk'));
    this.threadStore = options.threadStore ?? new FileThreadMappingStore();
    this.setThreadArchived = options.setThreadArchived ?? setAmpThreadArchived;
    this.renameThread = options.renameThread ?? renameAmpThread;
    this.exportThread = options.exportThread ?? (api ? createApiHistoryExporter(api) : exportThreadHistory);
    this.listAmpThreads = options.listAmpThreads
      ?? (ampThreadListingEnabled() ? (api ? createApiThreadLister(api) : listAmpThreadsFromCli) : undefined);
    this.replayRetry = options.replayRetry ?? { attempts: 5, delayMs: 2000 };
    this.discoverPluginModes = options.discoverPluginModes ?? discoverPluginModesFromDir;
    this.discoverModels = options.discoverModels ?? discoverModelsFromCli;
    this.searchThreads = options.searchThreads ?? searchThreadsWithCli;
    this.groupThread = options.groupT3Thread ?? groupT3Thread;
    this.postSpaceChat = options.postSpaceChat ?? ((spaceId, text) => postSpaceChatMessage(spaceId, text, {
      // Any Amp CLI call refreshes the short-lived token the post reuses.
      refreshToken: async () => { await this.searchThreads(`id:${spaceId}`, 1); },
    }));
    const authorResolver = new SpaceChatAuthorResolver({
      refreshToken: async () => { await this.searchThreads('author:me', 1); },
    });
    this.messageAuthor = options.resolveMessageAuthor ?? ((threadId, message, isSpace) =>
      authorResolver.resolveAuthor(threadId, message, isSpace));
    this.outsideAuthor = options.resolveOutsideAuthor ?? (async (threadId, message, isSpace) => {
      const author = await this.messageAuthor(threadId, message, isSpace);
      return author ? formatAuthorLabel(author.name, author.isSelf) : undefined;
    });
    this.hiddenInstructionsPluginDir = options.hiddenInstructionsPluginDir;
  }

  async initialize(request: InitializeRequest): Promise<InitializeResponseWithAgentInfo> {
    this.clientCapabilities = request.clientCapabilities;
    console.info(`[acp] amp-acp v${PACKAGE_VERSION} initialized`);
    return {
      protocolVersion: 1,
      agentInfo: {
        name: 'amp-acp',
        title: 'Amp ACP Agent',
        version: PACKAGE_VERSION,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: {
          list: {},
          delete: {},
          close: {},
          resume: {},
          archive: {},
          title: {},
          status: {},
          options: {},
        },
        _meta: {
          [THREAD_LIFECYCLE_CAPABILITY]: {
            version: 1,
            methods: {
              nativeMetadata: NATIVE_METADATA_METHOD,
              setArchived: SET_ARCHIVED_METHOD,
            },
          },
          [STEERING_CAPABILITY]: {
            version: 1,
            method: STEER_METHOD,
            appliedNotification: STEER_APPLIED_METHOD,
            failedNotification: STEER_FAILED_METHOD,
            mode: 'next-turn',
          },
        },
      },
      authMethods: [
        {
          id: 'setup',
          name: 'Amp API Key Setup',
          description: 'Run interactive setup to configure your Amp API key',
          ...(request.clientCapabilities?.auth?.terminal === true ? {
            type: 'terminal',
            args: ['--setup'],
          } : {
            _meta: {
              'terminal-auth': {
                command: getTerminalAuthCommand(),
                args: ['--setup'],
                label: 'Amp API Key Setup',
              },
            },
          }),
        },
      ],
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const sessionId = `S-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    const mcpConfig = convertAcpMcpServersToAmpConfig(params.mcpServers);
    const cwd = params.cwd || process.cwd();

    const session = this.createSessionState(cwd, mcpConfig);
    session.t3Mcp = findT3McpServer(params.mcpServers);
    // A client can run one agent per Space, each starting its new threads there.
    const defaultSpace = spaceIds(process.env.AMP_ACP_DEFAULT_SPACE ?? '')[0];
    if (defaultSpace) {
      session.space = defaultSpace;
      session.executor = 'orb';
    }
    this.sessions.set(sessionId, session);
    this.unusedSessions.add(sessionId);
    await this.persistSessionQuiet(sessionId, session);

    const result: NewSessionResponse = {
      sessionId,
      configOptions: buildSessionConfigOptions(session, await this.spaceChoices(sessionId, session)),
    };

    setImmediate(async () => {
      try {
        await this.client.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: AVAILABLE_COMMANDS,
          },
        });
      } catch (e) {
        console.error('[acp] failed to send available_commands_update', e);
      }
    });

    return result;
  }

  private createSessionState(cwd: string, mcpConfig: AmpMcpConfig): SessionState {
    return {
      threadId: null,
      active: null,
      queue: [],
      steerNextPrompt: false,
      processStarted: false,
      mode: 'default',
      models: this.discoverModels(cwd),
      agentModes: this.discoverPluginModes(cwd).map(agentModeToModel),
      effort: 'auto',
      speed: 'standard',
      executor: process.env.AMP_ACP_DEFAULT_EXECUTOR === 'orb' ? 'orb' : 'local',
      mcpConfig,
      cwd,
      mcpStatuses: new Map(),
      updatedAt: new Date().toISOString(),
      acpState: createAcpConversionState(),
      seen: {},
    };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    let session = this.sessions.get(params.sessionId);

    if (!session) {
      const mapping = await this.findMapping(params.sessionId);
      if (!mapping) {
        throw RequestError.invalidParams(undefined, `No durable Amp thread mapping for ACP session ${params.sessionId}`);
      }
      session = this.sessionFromMapping(mapping, params);
      this.sessions.set(params.sessionId, session);
      console.error(`[acp] loaded session ${params.sessionId} -> thread ${session.threadId}`);
    }
    await this.attachSession(params, session);

    if (session.threadId || isSharedSessionId(params.sessionId)) {
      await this.replayThread(params.sessionId, session, (notification) => this.client.sessionUpdate(notification));
      await this.publishSessionInfo(params.sessionId, session);
    }

    setImmediate(async () => {
      try {
        await this.client.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: AVAILABLE_COMMANDS,
          },
        });
      } catch (e) {
        console.error('[acp] failed to send available_commands_update', e);
      }
    });

    return {
      configOptions: buildSessionConfigOptions(session, await this.spaceChoices(params.sessionId, session)),
    };
  }

  /** Remembers the client's T3 bridge and the session's Space, for grouping and Space turns. */
  private async attachSession(params: ResumeSessionRequest | LoadSessionRequest, session: SessionState): Promise<void> {
    session.t3Mcp = findT3McpServer(params.mcpServers) ?? session.t3Mcp;
    if (isSharedSessionId(params.sessionId)) await this.sessionSpace(params.sessionId, session);
  }

  /**
   * Sends the history through `send` and refreshes the title and timestamp from the export.
   * A session over someone else's thread replays that thread, then the user's own continuation.
   */
  private async replayThread(
    sessionId: string,
    session: SessionState,
    send: (notification: SessionNotification) => Promise<void>,
  ): Promise<void> {
    const shared = isSharedSessionId(sessionId);
    const threadIds = [...new Set([...(shared ? [sessionId] : []), ...(session.threadId ? [session.threadId] : [])])];
    const state = createAcpConversionState();
    for (const threadId of threadIds) {
      try {
        const thread = await exportThreadDetails(
          this.exportThread,
          threadId,
          session.cwd,
          this.replayRetry.attempts,
          this.replayRetry.delayMs,
        );
        if (shared && threadId === sessionId) await this.resolveSourceThread(sessionId, session, thread);
        const exportedTitle = thread.title
          ?.replace(/\s+/g, ' ')
          .trim()
          .slice(0, MAX_SESSION_TITLE_LENGTH)
          .trim();
        if (exportedTitle && threadId === threadIds[0]) {
          session.title = this.listedTitles.get(sessionId)
            ?? (shared && session.threadId !== sessionId ? `${SHARED_TITLE_PREFIX}${exportedTitle}` : exportedTitle);
        }
        if (thread.updatedAt) session.updatedAt = thread.updatedAt;
        if (threadId === session.threadId && !session.model && !session.agentMode && thread.agentMode?.trim()) {
          const selection = thread.agentMode.trim();
          if (!LEGACY_DIAL_MODES.has(selection.toLowerCase())) {
            if (selection.includes('/') || session.models.some((model) => model.modelId === selection)) {
              session.model = selection;
            } else {
              session.agentMode = selection;
            }
          }
        }
        // A reopen replays history the client does not show again, so only a first load counts it as seen.
        session.seen[threadId] ??= settledLength(thread.messages);
        const isSpace = spaceIds().includes(threadId);
        const messages = shared && threadId === sessionId
          ? spacePostsAsText(thread.messages, { chat: isSpace })
          : thread.messages;
        const entries = messages.map((message, index) => ({
          raw: thread.messages[index]!,
          notifications: historyToNotifications([message], sessionId, state),
        }));
        // Colleagues' messages replay under their name; the user's own stay as they are.
        const authors = shared
          ? await Promise.all(entries.map(({ raw, notifications }) =>
            notifications.some((notification) => notification.update.sessionUpdate === 'user_message_chunk')
              ? this.resolveMessageAuthor(threadId, raw, isSpace)
              : Promise.resolve(undefined)))
          : undefined;
        for (const [index, { notifications }] of entries.entries()) {
          for (const notification of authors ? prefixReplayAuthor(notifications, authors[index]) : notifications) {
            await send(notification);
          }
        }
      } catch (e) {
        // History replay is best-effort: the thread still continues correctly
        // without it, so a failed export must not fail the load.
        console.error('[acp] failed to replay thread history', e);
      }
    }
  }

  /**
   * A `T-…` session continues its own thread when the user created it and the
   * CLI accepts it; otherwise turns go to a new thread. Checked once per process.
   */
  private async resolveSourceThread(sessionId: string, s: SessionState, exported?: ExportedThread): Promise<void> {
    if (s.ownsSourceThread !== undefined || (s.threadId && s.threadId !== sessionId)) return;
    try {
      exported ??= await exportThreadDetails(this.exportThread, sessionId, s.cwd, 1, 0);
      const executor = executorForThread(exported.executorType);
      s.ownsSourceThread = executor !== undefined && await ownsThread(this.searchThreads, sessionId);
      if (s.ownsSourceThread && executor) {
        s.threadId = sessionId;
        s.executor = executor;
        await this.persistSessionQuiet(sessionId, s);
      }
    } catch (e) {
      console.error(`[acp] failed to check ownership of thread ${sessionId}`, e);
    }
  }

  private sessionFromMapping(
    mapping: AmpThreadMapping,
    params: ResumeSessionRequest | LoadSessionRequest,
  ): SessionState {
    const cwd = params.cwd || mapping.cwd || process.cwd();
    const models = this.discoverModels(cwd);
    const agentModes = this.discoverPluginModes(cwd).map(agentModeToModel);

    // Restore the model selection. New sessions persist the channel
    // explicitly (`model` vs `agentMode`); mappings written before that
    // split stored either a dial value (now unset — Amp picks) or a plugin
    // agent key. Provider/model ids remain models even if discovery fails.
    let model: string | undefined;
    let agentMode: string | undefined;
    if (mapping.agentMode?.trim()) {
      // Keep the persisted agent mode even when its plugin is not currently
      // discovered; Amp is the authority on resolving it when the prompt runs.
      agentMode = mapping.agentMode.trim();
    } else if (mapping.model?.trim()) {
      const persisted = mapping.model.trim();
      if (!LEGACY_DIAL_MODES.has(persisted.toLowerCase())) {
        if (persisted.includes('/') || models.some((candidate) => candidate.modelId === persisted)) {
          model = persisted;
        } else {
          agentMode = persisted;
        }
      }
    }

    return {
      threadId: mapping.threadId,
      active: null,
      queue: [],
      steerNextPrompt: false,
      processStarted: false,
      mode: mapping.mode && isPermissionMode(mapping.mode) ? mapping.mode : 'default',
      ...(model ? { model } : {}),
      ...(agentMode ? { agentMode } : {}),
      models,
      agentModes,
      // Keep the persisted effort as-is. It is never re-sent on a continued
      // thread, and narrowing it against this process's discovery would
      // silently lose the user's choice (and rewrite the mapping below) when
      // discovery lags or reports a shorter effort list for the model.
      effort: mapping.effort && isReasoningEffort(mapping.effort) ? mapping.effort : 'auto',
      speed: mapping.speed && isThreadSpeed(mapping.speed) ? mapping.speed : 'standard',
      executor: mapping.executor && isExecutor(mapping.executor) ? mapping.executor : 'local',
      mcpConfig: convertAcpMcpServersToAmpConfig(params.mcpServers),
      cwd,
      ...(mapping.title ? { title: mapping.title } : {}),
      ...(mapping.updatedAt ? { updatedAt: mapping.updatedAt } : {}),
      ...(mapping.archived ? { archived: true } : {}),
      ...(mapping.titlePending ? { titlePending: true } : {}),
      mcpStatuses: new Map(),
      acpState: createAcpConversionState(),
      ...(mapping.space && isAmpThreadId(mapping.space) ? { space: mapping.space } : {}),
      seen: { ...mapping.seen },
      t3Mcp: findT3McpServer(params.mcpServers),
    };
  }

  private async persistSession(sessionId: string, s: SessionState): Promise<void> {
    if (s.deleted) return;
    await this.threadStore.save({
      sessionId,
      threadId: s.threadId,
      mode: s.mode,
      ...(s.model ? { model: s.model } : {}),
      ...(s.agentMode ? { agentMode: s.agentMode } : {}),
      effort: s.effort,
      ...(s.speed !== 'standard' ? { speed: s.speed } : {}),
      executor: s.executor,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : {}),
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
      ...(s.archived ? { archived: true } : {}),
      ...(s.titlePending ? { titlePending: true } : {}),
      ...(s.space ? { space: s.space } : {}),
      ...(Object.keys(s.seen).length > 0 ? { seen: s.seen } : {}),
    });
  }

  /** Persist best-effort: a failed write must not reject a config change. */
  private async persistSessionQuiet(sessionId: string, s: SessionState): Promise<void> {
    try {
      await this.persistSession(sessionId, s);
    } catch (e) {
      console.error('[acp] failed to persist session settings', e);
    }
  }

  /** Persist and publish the current title/timestamp for a session. */
  private async publishSessionInfo(sessionId: string, s: SessionState): Promise<void> {
    if (s.deleted) return;
    await this.persistSessionQuiet(sessionId, s);
    await this.sendSessionInfo(sessionId, s);
  }

  private async sendSessionInfo(sessionId: string, s: SessionState): Promise<void> {
    if (!s.title && !s.updatedAt) return;
    try {
      await this.client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          ...(s.title ? { title: s.title } : {}),
          ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
        },
      });
    } catch (e) {
      console.error('[acp] failed to send session_info_update', e);
    }
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    if (process.env.AMP_API_KEY) {
      return {};
    }
    throw RequestError.authRequired();
  }

  /** `replay` receives the thread history before the session info update; v1 resume omits it. */
  async resumeSession(
    params: ResumeSessionRequest,
    options: { replay?: (notification: SessionNotification) => Promise<void> } = {},
  ): Promise<ResumeSessionResponse> {
    const mapping = await this.findMapping(params.sessionId);
    if (!mapping) {
      throw RequestError.invalidParams(undefined, `No durable Amp thread mapping for ACP session ${params.sessionId}`);
    }
    const live = this.sessions.get(params.sessionId);
    // Rebuilding a busy session would orphan its turn: cancel and close could no longer reach it.
    const session = live && (live.active || live.queue.length > 0) ? live : this.sessionFromMapping(mapping, params);
    this.sessions.set(params.sessionId, session);
    await this.attachSession(params, session);
    if (options.replay) await this.replayThread(params.sessionId, session, options.replay);
    await this.publishSessionInfo(params.sessionId, session);
    setImmediate(async () => {
      try {
        await this.client.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: AVAILABLE_COMMANDS,
          },
        });
      } catch (e) {
        console.error('[acp] failed to send available_commands_update', e);
      }
    });
    return { configOptions: buildSessionConfigOptions(session, await this.spaceChoices(params.sessionId, session)) };
  }

  private supportsNotices(): boolean {
    return this.clientCapabilities?.session?.notices != null;
  }

  /** Prefer an ACP notice when supported; otherwise keep the text in the transcript. */
  private async sendAdvisory(
    sessionId: string,
    severity: 'info' | 'warning' | 'error',
    title: string,
    description?: string,
  ): Promise<void> {
    try {
      if (this.supportsNotices()) {
        await this.client.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'notice',
            severity,
            title,
            ...(description ? { description } : {}),
          },
        });
        return;
      }
      const text = description ? `${title}\n${description}` : title;
      await this.client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        },
      });
    } catch (e) {
      console.error('[acp] failed to send advisory update', e);
    }
  }

  private async sendMcpNotices(
    sessionId: string,
    s: SessionState,
    message: { type?: string; subtype?: string; mcp_servers?: unknown },
  ): Promise<void> {
    if (message.type !== 'system' || message.subtype !== 'init') return;
    const reports = mcpStatusReports(message.mcp_servers);
    if (reports.length === 0) return;

    const problems = reports.filter(
      (report) => isMcpProblemStatus(report.status) && s.mcpStatuses.get(report.name) !== report.status,
    );
    for (const report of reports) s.mcpStatuses.set(report.name, report.status);
    if (problems.length === 0) return;

    const severity = problems.some((report) => mcpNoticeSeverity(report.status) === 'error') ? 'error' : 'warning';
    const title = problems.length === 1 ? 'MCP server unavailable' : `${problems.length} MCP servers unavailable`;
    const description = `${problems.map((report) => `${report.name}: ${report.status}`).join('\n')}\nReview this session's MCP configuration.`;
    await this.sendAdvisory(sessionId, severity, title, description);
  }

  private async sendPermissionDenialNotice(
    sessionId: string,
    message: { type?: string; permission_denials?: unknown },
  ): Promise<void> {
    if (message.type !== 'result') return;
    const names = [...new Set(permissionDenialNames(message.permission_denials))];
    if (names.length === 0) return;
    await this.sendAdvisory(
      sessionId,
      'warning',
      'Amp permission denied',
      `Blocked tool calls: ${names.join(', ')}. Check the session's Amp permission settings.`,
    );
  }

  private async handleApproval(sessionId: string, approval: AmpApprovalRequest): Promise<AmpApprovalDecision> {
    const reason = approval.reason?.trim();
    const title = reason ? `${approval.toolName}: ${reason}` : approval.toolName;
    if (!this.client.requestPermission) {
      await this.sendApprovalUnavailable(sessionId, approval);
      return 'unanswered';
    }
    try {
      const decision = await this.client.requestPermission({
        sessionId,
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        title,
        args: approval.args,
        ...(reason ? { reason } : {}),
      });
      if (decision === 'allow_once' || decision === 'allow_always') return 'approve';
      if (decision === 'reject_once' || decision === 'reject_always' || decision === 'cancelled') return 'deny';
      return 'unanswered';
    } catch (e) {
      console.error('[acp] failed to request tool approval', e);
      await this.sendApprovalUnavailable(sessionId, approval);
      return 'unanswered';
    }
  }

  private async sendApprovalUnavailable(sessionId: string, approval: AmpApprovalRequest): Promise<void> {
    await this.sendAdvisory(
      sessionId,
      'warning',
      `Amp needs approval to run ${approval.toolName}`,
      `${approval.reason ? `${approval.reason}\n` : ''}Approve or deny this tool call in Amp to continue.`,
    );
  }

  private async sendUsageUpdate(
    sessionId: string,
    turnUsage: TurnUsage,
    previous: { used: number; size: number } | null,
  ): Promise<{ used: number; size: number } | null> {
    const used = turnUsage.latestContextTokens();
    if (used === null) return previous;
    const size = contextWindowSize();
    if (previous?.used === used && previous.size === size) return previous;
    try {
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'usage_update', used, size },
      });
      return { used, size };
    } catch (e) {
      console.error('[acp] failed to send usage_update', e);
      return previous;
    }
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    const archivedFilter = params.archived ?? 'exclude';
    if (archivedFilter !== 'exclude' && archivedFilter !== 'include' && archivedFilter !== 'only') {
      throw RequestError.invalidParams(undefined, `Unsupported archived filter: ${archivedFilter}`);
    }
    const mappings = await this.threadStore.list?.() ?? [];
    let ampThreads: AmpThreadSummary[] = [];
    if (this.listAmpThreads) {
      try {
        ampThreads = await this.listAmpThreads(params.cwd ?? undefined);
      } catch (e) {
        console.error('[acp] failed to list Amp threads', e);
      }
    }
    const wantedCwd = params.cwd ? path.resolve(params.cwd) : undefined;
    const matchesArchived = (archived: boolean) =>
      archivedFilter === 'include' || (archivedFilter === 'only') === archived;
    const entries: (SessionInfo & { archived: boolean })[] = [];
    const knownThreads = new Set<string>();
    for (const mapping of mappings) {
      knownThreads.add(mapping.threadId ?? mapping.sessionId);
      if (wantedCwd && (!mapping.cwd || path.resolve(mapping.cwd) !== wantedCwd)) continue;
      if (!matchesArchived(mapping.archived === true)) continue;
      entries.push({
        sessionId: mapping.sessionId,
        cwd: mapping.cwd && path.isAbsolute(mapping.cwd) ? mapping.cwd : process.cwd(),
        ...(mapping.title ? { title: mapping.title } : {}),
        ...(mapping.updatedAt ? { updatedAt: mapping.updatedAt } : {}),
        archived: mapping.archived === true,
      });
    }
    // Space and shared rows come first: they carry the Space or owner in their title.
    const knownSessions = new Set(mappings.map((mapping) => mapping.sessionId));
    if (matchesArchived(false)) {
      for (const session of [...await this.listSpaceSessions(params.cwd), ...await this.listSharedSessions(params.cwd)]) {
        if (knownThreads.has(session.sessionId) || knownSessions.has(session.sessionId)) continue;
        knownThreads.add(session.sessionId);
        entries.push({ ...session, archived: false });
      }
    }
    for (const thread of ampThreads) {
      if (knownThreads.has(thread.threadId)) continue;
      knownThreads.add(thread.threadId);
      if (wantedCwd && (!thread.cwd || path.resolve(thread.cwd) !== wantedCwd)) continue;
      const archived = thread.archived === true;
      if (!matchesArchived(archived)) continue;
      entries.push({
        sessionId: thread.threadId,
        cwd: thread.cwd && path.isAbsolute(thread.cwd)
          ? thread.cwd
          : params.cwd && path.isAbsolute(params.cwd)
            ? params.cwd
            : process.cwd(),
        ...(thread.title ? { title: thread.title } : {}),
        ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}),
        archived,
      });
    }
    entries.sort((a, b) => {
      const byTime = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
      return byTime !== 0 ? byTime : a.sessionId.localeCompare(b.sessionId);
    });

    let offset = 0;
    if (params.cursor) {
      const decoded = decodeSessionCursor(params.cursor);
      if (decoded === null) {
        throw RequestError.invalidParams(undefined, 'Invalid session list cursor');
      }
      offset = decoded;
    }

    const page = entries.slice(offset, offset + SESSION_LIST_PAGE_SIZE);
    const nextOffset = offset + page.length;
    return {
      sessions: page,
      ...(nextOffset < entries.length ? { nextCursor: encodeSessionCursor(nextOffset) } : {}),
    };
  }

  /** Spaces from `AMP_ACP_SPACES` and the threads they created. A failed search skips that Space. */
  private async listSpaceSessions(cwd: string | null | undefined): Promise<SessionInfo[]> {
    const ids = spaceIds();
    if (ids.length === 0) return [];
    const sessionCwd = cwd && path.isAbsolute(cwd) ? cwd : process.cwd();
    const spaces = await Promise.all(ids.map((id) => findSpaceThreads(this.searchThreads, id, SESSION_LIST_PAGE_SIZE).catch((e) => {
      console.error(`[acp] failed to list Space ${id}`, e);
      return [];
    })));
    return spaces.flat().map((row) => {
      const title = spaceThreadTitle(row, spaceChatWriteEnabled());
      this.listedTitles.set(row.thread.id, title);
      this.spaceTitles.set(row.spaceId, row.spaceTitle);
      this.spaceOfThread.set(row.thread.id, row.spaceId);
      return {
        sessionId: row.thread.id,
        cwd: sessionCwd,
        title,
        ...(row.thread.updatedAt ? { updatedAt: row.thread.updatedAt } : {}),
        _meta: { amp: { spaceId: row.spaceId, spaceTitle: row.spaceTitle, kind: row.kind, owned: row.owned } },
      };
    });
  }

  private async spaceTitle(spaceId: string): Promise<string> {
    const known = this.spaceTitles.get(spaceId);
    if (known) return known;
    try {
      const title = (await this.searchThreads(`id:${spaceId}`, 1))[0]?.title?.trim();
      if (title) {
        this.spaceTitles.set(spaceId, title);
        return title;
      }
    } catch (e) {
      console.error(`[acp] failed to read the title of Space ${spaceId}`, e);
    }
    return spaceId;
  }

  /** Spaces a session without a thread yet can start in. */
  private async spaceChoices(sessionId: string, s: SessionState): Promise<{ id: string; title: string }[]> {
    const ids = spaceIds();
    if (ids.length === 0 || isAmpThreadId(sessionId) || (s.threadId && !s.space)) return [];
    return Promise.all(ids.map(async (id) => ({ id, title: await this.spaceTitle(id) })));
  }

  private async setSpace(sessionId: string, s: SessionState, value: string): Promise<SetSessionConfigOptionResponse> {
    const creatingThread = s.active !== null && !s.active.controller.signal.aborted;
    if (s.threadId || creatingThread || isAmpThreadId(sessionId)) {
      throw RequestError.invalidParams(undefined, 'Pick the Amp Space before the first message of a new thread.');
    }
    const space = value === NO_SPACE ? undefined : spaceIds().find((id) => id === value);
    if (value !== NO_SPACE && !space) throw RequestError.invalidParams(undefined, `Unknown Amp Space: ${value}`);
    this.resetCliProcessForConfigChange(sessionId, s);
    if (space) {
      s.space = space;
      s.executor = 'orb';
    } else {
      delete s.space;
    }
    await this.persistSessionQuiet(sessionId, s);
    const configOptions = buildSessionConfigOptions(s, await this.spaceChoices(sessionId, s));
    try {
      await this.client.sessionUpdate({ sessionId, update: { sessionUpdate: 'config_option_update', configOptions } });
    } catch (e) {
      console.error('[acp] failed to send config_option_update', e);
    }
    return { configOptions };
  }

  /** The Space of a session, from its settings or from the Space listings. */
  private async sessionSpace(sessionId: string, s: SessionState): Promise<string | undefined> {
    if (s.space) return s.space;
    if (!isAmpThreadId(sessionId)) return undefined;
    const ids = spaceIds();
    if (ids.length === 0) return undefined;
    let space = ids.includes(sessionId) ? sessionId : this.spaceOfThread.get(sessionId);
    if (!space) {
      await this.listSpaceSessions(s.cwd);
      space = this.spaceOfThread.get(sessionId);
    }
    if (!space || space === sessionId && !ids.includes(space)) return undefined;
    s.space = space;
    await this.persistSessionQuiet(sessionId, s);
    return space;
  }

  /** Once per process, put the T3 thread in its Space's group. T3 accepts it only during a turn. */
  private async groupInSpace(s: SessionState, space: string | undefined): Promise<void> {
    if (!space || !s.t3Mcp) return;
    const group = spaceGroup(space, await this.spaceTitle(space));
    if (s.groupedAs === group.id) return;
    s.groupedAs = group.id;
    try {
      await this.groupThread(s.t3Mcp, group);
    } catch (e) {
      console.error(`[acp] could not put the T3 thread in group ${group.id}: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async sendAgentText(sessionId: string, text: string): Promise<void> {
    await this.client.sessionUpdate({
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
  }

  /** Only the text the user typed reaches the Space chat, never T3's instructions. */
  private async postInSpaceChat(params: PromptRequest, spaceId: string): Promise<PromptResponse> {
    if (params.prompt.some((block) => block.type !== 'text')) {
      throw RequestError.invalidParams(undefined, 'Only text can be posted in a Space chat.');
    }
    const text = userRequestText(params.prompt);
    if (!text) return { stopReason: 'end_turn' };
    if (containsClientInstructions(text)) {
      throw RequestError.invalidParams(undefined, 'This message still holds T3 instructions, so it was not posted.');
    }
    if (/^\/[a-z][\w-]*(\s|$)/i.test(text)) {
      await this.sendAgentText(params.sessionId, `Not posted: commands do not work in a Space chat. Only /sync does.`);
      return { stopReason: 'end_turn' };
    }
    if (!spaceIds().includes(spaceId)) throw RequestError.internalError(undefined, `${spaceId} is not a configured Space`);
    const { messageId } = await this.postSpaceChat(spaceId, text);
    const posted = this.posted.get(params.sessionId) ?? new Set<string>();
    posted.add(messageId);
    this.posted.set(params.sessionId, posted);
    console.error(`[acp] posted ${messageId} in Space chat ${spaceId}`);
    return { stopReason: 'end_turn' };
  }

  postedMessageIds(sessionId: string): ReadonlySet<string> {
    return this.posted.get(sessionId) ?? new Set();
  }

  private async explainSpaceChat(sessionId: string): Promise<PromptResponse> {
    const startsHere = spaceIds(process.env.AMP_ACP_DEFAULT_SPACE ?? '')[0] === sessionId;
    await this.sendAgentText(sessionId, [
      'The Amp CLI cannot post in a Space chat, so this message was not sent.',
      '',
      '- **/sync** shows what is new in the Space.',
      startsHere
        ? '- To start work in this Space, open a new thread with this provider: it starts in the Space.'
        : '- To start work in this Space, open a new thread with this provider and pick the Space in **Amp Space**.',
      `- To post in the chat itself, use the web: ${ampThreadUrl(sessionId)}`,
    ].join('\n'));
    return { stopReason: 'end_turn' };
  }

  /**
   * Shows the messages Amp added since the user last looked, as quotes. The
   * client drops updates sent outside a turn, so this runs inside one.
   */
  private async catchUp(sessionId: string, s: SessionState): Promise<number> {
    const shared = isSharedSessionId(sessionId);
    const threadIds = [...new Set([...(shared ? [sessionId] : []), ...(s.threadId ? [s.threadId] : [])])];
    let shown = 0;
    for (const threadId of threadIds) {
      try {
        const thread = await exportThreadDetails(this.exportThread, threadId, s.cwd, 1, 0);
        const settled = settledLength(thread.messages);
        const seen = s.seen[threadId];
        s.seen[threadId] = settled;
        if (seen === undefined || seen >= settled) continue;
        const posted = this.postedMessageIds(sessionId);
        // The client already shows what it posted.
        const fresh = thread.messages.slice(seen, settled)
          .filter((message) => !(message.role === 'user' && posted.has(String(message.protocolMessageID))));
        const isSpace = spaceIds().includes(threadId);
        const messages = threadId === sessionId && shared ? spacePostsAsText(fresh, { chat: isSpace }) : fresh;
        // A Space chat hides most of what Amp stores, so count what is left to show.
        const state = createAcpConversionState();
        const items: ReturnType<typeof historyToNotifications> = [];
        for (const [index, message] of messages.entries()) {
          const notifications = historyToNotifications([message], sessionId, state);
          if (notifications.length === 0) continue;
          // Colleagues write in the shared thread or Space; the user's own continuation has only the user.
          const author = shared && threadId === sessionId
            && notifications.some((notification) => notification.update.sessionUpdate === 'user_message_chunk')
            ? await this.resolveOutsideAuthor(threadId, fresh[index]!, isSpace)
            : undefined;
          for (const notification of notifications) {
            items.push({ ...notification, update: quoteOutsideMessage(notification.update, author) });
          }
        }
        if (items.length === 0) continue;
        if (shown === 0) await this.sendAgentText(sessionId, '**New in Amp since you last looked**\n\n');
        for (const notification of items) {
          await this.client.sessionUpdate(notification);
        }
        shown += items.length;
      } catch (e) {
        console.error(`[acp] failed to catch up on thread ${threadId}`, e);
      }
    }
    await this.persistSessionQuiet(sessionId, s);
    return shown;
  }

  private async syncTurn(sessionId: string, s: SessionState): Promise<PromptResponse> {
    await this.groupInSpace(s, await this.sessionSpace(sessionId, s));
    if (!isSharedSessionId(sessionId) && !s.threadId) {
      await this.sendAgentText(sessionId, 'This session has no Amp thread yet.');
    } else if (await this.catchUp(sessionId, s) === 0) {
      await this.sendAgentText(sessionId, 'Nothing new in Amp since you last looked.');
    }
    return { stopReason: 'end_turn' };
  }

  /** After a turn, count the thread's messages as seen, so `/sync` does not show them again. */
  private async markSeen(s: SessionState, sessionId?: string, threadId = s.threadId): Promise<void> {
    if (!threadId) return;
    try {
      const thread = await exportThreadDetails(this.exportThread, threadId, s.cwd, 1, 0);
      s.seen[threadId] = settledLength(thread.messages);
      if (sessionId) await this.persistSessionQuiet(sessionId, s);
    } catch (e) {
      console.error(`[acp] failed to read thread ${threadId} after the turn`, e);
    }
  }

  /** Live follow showed what Amp added to the thread; `/sync` should not show it again. */
  async markShown(sessionId: string, threadId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) await this.markSeen(s, sessionId, threadId);
  }

  /** Resolves `{ name, isSelf }` for a human message, failing open to undefined. */
  async resolveMessageAuthor(
    threadId: string,
    message: Parameters<MessageAuthorLookup>[1],
    isSpace: boolean,
  ): Promise<ResolvedMessageAuthor | undefined> {
    try {
      return await this.messageAuthor(threadId, message, isSpace);
    } catch {
      return undefined;
    }
  }

  /** Resolves the author heading for an outside human message, failing open to undefined. */
  async resolveOutsideAuthor(
    threadId: string,
    message: Parameters<OutsideAuthorLookup>[1],
    isSpace: boolean,
  ): Promise<string | undefined> {
    try {
      return await this.outsideAuthor(threadId, message, isSpace);
    } catch {
      return undefined;
    }
  }

  /** Threads other users share, opt-in with `AMP_ACP_SHARED_THREADS`. A failed search lists none. */
  private async listSharedSessions(cwd: string | null | undefined): Promise<SessionInfo[]> {
    const query = sharedThreadsQuery();
    if (!query) return [];
    try {
      const threads = await findSharedThreads(this.searchThreads, query, SESSION_LIST_PAGE_SIZE);
      const sessionCwd = cwd && path.isAbsolute(cwd) ? cwd : process.cwd();
      return threads.map((thread) => ({
        sessionId: thread.id,
        cwd: sessionCwd,
        title: `${SHARED_TITLE_PREFIX}${thread.title?.trim() || thread.id}`,
        ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}),
      }));
    } catch (e) {
      console.error('[acp] failed to list shared threads', e);
      return [];
    }
  }

  async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    if (!isAcpSessionId(params.sessionId) && !isAmpThreadId(params.sessionId)) {
      throw RequestError.invalidParams(undefined, `Invalid ACP session ID: ${params.sessionId}`);
    }
    const session = this.sessions.get(params.sessionId);
    if (session) {
      session.deleted = true;
      this.cancelSessionTurns(session);
      this.sessions.delete(params.sessionId);
    }
    this.unusedSessions.delete(params.sessionId);
    this.transport.closeSession?.(params.sessionId);
    this.hiddenInstructionsStore.removeSession(params.sessionId);
    await this.threadStore.delete?.(params.sessionId);
    return {};
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.cancelSessionTurns(session);
      this.sessions.delete(params.sessionId);
    }
    this.transport.closeSession?.(params.sessionId);
    await this.dropIfUnused(params.sessionId);
    this.hiddenInstructionsStore.removeSession(params.sessionId);
    return {};
  }

  /**
   * Removes the record of a session the client gave up on before its first
   * prompt, so failed client starts do not pile up empty sessions.
   */
  private async dropIfUnused(sessionId: string): Promise<void> {
    if (!this.unusedSessions.delete(sessionId)) return;
    try {
      // Another adapter process may have loaded and used the session since.
      const mapping = await this.threadStore.load(sessionId);
      if (!mapping || mapping.threadId || mapping.title) return;
      await this.threadStore.delete?.(sessionId);
    } catch (e) {
      console.error(`[acp] failed to drop unused session ${sessionId}`, e);
    }
  }

  async archiveSession(params: ArchiveSessionRequest): Promise<ArchiveSessionResponse> {
    await this.setSessionArchived(params.sessionId, true);
    return {};
  }

  async unarchiveSession(params: UnarchiveSessionRequest): Promise<UnarchiveSessionResponse> {
    await this.setSessionArchived(params.sessionId, false);
    return {};
  }

  /** Archiving a live session closes it first, as `session/archive` requires. */
  private async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
    const live = this.sessions.get(sessionId);
    const mapping = live ? null : await this.loadKnownSession(sessionId);
    const threadId = live?.threadId ?? mapping?.threadId;
    if (!threadId) {
      throw RequestError.invalidParams(undefined, `ACP session ${sessionId} has no Amp thread yet`);
    }
    if (archived && live) await this.closeSession({ sessionId });
    await this.setThreadArchived(threadId, archived);
    await this.recordArchived(sessionId, live, mapping, archived);
  }

  /** Also marks the live state, so a cancelled turn that persists later keeps the flag. */
  private async recordArchived(
    sessionId: string,
    live: SessionState | undefined,
    mapping: AmpThreadMapping | null,
    archived: boolean,
  ): Promise<void> {
    if (live) {
      live.archived = archived;
      await this.persistSession(sessionId, live);
    } else if (mapping) {
      await this.threadStore.save({ ...mapping, archived: archived || undefined });
    }
  }

  async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
    const title = normalizeTitle(params.title);
    if (!title) {
      throw RequestError.invalidParams(undefined, 'title must not be empty');
    }
    const live = this.sessions.get(params.sessionId);
    const mapping = live ? null : await this.loadKnownSession(params.sessionId);
    const threadId = live?.threadId ?? mapping?.threadId;
    if (threadId) await this.renameThread(threadId, title);
    if (live) {
      live.title = title;
      live.titlePending = !threadId;
      await this.persistSession(params.sessionId, live);
      await this.sendSessionInfo(params.sessionId, live);
    } else {
      await this.threadStore.save({ ...mapping!, title, titlePending: !threadId || undefined });
    }
    return { title };
  }

  /** Loads a stored session for lifecycle methods that work without loading it. */
  private async loadKnownSession(sessionId: string): Promise<AmpThreadMapping> {
    if (!isAcpSessionId(sessionId) && !isAmpThreadId(sessionId)) {
      throw RequestError.sessionNotFound(sessionId);
    }
    const mapping = await this.findMapping(sessionId);
    if (!mapping) throw RequestError.sessionNotFound(sessionId);
    return mapping;
  }

  /** Side-effect-free lookup for status and options. */
  private async existingMapping(sessionId: string): Promise<AmpThreadMapping | null> {
    if (!isAcpSessionId(sessionId) && !isAmpThreadId(sessionId)) return null;
    return this.findMapping(sessionId);
  }

  async sessionStatus(params: SessionStatusRequest): Promise<SessionStatusResponse> {
    if (this.sessions.has(params.sessionId)) return { status: 'open' };
    const mapping = await this.existingMapping(params.sessionId);
    if (!mapping) throw RequestError.sessionNotFound(params.sessionId);
    return { status: 'saved' };
  }

  async sessionOptions(params: SessionOptionsRequest): Promise<SessionOptionsResponse> {
    const cwd = params.cwd || process.cwd();
    if (params.sessionId) {
      const live = this.sessions.get(params.sessionId);
      if (live) return { configOptions: buildSessionConfigOptions(live) };
      const mapping = await this.existingMapping(params.sessionId);
      if (!mapping) throw RequestError.sessionNotFound(params.sessionId);
      const transient = this.sessionFromMapping(
        mapping,
        { sessionId: params.sessionId, cwd, mcpServers: [] } as LoadSessionRequest,
      );
      return { configOptions: buildSessionConfigOptions(transient) };
    }
    return { configOptions: buildSessionConfigOptions(this.createSessionState(cwd, {})) };
  }

  /**
   * Stored mapping, or a synthetic one when an Amp thread ID is loaded directly.
   * With shared threads or Spaces on, the thread may be someone else's: it gets
   * no thread until loading checks who owns it, so nothing writes to it.
   */
  private async findMapping(sessionId: string): Promise<AmpThreadMapping | null> {
    const mapping = await this.threadStore.load(sessionId);
    if (mapping) return mapping;
    if (isAmpThreadId(sessionId)) return { sessionId, threadId: isSharedSessionId(sessionId) ? null : sessionId };
    return null;
  }

  private cancelSessionTurns(s: SessionState, preserveSteering = false): void {
    if (s.active) {
      s.steerNextPrompt = preserveSteering
        && s.executor === 'local'
        && this.transport.supportsSteering === true;
      s.active.cancelled = true;
      s.active.controller.abort();
    }
    const queued = s.queue.splice(0);
    for (const entry of queued) {
      if (entry.steerId) {
        void this.notifySteerFailed(entry.params.sessionId, entry.steerId, 'cancelled');
      }
      entry.resolve({ stopReason: 'cancelled' });
    }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    this.unusedSessions.delete(params.sessionId);
    if (s.active || s.queue.length > 0) {
      // A steered replacement may start while the cancelled turn is still
      // unwinding; the replacement owns the same live Amp process.
      if (
        s.active?.controller.signal.aborted === true &&
        s.steerNextPrompt &&
        s.queue.length === 0 &&
        s.executor === 'local' &&
        this.transport.supportsSteering === true
      ) {
        return this.startPrompt(params, s);
      }
      return this.enqueuePrompt(params, s);
    }
    return this.startPrompt(params, s);
  }

  private enqueuePrompt(params: PromptRequest, s: SessionState): Promise<PromptResponse> {
    if (s.queue.length >= MAX_QUEUED_PROMPTS) {
      return Promise.reject(RequestError.invalidParams(
        undefined,
        `Prompt queue is full (max ${MAX_QUEUED_PROMPTS} pending prompts)`,
      ));
    }
    return new Promise<PromptResponse>((resolve, reject) => {
      s.queue.push({ params, resolve, reject });
    });
  }

  private startPrompt(params: PromptRequest, s: SessionState): Promise<PromptResponse> {
    const turn: ActiveTurn = {
      controller: new AbortController(),
      cancelled: false,
      steer: s.steerNextPrompt,
    };
    s.steerNextPrompt = false;
    s.active = turn;
    return this.executePrompt(params, s, turn).finally(() => {
      if (s.active === turn) s.active = null;
      // Let the current prompt response reach the client before starting the
      // next queued turn.
      setImmediate(() => this.startNextQueuedPrompt(s));
    });
  }

  private startNextQueuedPrompt(s: SessionState): void {
    if (s.active) return;
    const next = s.queue.shift();
    if (!next) return;
    const started = this.startPrompt(next.params, s);
    if (next.steerId) {
      void this.notifySteerApplied(next.params.sessionId, next.steerId);
    }
    void started.then(next.resolve, next.reject);
  }

  private async notifySteerApplied(sessionId: string, steerId: string): Promise<void> {
    try {
      await this.client.notify(STEER_APPLIED_METHOD, { sessionId, steerId });
    } catch (e) {
      console.error('[acp] failed to send steer applied notification', e);
    }
  }

  private async notifySteerFailed(sessionId: string, steerId: string, reason: string): Promise<void> {
    try {
      await this.client.notify(STEER_FAILED_METHOD, { sessionId, steerId, reason });
    } catch (e) {
      console.error('[acp] failed to send steer failed notification', e);
    }
  }

  /**
   * Queues a message for the current turn or the next one. Amp's streaming
   * input keeps a process alive but does not emit a turn boundary, so a steer
   * is delivered as the next queued turn instead of being injected mid-turn.
   */
  private async steer(params: SteerRequest): Promise<SteerResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) {
      throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
    }
    this.unusedSessions.delete(params.sessionId);
    const orbSteer = s.executor === 'orb' ? this.orbTransport.steer : undefined;
    if (s.executor === 'orb' && !orbSteer) {
      return { outcome: 'failed', reason: 'Steering is only available for local sessions' };
    }
    if (s.queue.length >= MAX_QUEUED_PROMPTS) {
      return { outcome: 'failed', reason: `Prompt queue is full (max ${MAX_QUEUED_PROMPTS} pending prompts)` };
    }

    const promptRequest: PromptRequest = {
      sessionId: params.sessionId,
      prompt: params.prompt,
    };
    if (!s.active && s.queue.length === 0) {
      void this.startPrompt(promptRequest, s).catch((e) => {
        console.error('[acp] steered turn failed', e);
        void this.notifySteerFailed(params.sessionId, params.steerId, 'failed');
      });
      await this.notifySteerApplied(params.sessionId, params.steerId);
      return { outcome: 'startedNewTurn' };
    }
    if (orbSteer) {
      try {
        const { textInput, content, hasImages } = preparePrompt(params.prompt);
        await orbSteer({
          sessionId: params.sessionId,
          prompt: textInput,
          ...(hasImages ? { content } : {}),
        });
      } catch (e) {
        console.error('[acp] steered turn failed', e);
        return { outcome: 'failed', reason: errorDetail(e) };
      }
      await this.notifySteerApplied(params.sessionId, params.steerId);
      return { outcome: 'queued' };
    }

    s.queue.unshift({
      params: promptRequest,
      steerId: params.steerId,
      resolve: () => {},
      reject: (e) => {
        console.error('[acp] steered turn failed', e);
        void this.notifySteerFailed(params.sessionId, params.steerId, 'failed');
      },
    });
    return { outcome: 'queued' };
  }

  private isLocalHiddenInstructionsEnabled(transport: AmpTransport): boolean {
    if (transport.name !== 'cli') return false;
    const setting = process.env.AMP_ACP_HIDDEN_INSTRUCTIONS?.trim();
    if (setting === '0') return false;
    if (setting === '1') {
      try {
        installHiddenInstructionsPlugin(this.hiddenInstructionsPluginDir);
        return true;
      } catch (e) {
        console.error('[acp] failed to install hidden-instructions plugin', e);
        return false;
      }
    }
    return isHiddenInstructionsPluginInstalled(this.hiddenInstructionsPluginDir);
  }

  private async executePrompt(
    params: PromptRequest,
    s: SessionState,
    turn: ActiveTurn,
  ): Promise<PromptResponse> {
    if (userRequestText(params.prompt) === '/sync') return this.syncTurn(params.sessionId, s);
    const shared = isSharedSessionId(params.sessionId);
    if (shared) await this.resolveSourceThread(params.sessionId, s);
    const ownSource = shared && s.ownsSourceThread === true;
    if (shared && !ownSource && s.threadId === params.sessionId) {
      throw RequestError.internalError(undefined, `Refusing to write to shared Amp thread ${params.sessionId}`);
    }
    // Plain sessions skip these lookups, so their turns start without delay.
    const space = s.space ?? (shared ? await this.sessionSpace(params.sessionId, s) : undefined);
    if (space) await this.groupInSpace(s, space);
    if (space && space === params.sessionId && !s.threadId) {
      if (!spaceChatWriteEnabled()) return this.explainSpaceChat(params.sessionId);
      await this.catchUp(params.sessionId, s);
      return this.postInSpaceChat(params, space);
    }
    if (shared) await this.catchUp(params.sessionId, s);
    // Work that starts from a Space or one of its threads starts a new thread in that Space.
    const startsInSpace = space !== undefined && !s.threadId && !ownSource;
    if (startsInSpace) s.executor = 'orb';
    if (!s.title) s.title = titleFromPrompt(params.prompt);

    // The SDK adds `--mode medium`, which would switch the mode of an existing orb
    // thread, and cannot pass `--space`.
    const transport = s.executor === 'orb' && !ownSource && !s.space ? this.orbTransport : this.transport;
    const hiddenModeDisabled = process.env.AMP_ACP_HIDDEN_INSTRUCTIONS?.trim() === '0';
    const useLocalHiddenPlugin = s.executor === 'local' && this.isLocalHiddenInstructionsEnabled(transport);
    const prepared = preparePrompt(params.prompt);
    const split: SplitPreparedPromptResult = !hiddenModeDisabled && (s.executor === 'orb' || useLocalHiddenPlugin)
      ? splitPreparedPrompt(prepared)
      : prepared;
    // Added after the split, which would otherwise take it for client instructions and drop it.
    const reference = shared && !s.threadId
      ? (startsInSpace ? spaceThreadReference : sharedThreadReference)(params.sessionId)
      : undefined;
    const { textInput, content, hasImages } = reference ? withReference(split, reference) : split;

    const env: Record<string, string> = { TERM: 'dumb' };
    if (useLocalHiddenPlugin) {
      env[INSTRUCTIONS_ENV_VAR] = await this.hiddenInstructionsStore.write(params.sessionId, split.hiddenInstructions ?? '');
    }
    // A cancel during the waits above came before the transport could listen for it.
    if (turn.controller.signal.aborted) return { stopReason: 'cancelled' };

    if (transport.name === 'cli') s.processStarted = true;
    // Effort needs a model, and explicit models always run through the CLI.
    const effort: AmpEffort | undefined = s.model && s.effort !== 'auto' ? s.effort : undefined;
    const options: AmpExecutionOptions = {
      cwd: s.cwd,
      env,
      ...(s.agentMode ? { agentMode: s.agentMode } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(effort ? { effort } : {}),
      thinking: process.env.AMP_ACP_DISABLE_THINKING !== '1',
      executor: s.executor,
      pluginReadyTimeout: resolvePluginReadyTimeout(),
    };

    if (s.executor === 'orb') {
      const project = process.env.AMP_ACP_ORB_PROJECT?.trim();
      if (startsInSpace) {
        const spaceProject = spaceConfigs().find((config) => config.id === space)?.project;
        if (spaceProject) options.project = spaceProject;
      } else if (project && !ownSource && !s.space) {
        // An existing orb thread keeps its own project.
        options.project = project;
      }
    } else {
      if (s.mode === 'bypass') {
        options.dangerouslyAllowAll = true;
      }

      if (Object.keys(s.mcpConfig).length > 0) {
        options.mcpConfig = s.mcpConfig;
      }
    }

    if (s.threadId) {
      options.continue = s.threadId;
    } else if (process.env.AMP_ACP_CONTINUE_LATEST && !shared) {
      options.continue = true;
      console.error('[acp] AMP_ACP_CONTINUE_LATEST set; continuing latest thread on this installation');
      if (s.model || effort) {
        console.error('[acp] the continued thread keeps the model and effort Amp pinned for it; ignoring the selected model/effort on this first turn');
      }
    } else {
      // A shared session's title names the thread it came from, not the new one.
      const title = shared ? titleFromPrompt(params.prompt) : s.title;
      if (title) options.title = title;
      if (s.speed !== 'standard') options.speed = s.speed;
      applyThreadCreationEnvironment(options, s.executor);
      if (startsInSpace) options.space = space;
    }

    if (options.orbSandbox && s.executor === 'orb' && this.orbTransport.name !== 'api') {
      console.error('[acp] AMP_ACP_ORB_SANDBOX requires the Amp API transport; ignoring it for this Orb turn');
      delete options.orbSandbox;
    }

    const turnUsage = new TurnUsage();
    let lastUsage: { used: number; size: number } | null = null;
    let stopReason: PromptResponse['stopReason'] = 'end_turn';
    let executionError: Error | undefined;

    try {
      for await (const message of transport.execute({
        sessionId: params.sessionId,
        prompt: textInput,
        ...(hasImages ? { content } : {}),
        options,
        signal: turn.controller.signal,
        steer: turn.steer && s.executor === 'local',
        onApproval: (approval) => this.handleApproval(params.sessionId, approval),
      })) {
        turnUsage.add(message);
        await this.sendMcpNotices(params.sessionId, s, message);
        await this.sendPermissionDenialNotice(params.sessionId, message);
        if (message.type === 'assistant') {
          const mappedStopReason = stopReasonFromAssistant(message.message?.stop_reason);
          if (mappedStopReason) stopReason = mappedStopReason;
        }
        if (message.type === 'result' && message.subtype === 'error_max_turns') {
          stopReason = 'max_turn_requests';
        }
        if (message.session_id) {
          if (!isAmpThreadId(message.session_id)) {
            throw new Error(`Amp returned an invalid thread ID: ${message.session_id}`);
          }
          if (s.threadId && s.threadId !== message.session_id) {
            throw new Error(`Amp changed thread ID from ${s.threadId} to ${message.session_id}`);
          }
          if (shared && !ownSource && message.session_id === params.sessionId) {
            throw new Error(`Amp ran a turn in shared thread ${params.sessionId}`);
          }
          if (!s.threadId) {
            s.threadId = message.session_id;
            if (s.titlePending) {
              s.titlePending = false;
              // The title was set after this turn started, so it missed `--title`.
              if (s.title && s.title !== options.title) await this.renameThreadQuiet(s.threadId, s.title);
            }
            await this.persistSession(params.sessionId, s);
            console.error(`[amp] thread ${s.threadId}`);
          }
        }

        if (message.type === 'assistant' || message.type === 'user') {
          for (const n of toAcpNotifications(message, params.sessionId, s.acpState)) {
            try {
              await this.client.sessionUpdate(n);
            } catch (e) {
              console.error('[acp] sessionUpdate failed', e);
            }
          }
        }

        if (message.type === 'result' && message.is_error) {
          if (typeof message.error === 'string' && isAuthError(message.error)) {
            console.error('[amp] Auth error in result, requesting authentication:', message.error);
            throw RequestError.authRequired();
          }
          await this.client.sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Error: ${message.error}` } },
          });
          if (message.subtype === 'error_during_execution') {
            executionError = new Error(message.error);
            throw executionError;
          }
        }

        lastUsage = await this.sendUsageUpdate(params.sessionId, turnUsage, lastUsage);
      }

      const usage = turnUsage.toAcp();
      return { stopReason: turn.cancelled ? 'cancelled' : stopReason, ...(usage ? { usage } : {}) };
    } catch (err) {
      if (turn.cancelled || (err !== executionError && err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted')))) {
        return { stopReason: 'cancelled' };
      }
      if (err instanceof Error && isAuthError(err.message)) {
        console.error('[amp] Auth error, requesting authentication:', err.message);
        throw RequestError.authRequired();
      }
      console.error('[amp] Execution error:', err);
      if (err instanceof RequestError) throw err;
      const detail = withModelRejectionHint(errorDetail(err), options.model);
      throw RequestError.internalError(
        detail ? { details: detail } : undefined,
        detail || undefined,
      );
    } finally {
      s.updatedAt = new Date().toISOString();
      await this.publishSessionInfo(params.sessionId, s);
      if (shared || s.space) void this.markSeen(s, params.sessionId);
    }
  }

  private async renameThreadQuiet(threadId: string, title: string): Promise<void> {
    try {
      await this.renameThread(threadId, title);
    } catch (e) {
      console.error('[acp] failed to rename Amp thread', e);
    }
  }

  async cancel(params: CancelNotification): Promise<void> {
    const s = this.sessions.get(params.sessionId);
    if (!s) return;
    this.cancelSessionTurns(s, true);
  }

  close(): void {
    void this.transport.closeAll?.();
    this.hiddenInstructionsStore.closeAll();
  }

  /** Bounded so a slow or hung disk or Amp process cannot block process exit. */
  shutdown(timeoutMs = 3000): Promise<void> {
    this.shutdownPromise ??= new Promise<void>((resolve) => {
      for (const session of this.sessions.values()) this.cancelSessionTurns(session);
      const timer = setTimeout(() => {
        console.error('[acp] timed out stopping Amp processes and dropping unused sessions');
        resolve();
      }, timeoutMs);
      void Promise.all([
        this.transport.closeAll?.(),
        ...[...this.unusedSessions].map((id) => this.dropIfUnused(id)),
      ]).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.shutdownPromise;
  }

  /**
   * A persistent CLI process keeps the options it was started with. Close it
   * when an option changes so the next prompt starts a fresh process with the
   * new settings while continuing the same durable Amp thread.
   */
  private resetCliProcessForConfigChange(sessionId: string, s: SessionState): void {
    if (this.transport.name !== 'cli' || !s.processStarted) return;
    if (s.active && !s.active.controller.signal.aborted) {
      throw new Error('Session configuration cannot change while a prompt is active');
    }
    this.transport.closeSession?.(sessionId);
    s.processStarted = false;
    s.steerNextPrompt = false;
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    if (typeof params.value !== 'string') {
      throw new Error(`Unsupported value for ${params.configId}`);
    }
    if (params.configId === CONFIG_SPACE) return this.setSpace(params.sessionId, s, params.value);

    const next = {
      executor: s.executor,
      mode: s.mode,
      model: s.model,
      agentMode: s.agentMode,
      effort: s.effort,
      speed: s.speed,
    };
    switch (params.configId) {
      case CONFIG_EXECUTOR:
        if (!isExecutor(params.value)) {
          throw new Error(`Unsupported execution environment: ${params.value}`);
        }
        next.executor = params.value;
        break;
      case CONFIG_PERMISSION:
        if (!isPermissionMode(params.value)) {
          throw new Error(`Unsupported permission mode: ${params.value}`);
        }
        next.mode = params.value;
        break;
      case CONFIG_AMP_MODEL: {
        // Provider/model ids use --model even when discovery is unavailable;
        // plugin agent keys use --mode. Other values pass through as agents —
        // Amp is the authority and rejects unknown values when the prompt
        // runs. Discovery can lag Amp, so an id installed after the last
        // discovery remains valid here.
        const value = params.value.trim();
        if (!value) {
          throw new Error('Model must be a non-empty string');
        }
        if (value === MODEL_DEFAULT_VALUE) {
          next.model = undefined;
          next.agentMode = undefined;
        } else if (value.includes('/') || s.models.some((model) => model.modelId === value)) {
          next.model = value;
          next.agentMode = undefined;
        } else {
          next.agentMode = value;
          next.model = undefined;
        }
        break;
      }
      case CONFIG_REASONING_EFFORT:
        if (!isReasoningEffort(params.value) || supportedEffort({ model: next.model, models: s.models }, params.value) !== params.value) {
          throw RequestError.invalidParams(undefined, `Unsupported reasoning effort for this model: ${params.value}`);
        }
        next.effort = params.value;
        break;
      case CONFIG_SPEED:
        if (!isThreadSpeed(params.value)) {
          throw RequestError.invalidParams(undefined, `Unsupported speed: ${params.value}`);
        }
        next.speed = params.value;
        break;
      default:
        throw new Error(`Unsupported config option: ${params.configId}`);
    }
    next.effort = supportedEffort({ model: next.model, models: s.models }, next.effort);

    // Amp pins the model, effort, and the model an agent mode routes to when it
    // creates the thread. `threads continue` rejects --model and --effort and
    // keeps the thread's model even when --mode changes, so reject selection
    // changes once creation starts — including while the first turn is still
    // running, before Amp reports the thread ID. A cancelled turn left the
    // thread uncreated, so its options may change again.
    const creatingThread = s.active !== null && !s.active.controller.signal.aborted;
    if ((s.threadId || creatingThread) && (
      next.model !== s.model
      || next.agentMode !== s.agentMode
      || next.effort !== s.effort
      || next.speed !== s.speed
    )) {
      throw RequestError.invalidParams(undefined, 'Amp fixes the model, reasoning effort, agent mode, and speed when it creates the thread. Start a new session to change them.');
    }

    const changed = next.executor !== s.executor
      || next.mode !== s.mode
      || next.model !== s.model
      || next.agentMode !== s.agentMode
      || next.effort !== s.effort
      || next.speed !== s.speed;
    if (changed) this.resetCliProcessForConfigChange(params.sessionId, s);
    Object.assign(s, next);

    await this.persistSessionQuiet(params.sessionId, s);

    const configOptions = buildSessionConfigOptions(s, await this.spaceChoices(params.sessionId, s));
    try {
      await this.client.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        },
      });
    } catch (e) {
      console.error('[acp] failed to send config_option_update', e);
    }

    return { configOptions };
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw new Error('Session not found');
    if (!isPermissionMode(params.modeId)) {
      throw new Error(`Unsupported mode: ${params.modeId}`);
    }
    if (s.mode !== params.modeId) {
      this.resetCliProcessForConfigChange(params.sessionId, s);
      s.mode = params.modeId;
    }
    await this.persistSessionQuiet(params.sessionId, s);
    return {};
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (method) {
      case NATIVE_METADATA_METHOD:
        return this.nativeMetadata(params);
      case SET_ARCHIVED_METHOD:
        return this.updateArchivedState(params);
      case STEER_METHOD: {
        const response = await this.steer(this.parseSteer(params));
        return { ...response };
      }
      default:
        throw RequestError.methodNotFound(method);
    }
  }

  private parseSteer(params: Record<string, unknown> | null | undefined): SteerRequest {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw RequestError.invalidParams(undefined, 'params must be an object');
    }
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0) {
      throw RequestError.invalidParams(undefined, 'sessionId must be a non-empty string');
    }
    if (typeof params.steerId !== 'string' || params.steerId.length === 0) {
      throw RequestError.invalidParams(undefined, 'steerId must be a non-empty string');
    }
    if (!Array.isArray(params.prompt) || params.prompt.length === 0) {
      throw RequestError.invalidParams(undefined, 'prompt must be a non-empty array');
    }
    for (const chunk of params.prompt) {
      if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) {
        throw RequestError.invalidParams(undefined, 'prompt entries must be objects');
      }
      const block = chunk as Record<string, unknown>;
      switch (block.type) {
        case 'text':
          if (typeof block.text !== 'string') {
            throw RequestError.invalidParams(undefined, 'text prompt entries require a text string');
          }
          break;
        case 'resource_link':
          if (typeof block.uri !== 'string') {
            throw RequestError.invalidParams(undefined, 'resource_link prompt entries require a uri string');
          }
          break;
        case 'resource': {
          const resource = block.resource;
          if (
            !resource
            || typeof resource !== 'object'
            || Array.isArray(resource)
            || typeof (resource as Record<string, unknown>).uri !== 'string'
            || typeof (resource as Record<string, unknown>).text !== 'string'
          ) {
            throw RequestError.invalidParams(undefined, 'resource prompt entries require uri and text strings');
          }
          break;
        }
        case 'image':
          if (
            typeof block.mimeType !== 'string'
            || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(block.mimeType)
            || typeof block.data !== 'string'
            || block.data.trim() === ''
          ) {
            throw RequestError.invalidParams(undefined, 'image prompt entries require a supported mimeType and non-empty base64 data');
          }
          break;
        default:
          throw RequestError.invalidParams(undefined, `Unsupported prompt block type: ${String(block.type)}`);
      }
    }
    return {
      sessionId: params.sessionId,
      steerId: params.steerId,
      prompt: params.prompt as PromptRequest['prompt'],
    };
  }

  private async nativeMetadata(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof params.sessionId !== 'string') {
      throw RequestError.invalidParams(undefined, 'sessionId must be a string');
    }
    const activeThreadId = this.sessions.get(params.sessionId)?.threadId ?? null;
    const persisted = activeThreadId ? null : await this.findMapping(params.sessionId);
    return {
      version: 1,
      sessionId: params.sessionId,
      ampThreadId: activeThreadId ?? persisted?.threadId ?? null,
    };
  }

  private async updateArchivedState(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof params.sessionId !== 'string') {
      throw RequestError.invalidParams(undefined, 'sessionId must be a string');
    }
    if (!isAmpThreadId(params.threadId)) {
      throw RequestError.invalidParams(undefined, 'threadId must be a durable Amp T-... thread ID');
    }
    if (typeof params.archived !== 'boolean') {
      throw RequestError.invalidParams(undefined, 'archived must be a boolean');
    }

    const active = this.sessions.get(params.sessionId);
    const persisted = await this.threadStore.load(params.sessionId);
    const mappedThreadId = active?.threadId ?? persisted?.threadId ?? null;
    if (!mappedThreadId) {
      throw RequestError.invalidParams(
        undefined,
        `No durable Amp thread mapping for ACP session ${params.sessionId}`,
      );
    }
    if (mappedThreadId !== params.threadId) {
      throw RequestError.invalidParams(
        undefined,
        `Amp thread ${params.threadId} does not match ACP session ${params.sessionId}`,
      );
    }

    await this.setThreadArchived(params.threadId, params.archived);
    await this.recordArchived(params.sessionId, active, persisted, params.archived);
    return { version: 1, threadId: params.threadId, archived: params.archived };
  }

}

function normalizeTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_TITLE_LENGTH).trim();
}

const MAX_ERROR_DETAIL_LENGTH = 2_000;

function errorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = raw.replace(/\x1B\[[0-9;]*m/g, '').trim();
  return clean.length > MAX_ERROR_DETAIL_LENGTH
    ? `${clean.slice(0, MAX_ERROR_DETAIL_LENGTH)}...`
    : clean;
}

const THREAD_CREATE_REJECTED = /Failed to create\b[^\n]*\bthread\b[^\n]*\b400\b/;

/**
 * Amp lists models its server may refuse when it creates the thread, and the
 * raw 400 never names the model. Name it so users know what to change.
 */
function withModelRejectionHint(detail: string, model: string | undefined): string {
  if (!model || !THREAD_CREATE_REJECTED.test(detail)) return detail;
  return `Amp rejected the model "${model}". Choose another model.\n${detail}`;
}

export function isAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('invalid or missing api key') ||
    lower.includes("run 'amp login'") ||
    lower.includes('authentication') ||
    lower.includes('unauthorized') ||
    lower.includes('no api key found') ||
    (lower.includes('api key') && lower.includes('login flow')) ||
    (lower.includes('api key') && (lower.includes('missing') || lower.includes('invalid')));
}

export function getTerminalAuthCommand(
  argv1: string | undefined = process.argv[1],
  execPath: string = process.execPath,
): string {
  const resolvedArgv1 = argv1 ? path.resolve(argv1) : '';
  if (!resolvedArgv1 || resolvedArgv1.startsWith('/$bunfs/')) {
    return execPath;
  }
  return resolvedArgv1;
}
