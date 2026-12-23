# Integrating Amp Orbs with T3 Code

**Status:** Design exploration (branch `design/orbs-t3`, based on `upstream/main` `405a6a4`)
**Date:** 2026-12-23

## Executive Summary: Can an Orb Call T3's `delegate_task`?

**No — and it should not.** Today it is blocked at four independent layers (adapter config stripping, loopback/stdio transport, missing network reachability, and T3's `requireThreadScope` auth gate). Even if bridged over a tunnel, calling a local Mac T3 server from a cloud orb creates a split-brain workspace, breaks orb autonomy when the laptop sleeps, and duplicates Amp's own native subagents and Agent-to-Agent delegation. **The right direction is one-way: T3 orchestrates (`T3 → amp-acp → Orb`), and Orbs act as isolated remote execution environments.**

---

## Architecture Overview

```text
  RECOMMENDED (one-way, already works today, needs hardening)
  ===========================================================

  +------------------------------------------------------+
  | Mac / Linked T3 Host (T3 Code 0.1.17)                |
  |  - Multi-provider orchestrator (Claude, Codex,       |
  |    Cursor, OpenCode, Amp local, Amp Orb)             |
  |  - Local git worktrees & SQLite thread state         |
  |  - HTTP /mcp on 127.0.0.1:<port> (per-thread token)  |
  +-------------------------+----------------------------+
                            | ACP (stdio)
                            v
  +------------------------------------------------------+
  | amp-acp (local stdio adapter)                        |
  |  - Maps T3 session (S-...) <-> Amp thread (T-...)    |
  |  - Local mode: passes --mcp-config (t3-code bridge)  |
  |  - Orb mode:   strips local MCP & permissions        |
  +----------+-----------------------------+-------------+
             | Local CLI                   | Orb: CLI (-ox) / SDK / API v2
             v                             v
  +--------------------+       +---------------------------------------+
  | Local Amp CLI      |       | Amp Cloud (ampcode.com)               |
  |  - Same worktree   |       |  - Thread actor (T-...)               |
  |  - Has t3-code MCP |       |  - Remote MCP definitions & Secrets   |
  |  - Can delegate    |       |  - Orb VM (isolated git clone,        |
  +--------------------+       |    warmed .agents/setup snapshot)     |
                               |  - Native Task subagents & A2A        |
                               +---------------------------------------+
                                           X
                                           | BLOCKED:
                                           | 1. amp-acp drops mcpConfig in orb mode
                                           | 2. t3-code MCP is stdio -> 127.0.0.1
                                           | 3. Orb cannot reach Mac localhost/LAN
                                           | 4. T3 OAuth outside clients lack
                                           |    scope.thread -> delegate_task denied
                                           v
                                  [T3 delegate_task]
```

---

## 1. Feature Map

Everything below is **verified** against code, CLI output (`amp 0.0.1798027261-ge3be1b`), live T3 Code `0.1.17` MCP schemas, T3 Code server source (clone `affe0cd`, 2026-11-27), and Amp documentation unless explicitly marked **Assumed**.

### Amp Ecosystem

| Feature | Orchestrator | Where code runs | Where files live | Where thread lives | Verified source |
|---|---|---|---|---|---|
| **Orbs** | Amp thread actor (triggered via web, CLI `-ox`, SDK, API, or `amp-acp`) | Cloud VM (`a1.tiny`–`a1.3xlarge`, 60 GB disk) or self-hosted via `amp orb provider`. Agent loop & inference on Amp servers; tools in the orb | Fresh clone of Amp Project repo(s) + `.agents/setup` snapshot inside the orb. Synced to Mac only via git push or `amp sync [--apply]` | `ampcode.com` (`T-...`) | `https://ampcode.com/docs/orbs`, `https://ampcode.com/docs/orbs/sizes-and-costs`, `https://ampcode.com/docs/orbs/self-hosted` |
| **Boxes** | Amp runner on the Box; deployed from an orb or Linux x64 runner (`amp boxes deploy`) | Always-on Ubuntu 24.04 VM (from $18/mo; 1 box hosts many apps/threads) | Persistent 20 GB disk on the box (artifacts + optional git source) | `ampcode.com` (`T-...`), executed by the box's Amp runner | `https://ampcode.com/docs/boxes`, `amp --help` |
| **Amp Subagents (`Task`, `Read Thread`)** | Parent Amp thread | Same executor as parent (local or same orb) | Same workspace as parent | Nested inside parent Amp thread | `https://ampcode.com/docs/models-and-subagents` |
| **Agent to Agent (A2A)** | Calling Amp thread | New orb, another Amp project, or an Amp runner | Separate workspace per thread; explicit file transfer only | Separate `T-...` thread on `ampcode.com` (`createdByThreadID`) | `https://ampcode.com/docs/orbs/agent-to-agent`, `https://ampcode.com/api/external` |
| **Amp Handoff** | **Removed (May 2026)** | N/A — replaced by automatic compaction at 90% context + thread references | N/A | N/A | `https://ampcode.com/news/neo` |
| **Runners (`amp --no-tui`) & Orb Network Routing (`amp net`)** | `ampcode.com` / CLI `--executor runner:<id>` | User's machine (Mac/Linux) serving directories (`--discover-dirs`, supports git worktrees) | Local directories on the runner machine | `ampcode.com` (`T-...`), executed locally by runner | `https://ampcode.com/docs/cli/runners`, `amp --help` |
| **Sharing, Multiplayer & Spaces** | Owner / Space contributors on `ampcode.com` | Orb or shared runner (multiplayer: 7-day TTL, billed to thread owner) | Inside the orb or shared runner | `ampcode.com` (`T-...`; Space is itself a thread) | `https://ampcode.com/docs/collaborate/multiplayer`, `https://ampcode.com/docs/spaces` |
| **Puck & Puck MCP** | Puck on `ampcode.com` (callable externally via `https://ampcode.com/mcp`) | Amp cloud (spawns/steers Amp threads & orbs) | Each spawned thread's orb/runner | `ampcode.com` | `https://ampcode.com/docs/puck` |

### T3 Code (`0.1.17` installed; server source verified at `affe0cd`)

| Feature | Orchestrator | Where code runs | Where files live | Where thread lives | Verified source |
|---|---|---|---|---|---|
| **`delegate_task`** | T3 Code server (`OrchestratorMcpService.delegateTask`) | Local T3 host (any enabled provider, incl. `acpRegistry_amp` with `execution-environment: local \| orb`) or a linked peer T3 host (`target.environmentId`) | `shared` (parent checkout) or `worktree` (new git worktree from parent commit on T3 host) | T3 SQLite projection store on T3 host (parent tracks child task & wakes on finish) | `OrchestratorMcpService.ts:2926-3070`, live `orchestrator_capabilities` |
| **`t3_thread_launch` / `create_threads`** | T3 Code server | Local or linked T3 host | `root`, `worktree`, or `existing_worktree` on T3 host | Top-level thread in T3 SQLite store | `mcp/toolkits/project/tools.ts:131-194` |
| **Worktrees** | T3 Code server (`GitVcsDriver`) | Local T3 host | `~/.t3/worktrees/<repo>/<branch>-<hash>` | Bound to T3 thread (`thread.worktreePath`) | `OrchestratorMcpService.ts:2991-3042` |
| **Environment links (`t3_environment_link`)** | Local T3 server forwarding to peer T3 server's `/mcp` via OAuth (`PeerLinks`, `RemoteDelegation`) | Peer T3 host (e.g. Louis's linked `ubuntu` host) | Peer T3 host's project/worktree | Child thread on peer T3; parent T3 keeps a follower task | `peer/PeerLinks.ts:94-180`, `peer/RemoteDelegation.ts:85-140`, live `t3_environment_links` |
| **`t3_thread_handoff`** | T3 Code server | Destination T3 environment (`environmentId`) | Transfers current thread + code/edits to destination T3 | Moves thread to target T3 environment | Live `0.1.17` `t3_thread_handoff` MCP schema |
| **MCP `t3-code`** | T3 Code HTTP server (`McpHttpServer`) | Bound to `127.0.0.1:<port>/mcp` (optionally exposed via Tailscale Serve / T3 Connect managed tunnel). Injected to ACP agents as stdio bridge (`acp-mcp-bridge`) with per-thread 32-byte Bearer token | N/A | Scopes each call to `scope.thread` (internal agent) or `scope.client` (external OAuth client) | `McpSessionRegistry.ts:86-166`, `McpHttpServer.ts:359-430`, `provider-acp/src/server/adapter.ts:1188-1248` |

### `amp-acp` (`upstream/main` `405a6a4` + fork branches)

| Feature | Behavior | Verified source |
|---|---|---|
| **Execution Environment (`local` \| `orb`)** | ACP session config option (`AMP_ACP_DEFAULT_EXECUTOR=orb`). Text-only orbs default to `@ampcode/sdk`; explicit models, images (`--orb-execute --attach`), or compiled binaries near `node_modules/@ampcode/cli` fall back to CLI | `src/server.ts:326-344, 578`, `src/amp-transport.ts:200-269, 417-430` |
| **`AMP_ACP_ORB_PROJECT`** | Overrides git-remote project inference (`--project` in CLI/SDK or `project` in API) | `src/server.ts:1107-1110`, `src/amp-transport.ts:251-254`, `src/amp-api.ts:200-209` |
| **`AMP_ACP_API_TOKEN_FILE`** | Routes orb turns + `session/load` history through `https://ampcode.com/api/v2` using a PAT (needed on Amp Boxes where local CLI credential is box-scoped). Currently polls every 2s, rejects images, and does not call Amp's new `POST /threads/{id}/interrupt` | `src/amp-api.ts:52-267`, `README.md:184-201` |
| **`AMP_ACP_LIVE_FOLLOW=1` (ACP v2 only)** | Polls `amp threads list` every 4s and exports changed threads to emit out-of-turn `session/update`s (schedules, GitHub, ampcode.com). Quotes external user prompts as agent text | `src/live-follow.ts:1-263`, `src/acp-v2.ts:111, 203-219` |
| **Unmerged fork branches** | `native-thread-lifecycle` (archive/unarchive/retitle), `acp-v2-bridge-conformance`, `thread-sharing` (private, visibility config), PR #128 (`drop-empty-sessions`), and `shared-threads` (open/replay shared Amp threads & Spaces, `/sync`, T3 thread groups, `AMP_ACP_DEFAULT_SPACE`, continue own Space threads on their orb) | `git log upstream/main..origin/<branch>`, T3 thread `mcp:75335f14-ab2d-48aa-9cd5-5799af560fe9` |

---

## 2. Deep Dive: Orb → T3 `delegate_task`

### Why It Cannot Work Today (4 Verified Blockers)

1. **`amp-acp` intentionally strips local MCP servers in Orb mode.**
   In `src/server.ts:1107-1118`, `options.mcpConfig` (which holds T3's `t3-code` stdio bridge and user MCP servers) and `options.dangerouslyAllowAll` are only attached in the `else` (`local`) branch. An orb never receives T3's MCP config.
2. **Transport and network mismatch.**
   T3 injects `t3-code` into ACP agents as a local stdio subprocess (`acp-mcp-bridge`) speaking HTTP to `http://127.0.0.1:<port>/mcp` (`provider-acp/src/server/adapter.ts:1200-1215`, `McpSessionRegistry.ts:113-115`). An orb is a remote cloud VM without T3's binary or access to the Mac's loopback interface. Even Amp's Orb Network Routing (`amp --no-tui --share-network`) explicitly blocks access to the host and LAN: *"The runner connects orbs only to public internet addresses, so they can't reach the runner's own computer or other devices on its local network"* (`https://ampcode.com/docs/cli/runners`).
3. **Authentication & `requireThreadScope` block `delegate_task` for outside MCP clients.**
   T3's `/mcp` *does* support external MCP clients over HTTPS (via Tailscale Serve or T3 Connect managed tunnel + MCP OAuth in `auth/McpOAuth.ts`), and Amp supports Remote MCP definitions with OAuth or Amp Workload Identity JWTs (`https://ampcode.com/docs/customize/mcp`). **However**, any client authenticating through T3's OAuth path gets `scope.thread === undefined` (`McpInvocationContext.ts:154-155`). T3 marks `delegate_task`, `task_status`, `task_cancel`, `request_secret`, `create_threads`, `worktree`, `preview`, and `device` with `hiddenFromOutsideClients` (`mcp/toolkits/orchestrator/tools.ts:101, 116, 129`) and rejects direct calls with `thread_credential_required` (`McpInvocationContext.ts:309-320`, `OrchestratorMcpService.ts:2933, 2943`).
   - *Nuance:* An outside OAuth client on T3 **can** call `t3_thread_launch`, `t3_thread_read`, `t3_thread_send`, and `t3_thread_wait` (`mcp/toolkits/project/tools.ts:131-194`). That launches an independent top-level T3 thread — not a delegated child with parent-child wake or inherited worktree.
4. **Even forwarding T3's internal per-thread Bearer token is a bad idea.**
   T3's internal thread token (`McpSessionRegistry.ts:122-166`) is a 24h high-privilege credential scoped to local provider subprocesses. Injecting it + a public tunnel URL into an orb would expose Mac-level T3 control to a cloud VM (and to collaborators if multiplayer is enabled), still fail whenever the Mac sleeps, and still leave the child on the wrong filesystem.

### Where Would the Child Run and Where Would Its Files Go?

A child spawned by T3's `delegate_task` runs on **Louis's Mac** (or his linked `ubuntu` T3 peer), inside a local T3 worktree or project checkout. It has **zero visibility** into the orb's filesystem, uncommitted edits, unpushed commits, running services, or warmed build caches (e.g., `voize-core`'s 32 GB `a1.xxlarge` Gradle snapshot in `/Users/louis/Developer/voize-core/.agents/setup`). Every handoff between parent orb and child T3 agent would require pushing/pulling git branches or manually transferring patches.

### Verdict: Does It Make Sense?

- **Orb → T3 `delegate_task`: No.** Inside an orb, Amp already provides `Task` subagents (shared orb workspace) and **Agent to Agent** (other orbs, projects, or runners, with explicit file transfer). Calling back to a Mac-hosted T3 server inverts the trust and availability model.
- **T3 → `amp-acp` → Orb: Yes.** T3 is the cross-provider hub on Louis's Mac (Claude, Codex, Cursor/Grok, OpenCode, Amp local, Amp Orb, linked `ubuntu`). Treating Orbs as remote execution targets launched and supervised from T3 fits both architectures cleanly.

---

## 3. Collision Analysis (Concrete Failure Modes)

### 3.1 Workspace & Unpushed Commits
- **What happens:** T3 creates a local worktree (e.g. `~/.t3/worktrees/voize-core/my-branch-xxx`) or `delegate_task(isolation: "worktree")` branches from the parent's local `HEAD` (`OrchestratorMcpService.ts:3000-3041`). When that thread uses `Amp (Orb)`, `amp-acp` only uses `cwd` to infer the Amp project from `git remote get-url origin` (`src/amp-api.ts:147, 200`). The orb clones from the remote repository's default branch.
- **Concrete failure:** A Claude thread in T3 makes 3 local commits on a worktree, then calls `delegate_task` targeting `Amp (Orb)` to run `voize-core`'s heavy Gradle integration suite (`a1.xxlarge`, `.agents/setup`). The orb silently starts from remote `master`, never sees the 3 commits, and tests the wrong code. Conversely, fixes written inside the orb never appear in T3's diff viewer until pushed to git or pulled with `amp sync --apply <T-id>`.

### 3.2 Thread Ownership (`T3 ThreadId` ↔ `S-...` ↔ `T-...`)
- **Two sources of truth:** T3 stores its own transcript in SQLite; `amp-acp` maps `S-... → T-...` in `$XDG_STATE_HOME/amp-acp/sessions` (`src/thread-mapping-store.ts`); Amp stores the canonical thread on `ampcode.com`.
- **External activity invisible in ACP v1:** If Louis prompts the same orb from his iPhone or `ampcode.com`, or a schedule/GitHub trigger/multiplayer teammate posts to it, ACP v1 (T3's default) never sees those turns. Only ACP v2 + `AMP_ACP_LIVE_FOLLOW=1` (`src/live-follow.ts`) polls them every 4s, and rewrites outside user messages as quoted agent text.
- **Orbs started outside T3:** Not visible in T3 unless explicitly imported (the `shared-threads` branch in `mcp:75335f14-ab2d-48aa-9cd5-5799af560fe9` addresses this for shared threads and Spaces).
- **Delete vs. Archive:** T3 deleting an ACP session deletes only `amp-acp`'s mapping (`src/server.ts:926-939`); the Amp thread & sleeping orb remain on `ampcode.com` unless archived via `amp-acp/thread/set-archived` (`src/server.ts:1440-1469`).

### 3.3 Status, Notifications, Cancellation, Steering & Prompt Pollution
- **No steering in Orbs:** `_amp/session/steer` returns `failed` (`src/server.ts:1053-1055`), and `AMP_ACP_CANCEL_MODE=steer` is disabled for orbs (`src/server.ts:953-955`).
- **Silent runaway on cancel:**
  - Over the Amp Public API (`src/amp-api.ts`), `session/cancel` aborts polling only — the orb keeps running (`README.md:197`). **New verified finding:** Amp's External API *now* exposes `POST /api/v2/threads/{threadID}/interrupt` (`https://ampcode.com/api/external`), which stops a running orb turn (`204`), plus SSE streaming (`GET /api/v2/threads/{threadID}/events`) and approval replies (`POST /api/v2/threads/{threadID}/approvals/{toolCallID}`). `amp-acp` does not use any of these three endpoints yet.
  - Over CLI/SDK (`runOneShot`, `src/amp-transport.ts:444`), `SIGTERM` kills the local `amp -ox` process; **Assumed:** this stops local streaming but may not reliably interrupt the remote orb turn (worth verifying once if Louis wants CLI cancel parity).
- **Hidden approvals:** When an orb hits an `Ask First` remote MCP tool or an unapproved `.amp/settings.json` MCP server, the thread enters `awaiting_approval` on `ampcode.com`. In ACP v1, T3 receives no interactive approval prompt and appears stuck until Louis approves on `ampcode.com`.
- **Prompt & title pollution:** T3 prepends `<t3_code_orchestration_instructions>` to prompts. In an orb, those instructions tell Amp about `delegate_task`, `t3_thread_*`, `preview_*`, and `t3_background_wait` — tools that **do not exist** in the orb. They also caused Amp to title new Space threads `"T3 Code instructions"` until `shared-threads` added `--title` (`commit 1390e9d`).

### 3.4 MCP, Skills, Permissions & Config Options
- **Silent config drop:** T3's configured MCP servers (`linear-server`, `notion`, `grafana`, `incident-io`, `slack`, `gmail`, `chrome-devtools`, `posthog-pgw`, `t3-code`), local `~/.claude/skills`, and T3's `runtimeMode` / `Permissions` (`default` vs `bypass`) have **no effect** in an orb (`src/server.ts:1107-1118`). Orbs use `.amp/settings.json`, repo-committed skills, Remote MCP definitions on `ampcode.com`, and Amp project permissions.
- **Missing orb controls in ACP:** `amp-acp` does not expose `--orb-size` (critical for `voize-core`, where `< a1.xxlarge` skips Gradle warm-up in `.agents/setup:24-28`) or `--orb-provider` as ACP config options (`src/amp-transport.ts:251-254`).
- **Model/effort lock:** Amp locks model & effort at thread creation (`src/server.ts:1305`), while T3 allows changing model options in some UI flows.

### 3.5 Git: Branches, Pushes & PRs
- T3's diff viewer, `t3_worktree_status`, and automatic PR linking assume edits happen in the local T3 worktree and the agent calls `link_pull_request`.
- An orb creates/pushes branches directly to GitHub/GitLab with Amp's git credentials. Editing the same branch both locally in T3 and in the orb causes divergent history. PRs/MRs opened by Amp's `/ship` inside an orb are not automatically linked or watched in T3.

### 3.6 Cost, Concurrency & Secrets
- **Cost:** Local T3 runs pay only for model tokens. Orbs add per-minute compute (`a1.medium` $0.33/h; `voize-core` `a1.xxlarge` $1.32/h; sleeping orbs are $0) (`https://ampcode.com/docs/orbs/sizes-and-costs`).
- **Concurrency:** T3 has no hard global subagent slot cap in `OrchestratorMcpService` (only `maxBatchThreads: 20` for `create_threads`, `OrchestratorMcpService.ts:2922`) — local Mac RAM/CPU is the real bottleneck (running multiple `voize-core` Gradle builds locally OOMs/thrashes a Mac). Orbs scale horizontally per thread, bounded by Amp plan limits and budget.
- **Secrets:** T3's `request_secret` and stored MCP env secrets stay on the Mac. Orbs use Amp Secrets (`amp secrets`) and OIDC `${amp:id-token}` / Workload Identity. In multiplayer threads, all workspace contributors can access the orb's secrets (`https://ampcode.com/docs/collaborate/multiplayer`).

### 3.7 Collaborative Space UX (Author Attribution & Bubble Alignment)
- **Observed problem:** In an Amp Space opened inside T3 Code, human messages sent from Amp (`ampcode.com` / desktop) appear left-aligned as a quoted agent message under `Sent to Amp outside this app`, hiding **who** wrote them (whereas `ampcode.com` aligns all humans on the right and the agent on the left).
- **Short term (`amp-acp`, work in progress):** Display the real author name (e.g., `Louis (depuis Amp)`, `Robert`) instead of `Sent to Amp outside this app`, using `author.userId` exposed by the Rivet `space_chat` WebSocket (+ reactions if exposed).
- **Medium term (upstream T3 Code):** Propose rendering out-of-turn ACP v2 `user_message_chunk` notifications as right-aligned human bubbles with an author badge, restoring the clear "humans on the right / agent on the left" split.

---

## 4. Design Options

| Option | Core idea | Changes in `amp-acp` | Changes in T3 Code | Changes in Amp | Verdict |
|---|---|---|---|---|---|
| **A. Hardened One-Way (`T3 → amp-acp → Orb`)** | T3 orchestrates; Orbs are clean remote executors. Fix cancel, SSE, orb size, git-sync & prompt friction | **Medium (upstreamable):** (1) Wire `POST /threads/{id}/interrupt` + SSE `GET /threads/{id}/events` in `src/amp-api.ts`; (2) expose `--orb-size` config option; (3) warn on dirty/unpushed local `HEAD` at orb start; (4) emit `https://ampcode.com/threads/T-...` link on init; (5) optional `/sync-orb` command running `amp sync --apply <T-id>` into T3's worktree | **Small (optional):** Omit `<t3_code_orchestration_instructions>` (or mark no-MCP) when ACP session uses `execution-environment=orb` | None | **Recommended core** |
| **B. MCP Federation (`T3 → Puck MCP` + optional `Orb → T3 Connect`)** | Add `https://ampcode.com/mcp` (Puck) to T3's MCP servers so any T3 agent (Claude/Codex/Gemini) can launch/steer/list orbs. Optionally expose T3 `/mcp` over T3 Connect + Amp Remote MCP OAuth for `t3_thread_launch` | None | Config only (`t3_mcp_server_update` for Puck; T3 Connect + OAuth if reverse launch ever needed) | None (uses existing Puck MCP & Remote MCP) | **Recommended complement** (Puck half only; skip reverse tunnel unless Mac-only tools are required) |
| **C. Amp-Native Orchestration (`Runner` / Self-Hosted Orbs)** | Run `amp --no-tui --discover-dirs` on Mac/`ubuntu` and orchestrate orbs + local machines from `ampcode.com` / Spaces / A2A; use T3 only for non-Amp providers | None (keep `shared-threads` for visibility) | None | None | **Not recommended** if Louis wants one unified cockpit in T3 |
| **D. True `Orb → T3 delegate_task` Bridge** | Verify Amp Workload Identity JWTs in T3 `McpHttpServer`, map `T-...` back to parent T3 `ThreadId` (`scope.thread`), expose T3 over T3 Connect, sync git/files bidirectionally | Publish `T-...` mapping before tool calls; pass remote context | **Large:** New Workload Identity auth path in `McpHttpServer`, remote-workspace semantics in `delegate_task`, bidirectional sync | Remote MCP config per project | **Not recommended:** high security/complexity cost, breaks when Mac sleeps, duplicates Amp A2A |

### Recommendation

**Adopt Option A + the Puck MCP half of Option B:**
1. Keep orchestration **strictly one-way** (`T3 → Orb`). Never expose `delegate_task` to orbs.
2. Harden `T3 → amp-acp → Orb` with small, high-leverage improvements in `amp-acp`:
   - Real turn cancellation (`POST /api/v2/threads/{id}/interrupt`) and SSE streaming (`GET /api/v2/threads/{id}/events`) in `src/amp-api.ts` (and verify whether CLI `amp -ox` cancel needs an explicit interrupt call too).
   - Expose `--orb-size` in ACP config options so `voize-core` threads can explicitly pick `a1.xxlarge` (or `a1.small` for lightweight research).
   - Guard against the #1 footgun: when starting a new Orb session from a local git worktree with uncommitted edits or unpushed commits, emit a clear ACP notice naming the unpushed branch/commits and offer `/sync-orb` (`amp sync --apply <T-id>`) to pull orb edits back into the T3 worktree.
   - Surface the `https://ampcode.com/threads/T-...` URL immediately when the thread starts so Terminal, Desktop/Chrome, Portals, and `awaiting_approval` dialogs are one click away.
3. Optionally register **Puck MCP** (`https://ampcode.com/mcp`) in T3 so Claude/Codex/Cursor threads can also spin up and check Amp orbs directly without creating an ACP Amp child thread first.

---

## 5. Open Questions for Louis

1. **Single cockpit vs. hybrid:** Are you happy opening `ampcode.com` / Amp Desktop for Orb-specific UI (Terminal, Desktop Chrome, Portals, MCP approvals), or do you want `amp-acp` to surface approvals inside T3 too?
2. **`voize-core` primary workflow:** Do you mainly want (a) a Claude/Codex thread in T3 to delegate a heavy Gradle verify/fix on a pushed branch to an `a1.xxlarge` orb, or (b) to chat directly with an orb from T3 and pull its diff back into a local T3 worktree via `amp sync --apply`?
3. **Default Orb transport in `amp-acp`:** Should we standardize Orb turns on Amp's **Public API v2** (now that it has `POST /interrupt`, SSE `/events`, `/approvals`, and `/attachments/resumable`, and works identically on Mac, `ubuntu`, and Amp Boxes), or keep the CLI (`amp -ox`) as primary?
4. **Upstream scope:** Should the Option A improvements (`--orb-size`, API `interrupt`/SSE, unpushed-HEAD warning, thread URL) be proposed upstream to `tao12345666333/amp-acp`, or kept in your local T3 fork?
5. **Puck MCP / T3 Connect:** Do you want to try adding Puck (`https://ampcode.com/mcp`) to T3's MCP servers, and do you currently use T3 Connect tunnels at all?
