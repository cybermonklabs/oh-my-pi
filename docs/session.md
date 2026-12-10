# Session Storage and Entry Model

This document is the source of truth for how coding-agent sessions are represented, persisted, migrated, and reconstructed at runtime.

## Scope

Covers:

- Session JSONL format and versioning
- Entry taxonomy and tree semantics (`id`/`parentId` + leaf pointer)
- Migration/compatibility behavior when loading old or malformed files
- Context reconstruction (`buildSessionContext`)
- Persistence guarantees, failure behavior, truncation/blob externalization
- Storage abstractions (`FileSessionStorage`, `MemorySessionStorage`, the `SqlSessionStorage` schema) and related utilities

Does not cover `/tree` UI rendering behavior beyond semantics that affect session data.

## Implementation Files

- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts) — orchestration: tree/leaf, appends, persistence, blobs, lifecycle factories
- [`src/session/session-entries.ts`](../packages/coding-agent/src/session/session-entries.ts) — entry/header types, `SessionEntry` union, `CURRENT_SESSION_VERSION`
- [`src/session/session-migrations.ts`](../packages/coding-agent/src/session/session-migrations.ts) — version migrations
- [`src/session/session-loader.ts`](../packages/coding-agent/src/session/session-loader.ts) — file load + blob-ref resolution
- [`src/session/session-context.ts`](../packages/coding-agent/src/session/session-context.ts) — `buildSessionContext`
- [`src/session/session-persistence.ts`](../packages/coding-agent/src/session/session-persistence.ts) — truncation + image blob externalization
- [`src/session/session-paths.ts`](../packages/coding-agent/src/session/session-paths.ts) — on-disk layout, dir encoding, terminal breadcrumbs
- [`src/session/session-listing.ts`](../packages/coding-agent/src/session/session-listing.ts) — discovery (list/recent/resolve)
- [`src/session/session-index.ts`](../packages/coding-agent/src/session/session-index.ts) — indexed titles and idle recap journal in `history.db`
- [`src/session/exit-diagnostics.ts`](../packages/coding-agent/src/session/exit-diagnostics.ts) — pending tools and interrupted-turn diagnostics
- [`src/session/session-storage.ts`](../packages/coding-agent/src/session/session-storage.ts) — storage abstractions
- [`src/session/session-title-slot.ts`](../packages/coding-agent/src/session/session-title-slot.ts) — fixed-width current-title slot
- [`src/session/indexed-session-storage.ts`](../packages/coding-agent/src/session/indexed-session-storage.ts) — local index + ordered remote-backed storage adapter
- [`src/session/sql-session-storage.ts`](../packages/coding-agent/src/session/sql-session-storage.ts) — PostgreSQL/MySQL/SQLite storage: session rows plus appended parts
- [`src/session/messages.ts`](../packages/coding-agent/src/session/messages.ts) — custom-message transformers
- [`src/session/blob-store.ts`](../packages/coding-agent/src/session/blob-store.ts) — content-addressed blob store
- [`src/session/history-storage.ts`](../packages/coding-agent/src/session/history-storage.ts) — prompt history (separate subsystem)

## On-Disk Layout

Default file-session location:

```text
~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<sessionId>.jsonl
```

`<encoded-cwd>` is derived from the canonicalized cwd (so symlink aliases share a bucket): `-<relative>` for directories under home, `-tmp-<relative>` for directories under the temp root, and `--<encoded-absolute>--` for anything else, with path separators replaced by `-`.

On access, buckets written by the short-lived hashed scheme (`<scope>-<project-basename>-<sha256(canonical-cwd)>`, used in 17.2.5-17.2.8 and reverted in 17.2.9 by #7397) are migrated back into the path-encoded names best-effort, along with older `--<home-encoded>-*--` spellings of home-relative buckets.

Blob store location:

```text
~/.omp/agent/blobs/<sha256>
```

Terminal breadcrumb files are written under:

```text
~/.omp/agent/terminal-sessions/<terminal-id>
```

Breadcrumb content begins with cwd and session file path. Optional extra lines are `fresh` and `cwdstat <device> <inode>`. A fresh breadcrumb preserves an initially created, lazy session whose JSONL file does not exist yet, preventing `continueRecent()` from reopening the previous session. Explicit `newSession()` boundaries materialize their header before returning, except the lazy successor created by `drop` (`/delete`). The directory identity permits automatic re-rooting after a same-filesystem project rename; a missing cwd alone is not move evidence. Writes are synchronous, ordered, and best-effort.

## File Format

Session files are JSONL: one JSON object per line. Current files physically begin with a fixed-width, 256-byte `type: "title"` slot (including its newline), followed by the session header and then `SessionEntry` values. Legacy files may begin directly with the header. Loaders strip the physical slot and fold its current title/source into the logical header.

- The logical first entry is always the session header (`type: "session"`).
- Remaining logical entries are `SessionEntry` values.
- Ordinary appends extend the tree; branch navigation moves an in-memory pointer (`leafId`). Targeted rewrite/discard helpers can change existing records.

### Header (`SessionHeader`)

```json
{
	"type": "session",
	"version": 3,
	"id": "019c625b-b900-7000-8000-000000000001",
	"timestamp": "2026-02-16T10:20:30.000Z",
	"cwd": "/work/pi",
	"title": "optional session title",
	"titleSource": "auto",
	"additionalDirectories": ["/work/shared"],
	"previousSessionFiles": ["/old/location/session.jsonl"],
	"providerPromptCacheKey": "optional inherited cache identity",
	"taskPromptCacheKey": "optional local-only Task sibling family key",
	"parentSession": "optional lineage marker",
	"forkTrigger": "optional: what made this session from parentSession",
	"forkedAt": "optional (rewind/edit/retry): last entry kept, or null",
	"branchOf": "optional (rewind/edit/retry): session id it branches off"
}
```

Notes:

- New session ids are UUIDv7 strings; readers also accept older string ids.
- `additionalDirectories` records normalized, deduplicated workspace roots beyond `cwd`.
- `previousSessionFiles` records prior absolute locations after successful moves.
- `providerPromptCacheKey` carries an inherited provider prompt-cache identity for forks and branches.
- `taskPromptCacheKey` is a local-only Task sibling family key (`<parent cache key>:<agent name>`), omitted from shares and HTML exports.
   - The executor derives it once the child session exists, regardless of the child's initial model. An empty parent cache lineage derives nothing, so those children keep their own session identity.
   - Until a request uses it, the key lives in a session-scoped, non-persisted stash. The first primary request on a model that opts into `shared-prompt-cache` writes it to the header, so fork and reopen keep it.
   - Each request decides consumption against its own model: an explicit session key wins; otherwise the family key applies only on opted-in models.
   - The stash does not survive a fork, move, branch, new-session reset, or switch to a different session; a rolled-back move or switch restores it.
- `parentSession` is an opaque lineage string. Current code writes either a session id or a session path depending on flow (`fork`, `forkFrom`, `createBranchedSession`, or explicit `newSession({ parentSession })`). Treat it as metadata, not a typed foreign key.
- `forkTrigger` records what made the session from `parentSession`: `rewind`, `edit`, `retry` (automatic: going back in a conversation) or `fork`, `btw`, `tan`, `transfer`, `collab`, `task`, `linked` (deliberate). Sessions written before it was recorded have none. The `/resume` picker folds automatic forks into one row per conversation.
- `forkedAt` and `branchOf` are set on automatic forks only. `forkedAt` is the last entry kept (null when the fork went back to the start). `branchOf` is the session whose own turns the fork went back into: where it branches off in the conversation, which can be an ancestor of `parentSession` when the session it was made from had itself gone back past that point. A new fork finds it by walking up the `branchOf` chain, reading each session's header from the session directory, while the kept entry lies in that session's copied prefix; a header it cannot read ends the walk there. A lease move-off keeps all three fork fields.

- `titleSource` is `auto` or `user`; automatic renames cannot overwrite a user title.

### Entry Base (`SessionEntryBase`)

All non-header entries include:

```json
{
	"type": "...",
	"id": "8-char-id",
	"parentId": "previous-or-branch-parent",
	"timestamp": "2026-02-16T10:20:30.000Z"
}
```

`parentId` can be `null` for a root entry (first append, or after `resetLeaf()`). Generated entry ids are normally eight hexadecimal characters, with a full Snowflake id as the collision-exhaustion fallback; consumers must not assume a fixed width.

## Entry Taxonomy

`SessionEntry` is the union of:

- `message`
- `model_usage`
- `thinking_level_change`
- `model_change`
- `service_tier_change`
- `compaction`
- `branch_summary`
- `reset_boundary`
- `custom`
- `custom_message`
- `label`
- `title_change`
- `ttsr_injection`
- `credential_pin`
- `session_init`
- `mode_change`

### `message`

Stores an `AgentMessage` directly.

```json
{
	"type": "message",
	"id": "a1b2c3d4",
	"parentId": null,
	"timestamp": "2026-02-16T10:21:00.000Z",
	"message": {
		"role": "assistant",
		"api": "anthropic-messages",
		"provider": "anthropic",
		"model": "claude-sonnet-4-5",
		"content": [{ "type": "text", "text": "Done." }],
		"usage": {
			"input": 100,
			"output": 20,
			"cacheRead": 0,
			"cacheWrite": 0,
			"totalTokens": 120,
			"cost": {
				"input": 0,
				"output": 0,
				"cacheRead": 0,
				"cacheWrite": 0,
				"total": 0
			}
		},
		"stopReason": "stop",
		"timestamp": 1760000000000
	}
}
```

The persisted `message.role` discriminant is **camelCase**, not the snake_case used by
the LLM wire format or extension hook names. Ordinary conversation records use these
roles under `type: "message"`:

| Persisted `message.role` | Owner package | Notes                                                                             |
| ------------------------ | ------------- | --------------------------------------------------------------------------------- |
| `user`                   | pi-ai         | User/tool-feedback turn.                                                          |
| `developer`              | pi-ai         | Developer-role instruction turn.                                                  |
| `assistant`              | pi-ai         | Model turn; tool calls live in its `content` as `{ "type": "toolCall" }` blocks.  |
| `toolResult`             | pi-ai         | Result of one tool call — **not** `tool_result`. Carries `toolCallId`/`toolName`. |
| `bashExecution`          | coding-agent  | Standalone `!`-bash run.                                                          |
| `pythonExecution`        | coding-agent  | Standalone Python run.                                                            |
| `hookMessage`            | coding-agent  | Legacy hook-injected message, retained for migration; new code uses `custom`.     |
| `fileMention`            | coding-agent  | Inlined `@file` mention contents.                                                 |

Branch and compaction summary roles are synthesized from dedicated top-level entries
during session-context reconstruction. Extension messages sent through `pi.sendMessage`
likewise persist as `custom_message` entries and reconstruct as `custom`:

| Persisted entry type | Reconstructed role  |
| -------------------- | ------------------- |
| `branch_summary`     | `branchSummary`     |
| `compaction`         | `compactionSummary` |
| `custom_message`     | `custom`            |

Internal callers can append a `custom` message directly, so readers must discriminate on
`entry.type` rather than infer the persisted shape from the reconstructed role.

`toolCall` is a **content-block type inside an `assistant` message's `content` array**, not
a message role. An extension keying off `message.role` that matches snake_case constants
(`tool_result`, `tool_call`) or lowercases the role before comparing will silently skip
`toolResult` (and every other camelCase role) — no error is raised. Match the camelCase
values above verbatim. The base roles are `Message` in `packages/ai/src/types.ts`; the rest
are merged into `CustomAgentMessages` (`packages/agent/src/compaction/messages.ts`,
`packages/coding-agent/src/session/transcript/messages.ts`). Coding-agent re-exports the custom types and
converts them for provider context in `packages/coding-agent/src/session/messages.ts`.

An `assistant` message the session's own loop produced also carries `promptCacheModelKey`: the model its request went
out as, as the prompt cache keys it (a JSON array string of provider, model id, wire API and the endpoint as `fetch`
reaches it: scheme and host in lower case, no default port, no trailing slash). The session stamps it at `message_end`,
before the entry is written. It is a stored-format addition, like the optional `settingsRead` of a `system-prompt`
record, because no other record names the endpoint a request went to: a resumed process compares it with the key its
own requests go out under, so after a `models.yml` base URL change between processes the cache status and the
transcript-prompt restore treat the entry the other server holds as a model change. A message without it (written by an
earlier release) compares by provider, model id and `api`, as before. Providers build their wire messages from named
fields and never send it (the pi-native transport hands its gateway whole messages, `completedAt` among them). `/resume`,
`/fork`, `omp --fork` and `/tree` branch copies keep it with the rest of the message.

### `model_usage`

Records model calls outside the conversation transcript. Fields are `purpose`,
optional model `role`, `api`, `provider`, `model`, `usage`, `stopReason`, and
optional `errorMessage`. These records contribute usage accounting, not model
messages or transcript turns. `appendModelUsage()` attaches the record to the
initiating session/branch and rejects stale session ownership.

Optional fields describe the call without copying the static prompt, which is
identified by `purpose`.

- `duration` / `ttft`: request wall time and time to first token, in ms.
- `judgment`: a native judge query (TypeSafe jev and other judgment APIs).
  `state` is the `sha256` of the canonical state, which is `states.id` in the
  judgment answer cache (`~/.omp/cache/judgment-cache.db`): that database holds
  the state text once and, under `oracle(state, model, name)`, each question's
  rendered instructions, criteria, and full answer. `answers` keeps the headline
  of each answer the request produced, by question id: a noul's probability of
  yes, `[label, confidence]` for a choice, `[score, confidence]` for a score,
  `[top, bottom, left, right, confidence]` for a box. `cached` counts questions
  the cache answered instead (not billed, not in `answers`). A judgment answered
  wholly from the cache writes no entry; a failed request has empty `answers`.
- `completion`: a text side channel (title generation, recaps, commit
  messages, memory extraction, …). `prompt` is the dynamic user-turn text the
  model was sent; it is absent when the request read the conversation at the
  entry's `parentId` (`title-fork`, `recap`, `btw`). `reply` is the raw reply
  before parsing, or the tool arguments as JSON when the call answered through
  a forced tool call. Either side is left out, never truncated, when it exceeds
  4,000 characters (a diff, a transcript). Calls whose result the session
  already stores (`compaction:<method>`, `branch-summary`, `web-search`,
  `image-gen`, `image-describe`) journal usage and timing only. Compaction
  purposes name the method that made the request: `compaction:remote`
  (provider-native compaction, including OpenAI `/responses/compact` and V2
  streaming), `compaction:soft` (local summary requests), `compaction:handoff`
  (the handoff document); an advisor compacting its own history journals
  `compaction:advisor`.

An on-device model call that produced output is journaled with zero usage, so
its count and `duration` are still visible.

```json
{
	"type": "model_usage",
	"id": "4e1e5bcf",
	"parentId": "40ec204f",
	"timestamp": "2026-11-18T10:16:19.964Z",
	"purpose": "find",
	"role": "typesafe",
	"api": "typesafe",
	"provider": "typesafe",
	"model": "jev-1.14.0",
	"usage": { "input": 824, "output": 87, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 911, "cost": { "input": 0.0000346, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0.0000346 } },
	"stopReason": "stop",
	"duration": 212,
	"judgment": {
		"state": "9f2c1a7b3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8",
		"answers": { "p00": 0.46, "p01": 0.02, "kind": ["helper", 0.41] },
		"cached": 1
	}
}
```

```json
{
	"type": "model_usage",
	"purpose": "title",
	"duration": 640,
	"ttft": 410,
	"completion": {
		"prompt": "<user>\nfix the share bar\n</user>",
		"reply": "<title>Fix stats share bar</title>"
	}
}
```

### `model_change`

```json
{
	"type": "model_change",
	"id": "b1c2d3e4",
	"parentId": "a1b2c3d4",
	"timestamp": "2026-02-16T10:21:30.000Z",
	"model": "openai/gpt-4o",
	"role": "default"
}
```

`role` is optional; missing is treated as `default` in context reconstruction.
`resolvedModelIsFallback` optionally marks a transition onto a model other than
the requested one: a retry fallback, or a model that replaced the requested one
when the session started. The reserved role `fallback` is ephemeral: model
restoration prefers the configured default instead of restoring that role's
temporary model.

A fallback's entry also carries `fallback`: the selector it replaced (`from`),
what moved it (`trigger`: `request-error`, `agent-loop` when the agent loop
stopped the turn itself and no request failed, `usage-preflight`,
`missing-credential`, or `model-unavailable` for a startup replacement), and
the error or condition (`reason`):

```json
{
	"type": "model_change",
	"model": "openai/gpt-4o",
	"role": "fallback",
	"resolvedModelIsFallback": true,
	"fallback": {
		"from": "anthropic/claude-sonnet-4-5",
		"trigger": "agent-loop",
		"reason": "Soft tool requirement 'bash' was not satisfied after 3 forced turns; aborting to avoid an unbounded force loop."
	}
}
```

Anonymized exports keep `from` with the same model-identity rule as `model`,
keep `trigger`, and redact `reason` like `errorMessage`, since a provider error
can echo request content.

### `service_tier_change`

```json
{
	"type": "service_tier_change",
	"id": "c1d2e3f4",
	"parentId": "b1c2d3e4",
	"timestamp": "2026-02-16T10:21:45.000Z",
	"serviceTier": { "openai": "priority", "google": "flex" }
}
```

`serviceTier` is a per-family map keyed by `openai`/`anthropic`/`google` (each value `auto`/`default`/`flex`/`scale`/`priority`/`ultrafast`), or `null` when no tier is active. Legacy entries that stored a single string (`"flex"`, `"openai-only"`, `"claude-only"`, …) are coerced to this map during context reconstruction; loading alone does not rewrite their payload.

### `thinking_level_change`

```json
{
	"type": "thinking_level_change",
	"id": "c1d2e3f4",
	"parentId": "b1c2d3e4",
	"timestamp": "2026-02-16T10:22:00.000Z",
	"thinkingLevel": "high"
}
```

`configured` may additionally preserve the selector the user chose (`"auto"` or a concrete level). Readers of older entries fall back to `thinkingLevel`. Both fields can be `null`; a null/missing resolved level reconstructs as `"off"`.

### `compaction`

```json
{
	"type": "compaction",
	"id": "d1e2f3a4",
	"parentId": "c1d2e3f4",
	"timestamp": "2026-02-16T10:23:00.000Z",
	"summary": "Conversation summary",
	"shortSummary": "Short recap",
	"firstKeptEntryId": "a1b2c3d4",
	"tokensBefore": 42000,
	"details": { "readFiles": ["src/a.ts"] },
	"preserveData": { "hookState": true },
	"fromExtension": false
}
```

Optional compaction metadata includes `tokensAfter`, `method`,
`providerReplayThroughEntryId`, and `warning`. `preserveData` can carry native
OpenAI/Anthropic replay state or a snapcompact archive; it is not just extension
state. `providerReplayThroughEntryId` marks the last entry represented by native
replacement history so later entries still replay normally.

### `branch_summary`

```json
{
	"type": "branch_summary",
	"id": "e1f2a3b4",
	"parentId": "a1b2c3d4",
	"timestamp": "2026-02-16T10:24:00.000Z",
	"fromId": "a1b2c3d4",
	"summary": "Summary of abandoned path",
	"details": { "note": "optional" },
	"fromExtension": true
}
```

If branching from root (`branchFromId === null`), `fromId` is the literal string `"root"`.

### `reset_boundary`

A payload-free marker appended by `/clear`. The collapsed live transcript and rebuilt model context begin after the latest applicable boundary; full-history transcript export still retains entries before it.

### `custom`

Opaque, non-LLM records owned by core subsystems or extensions. `buildSessionContext` does not directly turn them into model messages, but subsystem-specific replay code can consume `customType` values to restore runtime state or diagnose an interrupted turn.

```json
{
	"type": "custom",
	"id": "f1a2b3c4",
	"parentId": "e1f2a3b4",
	"timestamp": "2026-02-16T10:25:00.000Z",
	"customType": "com.example.my-extension.state",
	"data": { "state": 1 }
}
```

Current core-owned values include:

| `customType`             | `data` schema                                                                                                                                                                                                                                            | Writer and consumer                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool_execution_start`   | `{ toolCallId: string, toolName: string, startedAt: string, args?: { command?: string, path?: string }, intent?: string }`                                                                                                                               | `AgentSession` writes a marker immediately before a tool implementation starts. Exit diagnostics combine it with assistant tool calls and tool results to reconstruct calls left pending. Argument summaries are truncated projections; older full argument objects are accepted on read.                                                                                                                                                                              |
| `session_exit`           | `{ reason: string, kind: "normal" \| "signal" \| "fatal" \| "process_exit", recordedAt: string, pendingToolCalls?: Array<{ toolCallId?: string, toolName: string, args?: unknown, intent?: string, assistantTimestamp?: number, startedAt?: string }> }` | Normal disposal and postmortem teardown record the exit when the session has assistant history or pending tool calls. The writer immediately calls `flushSync()` so a subsequent process can inspect the last durable turn; a flush failure is logged. Resume diagnostics consume the latest valid record.                                                                                                                                                             |
| `tool_approval_requested` | `{ toolCallId: string, parentToolCallId?: string, toolName: string, approvalMode: string, reason?: string, requestedAt: string }` | The extension tool wrapper writes it to disk before the approval prompt opens, whether or not an extension listens to the matching event, creating the session file if there is no assistant message yet. The call is still waiting until a `tool_approval_resolved` or a tool result for its `toolCallId` follows, or, when an eval cell or kernel-defined tool dispatched it, a tool result for its `parentToolCallId` (fork and resume repair close an interrupted assistant call with a tool result, but never the nested calls an eval made), so another process reading the file can tell a session blocked on the user from one still working. |
| `tool_approval_resolved` | `{ toolCallId: string, toolName: string, approved: boolean, reason?: string, resolvedAt: string }` | Ends that wait: approved, denied (`reason: "denied by user"`), aborted, or refused because no interactive UI is available. |
| `user_todo_edit`         | `{ phases: TodoPhase[] }`                                                                                                                                                                                                                                | SDK/UI todo editing persists the complete phase snapshot. Todo restoration scans backward for the latest snapshot (or a successful `todo` tool result) and restores its phases.                                                                                                                                                                                                                                                                                        |
| `scheduled_prompts`      | Latest-wins snapshot `{ nextId, prompts: { id, text, dueAt, createdAt }[] }` of the prompts `/schedule` will send (epoch ms); the newest entry anywhere in the file wins.                                                                                |
| `vibe-session-lifecycle` | Version-1 event with `{ version: 1, id, ownerId, parentSessionId, action, ... }`; `spawn` adds `cli`, `agent`, `childSessionFile`, and `createdAt`; turn events add `turn`; tombstone events add `reason`.                                               | Vibe runtime persists and replays child spawn, turn-started/settled, tombstone, and tombstone-revoked transitions to recover owned child sessions and in-flight state. Invalid or out-of-scope events are ignored.                                                                                                                                                                                                                                                     |
| `autoresearch-control`   | `{ mode: "on" \| "off" \| "clear", goal?: string }`                                                                                                                                                                                                      | The built-in autoresearch command writes mode/goal changes, and experiment-limit shutdown writes `mode: "off"`. `reconstructControlState()` replays valid records on resume to restore whether autoresearch is active and its goal; `clear` removes the goal. See [Autoresearch](./autoresearch.md).                                                                                                                                                                   |
| `system-prompt-digest`   | Hexadecimal string: a hash of the base system prompt blocks (before a per-turn hook override)                                                                                                                                                            | `AgentSession` appends it just before a primary assistant reply with provider output whose prompt differs from the branch's latest record, and carries it onto a rewind branch with the reparented sibling reply. Before a resumed session's first model call, a prefix-bound tool-list rebuild commits only if it reproduces that prompt; without a record it freezes. In a session with no reply, a prefix-bound tool-list rebuild commits until the first model call, and freezes once that call is on its way: the prompt keeps its bytes and the tool-roster and tool-command mount notices tell the model, as after a reply. Memory recall injected into the base prompt is part of the hash, so such sessions stay frozen. |
| `tool-definitions-digest` | Hexadecimal string: a hash of the tool definitions a primary request declared, as the wire carries them: names, descriptions, schemas, strictness and deferred loading, in declaration order, with each tool the provider keeps declared after it left the roster (Anthropic re-declares a withdrawn tool byte for byte; a declaration a provider refusal recorded does not count, as the replay drops the refusal); a tool sent with another `strict` flag than it has under default settings (`PI_NO_STRICT` unset, no strict-tools fallback, Claude Code's `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` off; the provider state's fallback for the model the request goes out as counts) counts with that flag, `null` for none, read on the model the request goes out as (a wrapper transport's inner model: Factory Droid's route model, GitLab Duo's model under its upstream id, Kimi Code's Anthropic format, Cloudflare AI Gateway's reroute of its `openai/*` rows to chat completions): on an Anthropic request the flag the provider sends (only allowlisted tools whose schema fits the strict budgets ever go out strict, so a tool such as `read` or `bash` counts as it is), with the `eager_input_streaming` flag where the switch takes it off, and on an OpenAI request (chat completions, Responses, Codex, OpenRouter) the `all_strict` collapse included, so under default settings the hash is the one earlier releases recorded; a definition a tool renders from live settings (`async.enabled`, `edit.mode`) counts as the request sent it | `AgentSession` appends it beside `system-prompt-digest`, just before a primary assistant reply with provider output whose request declared other tool definitions than the branch's latest record (a request the provider retried without strict tools after the endpoint rejected them counts the definitions the retry sent), and carries it onto a rewind branch with the reparented sibling reply. A reopened session compares the record before its newest cached reply with the tools the next request declares on the wire; when they differ, that request cannot read the cache entry the reply left (tools come first in cache order): the cache marker shows it cold, the cut rule counts it as lapsed, and a restored `system-prompt` is released before that request. Turning `PI_NO_STRICT` or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` on or off between processes is such a difference exactly where it changes the tools the request sends, and so is a strict-tools fallback the session recorded after the request of that reply (a side request's). A change of a model's compat between processes (`disableStrictTools`, `supportsStrictMode`, `toolStrictMode`) is not seen, although it can change the tools sent. Taking a tool off the roster that the request keeps declared changes nothing here; a resumed process cannot re-declare a withdrawn tool it never sent, so its declaration loses that tool, which does. A settings change held on a branch whose record is not the hash of the definitions the process last sent (a resumed session, one switched to, a `/tree` move to a reply sent with other definitions) keeps the tools declaring what they declared under the settings from before the change when that gives this record's hash under the prompt the branch records, so the next request still reads the entry; otherwise it keeps no definitions. A hold that began on another branch does the same at a move to this one (`/tree`, a rewind, a branch or fork, a session switch) when this record is not the hash of the definitions it keeps. |
| `system-prompt`          | `{ digest: string, blocks: string[], toolNames: string[], toolCommandNames?: string[], xdevNames?: string[], skills: Array<{ name: string, description: string }>, operatorDigest: string, requestSwitches?: { pruneToolDescriptions: boolean, intentTracing: boolean }, settingsRead?: Array<{ id: string, value?: unknown }>, operatorFrameDigest?: string }`: the base prompt blocks a `system-prompt-digest` record names, the top-level tools and mounted tool commands (or legacy `xdevNames`) the blocks list, the skills of their skill list with the descriptions it gives, a hash of the operator's prompt inputs, the exact request-switch pair the request ran under, each setting the build of the blocks read with the value it read (absent when the setting was unset, and never a credential's, which is named by its id alone; absent from records written before it was added), and a hash of the operator's prompt inputs but the appended text (absent from records written before it was added) | Written beside a prefix-bound model's `system-prompt-digest` record when the digest or exact request-switch pair changes on the branch. A resumed process whose own build differs from its newest reply's recorded prompt or request-switch pair, or is that prompt while a `system-prompt-held-settings` record names settings for it, under unchanged custom, template and appended prompt text, or under unchanged custom and template text whose appended text changed (its own `operatorFrameDigest` is the record's), sends these blocks with their exact pair instead while the next request reads the cache entry the transcript left (same model and retention, not lapsed, no compaction since, and the tool definitions the transcript's last request declared, which the first request compares once tools that register late are in). Older records without `requestSwitches` are restored only when legacy `xdevNames` plus explicit `inlineToolDescriptors` (`"on"`/`"off"`) and boolean `tools.intentTracing` reads prove both original decisions; otherwise the record is left intact, its refusal reason is logged, and the fresh build goes out with its own pair (persisting a new complete record once answered). A record without a command-name list (`toolCommandNames`, or legacy `xdevNames`) or without `skills` is never restored. Hidden notices name how the active tools differ from `toolNames`, the mounted commands from `toolCommandNames`/`xdevNames`, and the loaded skills from `skills`, in each request whose context does not tell the model already, a hidden `instruction-section-notice` message at the request's tail tells each section of the instruction texts (a heading's section of the appended text, named by its heading path; a context file under `<repo-rules>`, named by its path; the `<skills>` list) whose live text differs from what the model was last told of it: the section's text in the system prompt the request sends, overlaid by the newest such notice of that section in the request's context (the notice gives the live text of a changed, added or removed section, or tells the section reverted where the live text is that prompt's own, and none goes out where the two agree; the live texts are those of the process's own build as it is at that request, read again once a rebuild renders it anew (`/new`, `/clear`, a skill refresh, one under a tool roster the bound prompt holds too), and in a `/tan` clone, whose fixed prompt is a copy of what its parent sends, those of the parent's live build, given beside that prompt; a release that keeps these blocks because the held settings were all set back keeps the process's own build beside them as those live texts until the first request after the entry lapses or can no longer be read (a compaction and another model included), which rebuilds the prompt from them, whether the release fell at that request or before it; the skill notice then tells only later changes of the skills; the rule reads only that state, so it needs no record of what came before: while these blocks are kept, after such a release, after a rebuild that renders their bytes, as after tools that register late, in a later process whose own build is these blocks again, the change reverted before it started, on a branch `/tree` moves to, and in a `/tan` clone, each request gets the notices its context lacks; once these blocks are no longer the base prompt, at a release that rebuilds it, requests leave those notices out, while the transcript keeps them), and the hidden settings notice names, once, each setting a `system-prompt-held-settings` record names for these blocks whose value differs now from what the newest of the transcript's settings notices that names it gave it, of whichever change, else from the value these blocks were built with, each other setting those notices gave a value it no longer has, each tool those notices gave as disabled that is enabled now, and each they gave as available after the rebuild that is not. A change the process holds on these blocks names, in its notice and in its `system-prompt-held-settings` record, each setting at the value `settingsRead` gives it, the value these blocks were built with (a credential at the value this process's own build read); without `settingsRead`, at its value before the change. It goes out with these blocks, so its notice and the refusals of the tools it disables give the time they go out at the latest. The process's own build carries the first-turn memory recall the transcript recorded as these blocks do, as the prompt's own last block after the memory instructions. A rebuild that only renders the process's own build again keeps the stored blocks: startup skill discovery, memory refresh, a forced tool-set apply with the same definition, a rebuild after a tool left the roster, reuse of the first-turn recall, and the Hindsight mental-model load included. A render with these blocks' bytes while no settings change is held makes them the process's own build; it holds nothing, even while a stored record names settings. The rest waits for a later rebuild that changes the prompt, and at most, as a held settings change does, until the first request after the entry lapses or can no longer be read (other tool definitions and another model included), after a cut the cut rule admits that rewrites every message, or five minutes after the change these blocks withhold (the earliest `system-prompt-hold` record no `system-prompt-hold-end` record ended, else the resume); blocks for which no setting is held or changed since they were built (no `system-prompt-held-settings` record names a setting for them, and their `settingsRead` is present and gives each setting its live value), and whose `system-prompt-hold` records all carry `toldInFull`, withhold only what the instruction-section notices tell, so the five minutes do not bound them. `/new`, `/clear` and a switch to another session drop them at once, and a switch that fails and rolls back keeps them. Changed custom or template prompt text (or a changed appended text where either process stores no `operatorFrameDigest`), a lapsed or unreadable entry, a `system-prompt-held-settings` record that names a credential or a setting the process does not know, or a model that does not bind its prefix keep the fresh build. |
| `system-prompt-hold`     | `{ digest: string, since: number, toldInFull?: true }`: the `system-prompt-digest` value of a base prompt that withholds a change from the model, when the change was made (Unix ms), and `toldInFull` when the model is told of the change in full (a restored `system-prompt` for which no setting is held or changed since it was built, whose changed instruction sections hidden `instruction-section-notice` messages tell) | Written when a settings change starts a hold on a prefix-bound model's prompt (one the session's first request is still in flight with included, ahead of the `system-prompt-digest` record its reply brings), and with each reply under a held prompt or a restored `system-prompt` on a branch that does not record that time since it last recorded another prompt or ended a hold on this one, so a branch `/tree` moves to and a copy of the branch into another session file carry it too; written only to the session whose transcript the prompt withholds the change from, never to one the process switched to since, and not when the operator's prompt inputs cannot be compared. A copy of the transcript the conversation goes on in under a new id (a whole-session `/fork`, a fork or branch at an entry, a `/btw` branch, a move off a file another omp process writes) takes that session's place: a held change, and a recorded change a restored `system-prompt` withholds, are recorded in the copy at once (a copy cut at an earlier entry lacks the records written after it), and so are their later records and their `system-prompt-hold-end` record. A resumed process restoring that prompt reads the earliest record naming it written since the current branch last recorded another prompt and since the last `system-prompt-hold-end` record naming it, on any branch of the session file, of those without `toldInFull` where there are any: it keeps the prompt only until five minutes after that change, and not at all once the change is older, unless every such record carries `toldInFull`, no `system-prompt-held-settings` record names a setting for the prompt, and no setting its `system-prompt` record's `settingsRead` names has changed since, which keeps it with no such bound; with a setting changed since, the change dates from the restore. A time later than the process's clock (a clock set back since, a record a clock running fast wrote) counts from the clock's time instead, which the next reply records. A settings change held on a prompt whose change is told in full is dated from its own time. |
| `system-prompt-hold-end` | `{ digest: string }`: the `system-prompt-digest` value of a base prompt that withholds nothing any more although it keeps its bytes | Written for a hold the session records when a held settings change goes out and the prompt keeps its bytes (the change altered only tool definitions, or nothing of it was left), when this process's own build replaces a restored `system-prompt` with the same bytes, and when a resumed process's own build is the transcript's recorded prompt while a `system-prompt-hold` record names it and the process does not restore the stored `system-prompt` for a `system-prompt-held-settings` record (see there): at its first reply under that prompt, or before it records a new hold on it. Written too into a copy of the session the conversation goes on in (a fork or branch at an entry, a `/btw` branch) that records an open hold on the base prompt of a prefix-bound process holding no change for it, a hold whose end the copy left out. Only the session whose hold it ends gets one: a hold the process carried into another session and sent there leaves its record open. A resumed process restoring that prompt ignores every `system-prompt-hold` record naming it written before this record, on any branch of the session file, so a hold that went out no longer dates what the restore withholds. |
| `system-prompt-held-settings` | `{ digest: string, hold: string, settings: Array<{ id: string, value?: unknown }> }`: the `system-prompt-digest` value of a base prompt that withholds a held settings change, the id the change's hidden `settings` notices carry (`details.hold`), and each setting the change holds with the value that prompt was built with (absent when the setting was unset then, and never a credential's) | Written beside `system-prompt-hold` when a settings change starts a hold on a prefix-bound model's prompt, when the hold takes in another setting (a later change, or an earlier one the held rebuild renders too), and with each reply under the held prompt or a restored `system-prompt` on a branch that does not name them all for that change since it last recorded another prompt or ended a hold on this one; each record names only the settings the branch does not name yet, under the same conditions as `system-prompt-hold`. A resumed process restoring that prompt reads every record naming it in the span it reads `system-prompt-hold` records from, on any branch of the session file (the earliest record of a setting gives its value), and its first request's hidden settings notice names each setting whose value differs now from the one the newest settings notice in its context that names it gave, of whichever change (`details.values`, which names each setting a notice gives but a credential, with its value), or from that value where no notice gave one, each tool those notices left given as disabled (`details.disabledTools`, less a later notice's `details.reenabledTools`) that is enabled now, as running again, and each they left given as available after the rebuild (`details.enabledTools`, less a later notice's `details.noLongerEnabledTools`) that is not enabled, as no longer coming. A process whose own build is that prompt (the change was set back before the restart, or never reached the prompt) restores it for these records all the same; a record naming a credential or a setting the process does not know makes it send its own build instead. A hold the resumed process starts on that prompt holds those settings too, with the recorded values, and its notices go on from the one the resume sent; it goes out when that prompt does, so it is dated from the change that prompt withholds and its notices and refusals give that prompt's time. |
| `provider-image-drop`    | `{ version: 1, turn: string, budget: number, dropped: string[] }`: the turn (role and timestamp, and a tool result's call id) that names a conversation, the image budget, and the keys (turn and bytes hash) of every image the count clamp drops for it | The provider image count clamp of the main loop writes one at each forced drop, on the branch current then, and one at a request that uses drops it remembers which the session file lacks (a branch copied into another file). A copy of part of the session (a fork or branch at an entry, a `/btw` branch) gets one, as the copy is made, for each conversation and budget whose newest record in the session, on any branch, names a turn the copy's context carries and holds other drops than the copy records, so a process that copied the session before it sent anything, and one that resumes the copy, drop the same images. In a session that holds none (a transcript a release that recorded none wrote), it writes one at the first request whose history before the newest reply, when the same model gave that reply, already passed the budget, with the drops that release's last request made: the oldest images past the budget in that history. A clamp that remembers no drops for the conversation a request continues (a process that resumed the session, a session switched to) takes, before it counts the images, the newest record for the model's image budget on any branch of the oldest turn the request carries that has one, and drops those images again, so its first request keeps the prompt the previous process sent, on a branch that went on from before the drop and after a prune that brought the images under the budget too. A model with another image budget drops, records and remembers for its own budget beside the first model's drops, so a request back on the first model drops what that model's requests dropped. Each time the session file is read again (a `/resume` back to a session another process continued meanwhile), the clamp reads the records again and forgets the drops it remembers, so the other process's drops stand. Side requests (ephemeral turns, compaction summaries, handoffs, the auto-learn capture) read the records and write none. |
| `snapcompact-refusal`    | `{ version: 1, afterTokens: number, leafId: string, contextKey: string }`: what a refused snapcompact archive and the kept tail would leave, the newest entry of the branch it was weighed on that is not a label (a copy of the branch re-creates labels under new ids), and the newest compaction, model and settings it was rendered for | Automatic snapcompact writes one each time the cut rule refuses the archive it rendered, on the branch current then, after the leaf it was weighed on. A process that does not remember a refusal (one that resumed the session, or started on a fork of its file) reads the records of every branch, whichever session wrote them, and takes the newest one whose leaf the current branch carries while its context still applies (a branch continued from the refused leaf itself, which does not carry the record, included), and weighs those figures before it starts another pass, as the process that refused did. A copy of the session the process makes (`/fork`, a branch into a new file, a `/btw` branch, a move off a session file another process writes) keeps the refusal it remembers. `/fork` at the refused reply while it is its branch's newest message copies the records written after it too, whether or not the process took them in; a copy up to the refused leaf that leaves the record out (later entries branch off that reply, or a `/btw` branch after `/tree` to it) gets the refusal the process remembers written into it, and a process that resumes the copy weighs it too. Each time the session file is read again (a `/resume` back to a session another process continued meanwhile), the process reads the records again and forgets the refusal it remembers, so a newer refusal of the other process stands. |
| `compaction-wait`        | `{ version: 1, modelKey: string, entry: { tier: "short" \| "long", touchedAt: number, ttlMs?: number }, compactionId: string \| null, leafId: string }`: the model an automatic model-summary compaction was weighed for, as the prompt cache keys it (its provider and id, and the API and endpoint its requests go out on: a `providers.kimiApiFormat` switch gives another one; the endpoint's URL is read as `fetch` reaches it, so a host in capitals, a default port or a trailing slash gives the same one), the figures of the prompt cache entry the cut rule waited on (its tier, the time a request had touched it when the record was written, its lifetime), the branch's newest compaction then (`null`: none), and the newest entry of the branch the rule answered at that is not a label (a copy of the branch re-creates labels under new ids) | Automatic compaction writes one when the cut rule answers "waits" for a model-summary compaction and the session's newest record does not hold that wait already, on the branch current then. The newest record holds it for the same model, newest compaction, tier and lifetime, on a branch that carries its leaf, while the entry the next request reads was touched before the recorded figures lapsed; a request that only touches the live entry again changes none of that, so the entry the rule waits on gets one record, and another only once a request touched it after the recorded figures would have lapsed. A process that read the session's entries in whole (a resume, a `/resume` switch, `omp --fork`, a resume of a session that moved away, a `/tan` or task fork) and has not asked the rule since holds the wait of the session's newest record, whichever session wrote it, while it still applies: the same model, a branch that carries the leaf, the same newest compaction on it, and the entry the next request reads readable, of the same tier, touched before the recorded entry lapsed and not lapsed since. A process that stopped after such a later request and before the rule answered again (at the maintenance point after that request) takes no wait from the record: past the threshold it asks the rule before a background summary, and in the band below the threshold it may start one. A copy of the session the process makes (`/fork`, a branch into a new file, a `/btw` branch, a move off a session file another process writes) keeps the wait the process held while it applies there by the same test, and `/fork` at the branch's newest message copies the records written after that message with it (warm refreshes included), so the copy holds the session's newest record whether or not the process took it in. While it holds, no maintenance point starts a background summary (compaction speculation), in the band below the threshold included, as the process that wrote it started none. Each time the session file is read again, the records are read again, and the newest stands over the wait the process held. |
| `compaction-wait-end`    | `{ version: 1 }`                                                                                                                                                                                                                                          | Written when the wait the session's newest `compaction-wait` record holds stops: the cut rule admits the compaction, or a maintenance point finds that the wait, or a recorded or copied one it was about to take, no longer applies (a lapse, an entry the next request cannot read, another model or compaction, a branch without the recorded leaf). A process that reads the session's entries takes no wait while this record is newer than the session's newest `compaction-wait` record. |
| `provider-fallbacks`     | `{ version: 1, fallbacks: Array<{ api: "anthropic-messages", baseUrl: string, modelId: string, off: "strict-tools" \| "unsigned-thinking-replay" \| "thinking-replay" \| "cache-control" \| "cache-control-options" } \| { api: "anthropic-messages", baseUrl: string, modelId: string, off: "thinking-blocks", blocks: string[] } \| { api: "openai-completions" \| "openai-responses", provider: string, baseUrl: string, modelId: string, off: "strict-tools" }> }`: the fallbacks the session's provider state keeps, each what the requests for an endpoint and model (on chat completions and Responses, of a provider too) leave out since the endpoint rejected it with a 400: strict tools (a grammar 400); on Anthropic, unsigned thinking replayed as thinking (it goes out as text), any replayed thinking, `cache_control` breakpoints, their `ttl` and `scope`, and the thinking blocks it strips after a prefix-binding or modified-thinking 400, by the replay keys the provider uses (`thinking:<signature>`, `redacted:<data>`); no credential | `AgentSession` writes one when the provider state's fallbacks differ from the session's newest record, which it checks when a provider turns one on (in the request it retries, or a side request; the `cache_control` ones once the request without them has carried the reply), after a model switch, `/fresh` or `/clear` (which close states that may keep one, as the provider's `close()` clears them), when the process goes on in a copy of the session (a branch into a new file, `/fork` from an earlier message, which may lack the record), and before each primary request. The newest record on any branch, whichever session wrote it, is the session's. A process that reads the session's entries in whole (a resume, a `/resume` switch or reload, `omp --fork`, a resume of a session that moved away, a rolled-back switch) puts that record's fallbacks in the provider state in place of what it kept, before its first request, so that request leaves out what the endpoint rejected, as the session's last request did, and the declared-tools digest counts the strict-tools one; a Responses fallback for a model the process does not know is left out. `/new` starts without any. Anthropic's fast-mode fallback (`speed` refused for the account) is not recorded: a refused request is not served and its retry sends what the last request sent, and it is the account's, which a later process may not use. |
| `plan-reference-prompt`  | None                                                                                                                                                                                                                                                     | `AgentSession.markPlanReferenceSent()` writes one when the prompt sent next carries the approved plan in its own text (plan review's plan-approved prompt), so no approved-plan reference message goes out with it. A branch that holds it and grows past it, since its newest approval, compaction and `/clear`, carries the plan as one holding a `plan-mode-reference` message does: a process that resumes the session, a switch back to it and a `/tree` move read either one, and the first request sends no second copy of the plan. |

While a prefix-bound session keeps a restored `system-prompt`, `eval` advertises the callable names from its stored
`toolNames` and, when command transport is enabled, `toolCommandNames` (or legacy `xdevNames`). These names retain the
eval bridge's exclusions and unambiguous wire aliases; tools presented through eval namespaces remain excluded from
this inventory. A tool registered or enabled at `session_start` therefore need not change the declarations sent by
the transcript's last request. Commits that keep the restored base keep its eval inventory too. A custom prompt, or
one without a command catalog, can record fewer command names than eval previously advertised: a rebuild records
only catalog and routed MCP command names. If restoring that incomplete inventory changes the declarations, the
first request releases the stored prompt as before.

A prompt refresh that no settings change or tool-set apply started also keeps a restored base when its change is
told in full and the render changes only existing instruction sections' text. The render becomes the live build
whose sections the notices tell. Adding or removing a section, or changing its surrounding frame, replaces the base.
For example, adding a skill to an existing skills list can keep it; adding the first skill also adds the template's
skills heading and surrounding guidance and changes bash's skill hint, so it does not qualify.

When a release or lapse rebuild replaces a base after `before_agent_start` prepared a turn override, exactly one
contiguous copy of the old base's blocks in that override is replaced with the new base's blocks. Prepended and
appended blocks stay in place. An override that rewrites, drops or duplicates the old base is ambiguous and goes out
unchanged for that request; the next run prepares a new override. The handlers are not run again at release. Roster
notices account for a restored base the override retains; command notices account for the committed catalog and
route blocks it retains, including a partial catalog.

Command notices are previewed before pre-prompt maintenance so their documentation is included in its estimate.
After maintenance, an identical notice, or a removal-only notice whose removals are a subset of those previewed,
can still be sent. A lapse rebuild can absorb a stored catalog command's removal while a command announced only in
history still needs its removal notice on that request. New mounts, new removals outside the preview, and changed
documentation wait for the next prompt's estimate unless maintenance replaced the history.

New `/tan` clones explicitly record the spawn policy they run with (`spawns: "*"`) in their `session_init`, so a
cold revive retains that policy. Eval's spawn guidance is still gated by the recursion limit at the revived agent's
depth; a wildcard does not override it. Older records without `spawns` still deny spawning even below that limit.

An append-only model uses a different `system-prompt` record. It stores `{ modelKey, digest, blocks }` when the
session first sends the leading developer items to that model. A restart or a switch back to that model uses those
blocks even if the cache entry expired or the prompt settings changed. If the session store masked the blocks,
the request uses the stored markers. If there is no usable record, the session sends and records its current build.

On these models, the session does not hold prompt settings changes. The next request sends one hidden
`system-prompt-change` message listing the new text of each changed section and naming any removed sections.
The session compares the current build with the recorded blocks and all later changes for that model. It compares
the text in the form the session store keeps. Compaction ends this record and the next request sends the current
prompt as its leading items. Other models continue to use the restore and hold rules in the table.

An `openai-responses-prefix` custom entry records the first accepted `tools`, `reasoning` and `text.format`
for an append-only Responses model. Its `modelKey` identifies the model and endpoint. Its `epoch` is empty
until the first compaction or reset, and then holds the id of that entry. The record includes the tool names
and which declared tools are no longer available. A strict-schema fallback replaces the recorded `tools` with
the same declarations without `strict`.

A hidden `additional-tools` custom message records new declarations at their position in the conversation.
Its details hold the `modelKey`, `epoch` and `tools`. The session first sends a newly added tool in an
`additional_tools` item. It keeps that item in place even when the tool is removed.

The prefix record also stores the effective effort and each `configuration_update` item's position and effort.
The session replays these items on restart, but does not send them to the compaction endpoint.
Thinking Off selects the model's lowest supported effort. A model without `configuration_update` support
uses the first request's effort until compaction. After compaction, or if no record exists, the session records
new defaults from the current request.

On resume, a valid latest `session_exit` after a non-terminal conversation tail causes `AgentSession`/SDK initialization to append a synthetic assistant message with `stopReason: "aborted"` and rebuild the display/agent context. A normal exit only triggers that transition when it recorded pending tool calls; abnormal exit kinds can trigger it without that list. This prevents the restored transcript from presenting an interrupted turn as still live.

The strings in the table are reserved for their core consumers. Extensions MUST NOT use them. Use a namespaced identifier such as a reverse-domain or package-qualified name for extension records; a collision can cause core replay logic to interpret extension data as lifecycle state. Unknown namespaced values remain opaque to core session-context reconstruction.

### `custom_message`

Extension-provided message that participates in LLM context unless `excludeFromContext` is `true` (then it is only drawn and saved, like a `!!` bash row). `content` can be a string or text/image content blocks, and `attribution` records whether the user or agent initiated it. `timestamp` is the time of the message the agent took, which the rebuilt message carries, not the time the entry was written: the image clamp's `provider-image-drop` records and the date/cwd reminder's placements name a turn by its role and timestamp, so a session read again must find the turns its requests sent.

```json
{
	"type": "custom_message",
	"id": "a2b3c4d5",
	"parentId": "f1a2b3c4",
	"timestamp": "2026-02-16T10:26:00.000Z",
	"customType": "my-extension",
	"content": "Injected context",
	"display": true,
	"details": { "debug": false },
	"attribution": "agent"
}
```

### `label`

```json
{
	"type": "label",
	"id": "b2c3d4e5",
	"parentId": "a2b3c4d5",
	"timestamp": "2026-02-16T10:27:00.000Z",
	"targetId": "a1b2c3d4",
	"label": "checkpoint"
}
```

`label: undefined` clears a label for `targetId`.

### `title_change`

Append-only audit entry for a session rename. It records `title`, `source` (`auto` or `user`), and optionally `previousTitle` and `trigger`. The current title is also updated in the fixed-width title slot so listing does not require a full-file rewrite.

`/rename <title>` sets an explicit title. `/rename` without a title generates one from recent conversation using the title-generation candidates (`tiny`, `commit`, `smol`, then eligible current-model fallbacks), keeping the current title's card (`<icon> <CODE>: `) if it has one. A title still without a card, typed or generated, gets one from the same candidates (`src/prompts/system/title-card.md`) unless `title.icons` is `boring`; a failed card leaves the title plain, and an interrupt drops only the card from a typed title. Both are user-requested renames (`source: "user"`), so later automatic titling cannot replace them. Empty conversation or failed generation leaves the current title unchanged. A session switch or newer rename while generation runs discards the stale result. Local tiny-model failures never fall back to an online provider.

### `ttsr_injection`

```json
{
	"type": "ttsr_injection",
	"id": "c2d3e4f5",
	"parentId": "b2c3d4e5",
	"timestamp": "2026-02-16T10:28:00.000Z",
	"injectedRules": ["ruleA", "ruleB"]
}
```

### `credential_pin`

Records the provider and a pseudonymous SHA-256 account/scope hash used to re-pin resumed OAuth traffic to the serving account and preserve account-scoped prompt-cache reuse. It does not store the raw account identity; exported hashes remain linkable and are not anonymous.

### `session_init`

```json
{
	"type": "session_init",
	"id": "d2e3f4a5",
	"parentId": "c2d3e4f5",
	"timestamp": "2026-02-16T10:29:00.000Z",
	"systemPrompt": ["...", "..."],
	"task": "...",
	"tools": ["read", "edit"],
	"outputSchema": { "type": "object" },
	"outputSchemaMode": "strict",
	"restrictToolNames": true,
	"spawns": "*",
	"readSummarize": false
}
```

The latest `session_init` is also the cold-subagent revival contract. Optional
fields include `agent`, `modelRole`, `resolvedModel`, `perCallModel` (boolean),
`perCallModelIdentity`, `perCallThinkingLevel`, `retryFallback`, `readOnly`,
`advisor`, and `compactionThreshold` (`thresholdPercent`/`thresholdTokens`).
For `perCallModel: true`, cold revival requires both `perCallModelIdentity` (the
exact `provider/model-id[@upstream]`, without an effort suffix) and
`perCallThinkingLevel` (the configured effort selector, including `auto`, or
`null` for unset). Legacy per-call records missing either field refuse revival
rather than guessing from the historical-display `resolvedModel`. A per-call
worker revives on its saved model; where that model is gone or the operator's
grants no longer approve it, it revives on the next model of its retry-fallback
chain that the registry knows and the grants approve, and it is refused only
when no model of the chain is known and approved. These fields
are preserved in anonymized exports under the same flag, model-identity and
effort rules as other session metadata.
`isolated: true` marks an isolation-worktree child that cannot be cold-revived.
`skills` is present when the subagent's agent definition declares a `skills` allowlist: it names
every skill the subagent was given, and `hiddenSkills` names those kept out of its `<skills>`
listing. Cold revival restores exactly these skills by name instead of rediscovering every skill.
Anonymized exports replace both with placeholders.
`mountedTools` names the entries of `tools` presented as tool commands rather than top-level
tools; cold revival mounts them again, so the revived session sends the same tool list and tool
inventory. Files without it revive every name in `tools` top-level. Anonymized exports treat it like
`tools`.
`systemPrompt` holds the base prompt blocks a model call was built from (never a per-turn
`before_agent_start` override). When its original `systemPromptRequestSwitches` pair is recorded,
a revived session sends the prompt and both switches unchanged until its first model call;
after that, a session revived from a file with `spawnSpec` renders its prompt again from the
spawn's prompt inputs, and one revived from an older file keeps sending them. A record without
provable original switches keeps its conversation and old prompt record, but renders a fresh prompt
with a diagnostic reason and saves that prompt with its resolved switches. A session appends
a newer `session_init` when a model call changes the base prompt, its validated source attribution
(including a same-text skill re-point), or work-pool yield items (`workPoolYieldItems`, restored on revival),
and when it parks or ends while its base prompt
withholds a change (a held settings change, or a kept restored transcript prompt), with the prompt
that goes out with that change: a cold revive holds nothing, so it sends that prompt rather than
the held one, as a held settings change's hidden settings notice announced.
A session that parks or ends while its base prompt keeps other bytes in place of its live build (a
kept restored transcript prompt, one a release kept as the base because its held settings were
all set back, or a `/tan` clone's copy of its parent's prompt) appends one too, with
`livePromptBuild` (`{ promptDigest: string, build: string[] }`): that live build and the
`system-prompt-digest` value of the base it stands beside. A cold revive, and a warm one, gets it
beside the prompt it sends, as a `/tan` clone gets its parent's: while the revived session's base
has that digest, its hidden `instruction-section-notice` messages tell the live texts of that
build, not the stored prompt's (see `system-prompt` in the custom entries). A build that predates
the field ignores it, and its revive behaves as before. A newer `session_init` a model call
appends carries no `livePromptBuild`. The session store mask masks `livePromptBuild` as it masks
`systemPrompt`, and a `/share` export redacts its blocks as it redacts `systemPrompt`'s.
Older files store one joined string, which is read as a single block.
`systemPromptSources` attributes instruction files and skills only to unchanged blocks at their built indexes.
A rebuild without source metadata keeps the stored attribution when every block is unchanged, including
when work-pool items change; changed blocks without replacement metadata drop the old attribution.
If filtering a later build for other bytes drops ranges, a per-turn override that still sends the stored
base keeps that base's attribution instead of replacing it with the partial match.
Source-only changes are compared by value, so unchanged paths and ranges do not add duplicate records.
`spawnSpec` (absent from older files and `/tan` clones) records, as plain data
with a version `v`, the inputs the subagent was spawned with: the exact model it started on, its
thinking level and effort ceiling, the tool names, mounted tools and the descriptor of each eval
custom tool, the LSP, IRC, MCP, Python-preflight and cache-warming values, the prewalk target,
the settings overlay the spawn wrote (with its `subagent:<id>` retry-fallback role), the inputs
of the subagent's prompt block, the wake-turn inputs (agent, description, index, spawning tool
call id and `maxRuntimeMs`), and the names of the live inputs the spawn passed. Every later
`session_init` carries its transcript projection. The first build and the in-memory revive use
the original runtime recipe, not a JSON round trip: callable schemas, TypeBox symbol metadata,
own `undefined` values, cycles, `BigInt`, `Date` and `Map` values stay intact. A projection whose
schemas, agent definition, custom-tool descriptors or settings need such process-local values
names those fields in `processLocal`. A warm revive retains the original runtime recipe;
a transcript-only revive refuses that record rather than dropping a schema or changing its
validation. Ordinary JSON recipes need no process-local exceptions.
A declared task-policy effort ceiling can be rebuilt from its stored global cap and the live
owner's per-model limits. An arbitrary effort callback still requires the original process.
Published version-1 records used boolean cache-warming values. The stored-data reader converts
`false` to `off` and `true` to `idle` before validating the policy, preserving its other constraints.
Cold revival still applies the current `streaming` cap, with the user's `off` setting taking precedence.
The restored settings overlay also retains the spawn's LSP formatting and write/edit diagnostic
settings, so a cold revive does not fall back to the parent's writethrough behavior.
A stored value never widens what the live process allows, except the values that the revive from the
file also took from the stored session before spawn specs existed: the working directory in
which its tools run, the tool names, the mounted tools, `restrictToolNames`, the spawn
allowlist, the agent and display names, the advisor, the service tier, the model roles and the
retry-fallback chains. The stored working directory also chooses which project's extension code,
custom tools, custom TS commands and MCP servers load into the process; before spawn specs it did
not, as the revive from the file built the session in the root session's working directory, so a
writer of the session store now chooses these too. The values that the revive took from the live
process stay live: the ids, the
task depth, the credential source, the workspace roots, the wake limit, the soft request budget
and the settings that grant authority; and a stored LSP, IRC or MCP value never turns on what
the live process has off. So the revive from the file builds the session in the working
directory of the file's header, as the reopened session manager reads it: where its tools run,
and where the spawn and the in-memory revive build it. It takes the subagent's ids from its
registry entry; a task depth never shallower than its live parent chain; the credential source
and workspace roots of its live parent where its spawn passed them (the root session's where
the parent is not live); the tree's cost gate and the prepared extensions of the live parent or
the root, whatever the stored list of live inputs names; that session's extension roots, and
where the list leaves them out (as on a route whose spawner passes none, such as a vibe
worker's, where the in-memory revive passes none) their mode and configured list without their
explicit list, so what the session and its own subagents discover holds to the owner's
extension policy and its task tool offers no agent its spawn did not have; the
SDK's own discovery in the file's working directory (the slash commands and the custom TS
commands it finds there), while the context files, skills, rules, prompt templates and
workspace tree come from the live parent or the root; the cache-warming cap every spawn
writes (`streaming`); its own directory for its artifacts; and wake limits (`maxRuntimeMs`, the soft
request budget) never looser than the live settings. Where the working directory
of the session its live inputs come from (the live parent, or the root session where the
parent is not live) is not the file's, it builds on the
main thread, not in a worker, and that session's tool sources follow the file's directory: no
custom-tool paths and no MCP manager are passed, so the SDK discovers the custom tools and the
project's MCP servers there; of that session's prepared extensions (else its extension paths)
only its explicit and inline ones stay (those passed with `--extension` or configured in the
`extensions` setting, and a host's inline extensions), and every project and user extension,
plugins included, comes from discovery in the file's directory under the root session's policy
(its explicit-only mode, the live settings' disabled list, and that directory's plugin
overrides), added first; an extension both hold is bound once. A per-call worker's
agent definition is still looked up in the live parent's working directory (the root
session's where the parent is not live). Before it builds the session, a revive
of a file with `spawnSpec`, the in-memory one too, writes the workspace roots of the file's
header once, as the roots the session uses: those of the spawn's policy (on the revive from
the file, as named above) together with those of the live `workspace.additionalDirectories`
setting. The file is then rewritten for its roots only where these changed, a root that the
subagent took from a live edit of that setting during its run stays while the setting holds
it, and a root that only the header holds is not kept. A spec whose policy part is missing or
holds a shape that no spawn writes takes the policy of a file without `spawnSpec`, with the
cache-warming cap `streaming`, but still takes its credential source and workspace roots from
the live parent (the root session where the parent is not live). Its header's roots are written
as above, from that policy and the live setting, never from the malformed part or the old header.
Where the working directory of the session its live inputs come from is not the file's,
both builds of the secret mask, when the session is created and when `secrets.enabled` turns on
later, load the project secrets (`.omp/secrets.yml`) of that session's directory beside those
of the file's, so a mask entry is only added. The stored
settings overlay restores over the live parent's settings as a derived overlay, whatever
flag the file holds, so the file's settings never become grant authority, and each stored
setting is checked as a settings override is; an overlay that fails the check is replaced
by the settings a file without `spawnSpec` gets, and of one that passes only the settings a
spawn writes are restored (any other value reads through to the live parent). When the model
registry, after its discovery, does not know the stored model, the revive starts on the next
model of the subagent's retry-fallback chain that it knows, that has a credential and that
runs within the effort ceiling, else on the parent session's model (the root session's when
the parent is not live), and logs the move. A model of a provider that `disabledProviders`
turns off counts as not known: the stored model, each chain entry and the prewalk target
alike; a prewalk target that is not known or has no credential is not armed. A parent session
homed in a worker thread counts as live: the revive reads its live inputs, its settings and
its eval kernel there; where it cannot answer, or its settings fail the check that a stored
overlay gets, the revive logs it and takes the root session's inputs. A custom tool that the
parent's eval kernel no longer defines stays in the tool list, answers a call as unavailable,
and is named in a notice on the next turn; where the parent is not live, no kernel is asked,
the root session's included, and every custom tool answers so. A file without `spawnSpec`
takes, field by field, what a revive from such a file took before spawn specs existed: among
others, the role alias, the root session's LSP value, the cut-back to the stored tool list and
the workspace roots its header holds. A value that every spawn gives a subagent whatever its
inputs applies to such a file too: its session gets no `AGENTS.md` (`excludeAgentsMd: true`)
and caps cache warming at `streaming`. Fresh, warm-revived and cold-revived subagents may warm
during active tool waits, never after the run settles; `providers.cacheWarming: off` still disables
warming. Its live inputs come, as a spawn's do, from the live parent's tool session (the root
session's when the parent is not live), among them the context files, skills,
rules, prompt templates, workspace tree, inherited session agents, API key reader, telemetry,
protocol options and artifact manager; and IRC and MCP stay off where the root session's tool
session has them off. Shared exports drop `spawnSpec`; anonymized exports keep it opaque.
`extractSessionInit()` and read-only `peekSessionInit()` expose this contract.

The built-in historical-session consultant (`seance`, `sourceSession` and `/seance`) has been removed,
including its isolated source/model selection and source-artifact lookup behavior. Ordinary task dispatch
and transcript reads are not an equivalent replacement. Existing saved sessions and artifacts remain
readable and are not deleted or rewritten by this removal. A legacy `seanceSource` marker is read only
to refuse consultation revival explicitly; it grants no source access and advertises no consult interface.

### `mode_change`

```json
{
	"type": "mode_change",
	"id": "e2f3a4b5",
	"parentId": "d2e3f4a5",
	"timestamp": "2026-02-16T10:30:00.000Z",
	"mode": "plan",
	"data": { "planFilePath": "local://PLAN.md" }
}
```

## Versioning and Migration

Current session version: `3`.

### v1 -> v2

Applied when header `version` is missing or `< 2`:

- Adds `id` and `parentId` to each non-header entry.
- Reconstructs a linear parent chain using file order.
- Migrates compaction field `firstKeptEntryIndex` -> `firstKeptEntryId` when present.
- Sets header `version = 2`.

### v2 -> v3

Applied when header `version < 3`:

- For `message` entries: rewrites legacy `message.role === "hookMessage"` to `"custom"`.
- Sets header `version = 3`.

### Migration Trigger and Persistence

- Migrations run during session load (`setSessionFile`).
- If any migration ran, the in-memory representation is marked for a full rewrite rather than rewritten immediately.
- The next persistence operation performs the full rewrite before incremental appends continue.

## Load and Compatibility Behavior

`loadEntriesFromFile(path)` behavior:

- Missing file (`ENOENT`) -> returns `[]`, unless `throwIfMissing: true` requests an error.
- Current files at least 8 MiB use a streaming JSONL loader; smaller or non-file storage uses a full text read.
- Malformed records are skipped and counted by the lenient JSONL parser.
- The optional fixed-width title slot is removed and folded into the header.
- If the first logical entry is not a valid session header (`type !== "session"` or missing string `id`) -> returns `[]`.

`SessionManager.setSessionFile()` behavior:

- Missing or genuinely empty files initialize a new session at that exact path and materialize its header immediately. `SessionManager.open(..., { throwIfMissing: true })` instead rejects missing/empty input.
- Non-empty data without a valid leading session header is rejected without modifying the file. An array-only `loadEntriesFromFile()` result of `[]` therefore does not distinguish empty from corrupt input; the manager uses `loadSessionFile()` diagnostics.
- Valid files are loaded, migrated if needed, blob refs resolved, then indexed. Migrations, skipped malformed records, and loaded OpenAI replay sanitization mark the next persistence operation for a full rewrite.
- A recorded cwd is adopted only when it is enterable. Otherwise runtime cwd stays at the launch/current directory while the transcript remains in its original location; workspace-root edits stay runtime-only until relocation.

## Tree and Leaf Semantics

The underlying model is append-only tree + mutable leaf pointer:

- Ordinary append methods create one new entry whose `parentId` is current `leafId`, then advance the leaf.
- `appendMessageToBranch()` appends to an explicit parent without moving the active leaf. `appendModelUsage()` likewise retains a successor branch's leaf when the initiating parent is no longer active.
- `branch(entryId)` moves only `leafId`; existing entries remain unchanged.
- `resetLeaf()` sets `leafId = null`; next append creates a new root entry (`parentId: null`).
- `branchWithSummary()` sets leaf to branch target and appends a `branch_summary` entry.

`getEntries()` returns all non-header entries in insertion order. There is no separate persisted leaf field: loading rebuilds the leaf from the last physical entry. Pointer-only `branch()`/`resetLeaf()` changes therefore need a subsequent append to survive reload. `discardEntryDurably()` appends a metadata branch marker and rewrites the journal to make a discarded path durable.

`createBranchedSession(leafId, { trigger?, origin?, copyArtifacts? })` creates a new identity containing only the selected root-to-leaf path. It drops old label records and recreates the resolved labels for retained entries after the last one, under new ids; an entry written after a dropped label (a title, an extension record, a warm refresh's usage) takes that label's parent as its own, so every retained entry points at one the copy holds and the copy's branch reaches the root. Like a full fork, it inherits the source's provider prompt-cache key (the source's own key, else its session id); a task sibling candidate is not carried. With `copyArtifacts` (used by `AgentSession.fork(entryId)`), the artifacts directory is copied in the background and the new artifact manager waits for the copy before allocating ids or resolving spills (`local://N.log`), as for a move to a sibling file. `trigger` becomes the branch's `forkTrigger` (none when omitted); an automatic trigger also records `forkedAt` and `branchOf`, from `origin` when given: `await resolveBranchOrigin(leafId)` walks the ancestors' headers through any storage. Without it, the branch goes off this session or the one it copied `leafId` from, reading no files. `forkFrom(..., { trigger? })` records `fork` unless told otherwise.

## Context Reconstruction (`buildSessionContext`)

`buildSessionContext(entries, leafId?, byId?, options?)` resolves what is sent to the model. `options.transcript: true` instead builds a display transcript. Full transcript mode preserves compactions inline; `collapseCompactedHistory` renders only the current compacted tail, and `keepDanglingToolCalls` preserves still-running tool calls during a mid-turn UI rebuild.

Algorithm:

1. Determine leaf:
   - `leafId === null` -> return empty context.
   - explicit `leafId` -> use that entry if found.
   - otherwise fallback to last entry.
2. Walk `parentId` to root, stopping on a repeated id to bound corrupt cycles, then reverse to root->leaf.
3. Derive runtime state across the path:
   - resolved and configured thinking selectors from latest `thinking_level_change`
   - service tier from latest `service_tier_change`
   - model map from `model_change` entries (`role ?? "default"`); assistant-message inference is legacy fallback only until an explicit default is seen
   - deduplicated `injectedTtsrRules`
   - mode/modeData from latest `mode_change` (default mode `"none"`)
4. Choose the emission boundary:
   - a later `reset_boundary` hides everything through that boundary from model context and collapsed live transcript
   - otherwise the latest compaction emits its summary plus kept/post-compaction messages (provider-native replacement history may supply the kept model context)
   - full transcript export retains pre-reset history and renders compactions chronologically
5. Convert `message`, `custom_message`, and `branch_summary` entries into messages. Other entry types only affect replay state or metadata.
6. Remove dangling tool calls from replay (unless explicitly retained for a mid-turn transcript), neutralizing protected reasoning metadata on rewritten turns; drop unsafe aborted/error assistant turns and their paired tool results from model context.

## Persistence Guarantees and Failure Model

### Persist vs in-memory

- `SessionManager.create/open/continueRecent/forkFrom` -> persistent mode (`persist = true`).
- `SessionManager.inMemory` -> non-persistent mode (`persist = false`) with `MemorySessionStorage`.

### Write pipeline

Ordinary completed appends update memory and local file storage synchronously once the lazy file-creation gate has been crossed. There is no `fsync`, so successful local writes protect against software crashes, not power loss. Indexed Redis/SQL backends update their local view immediately but publish remotely in an ordered async queue; `flush()`/backend drain is required to confirm those writes. Title changes and atomic batches have their own awaited persistence paths. Streaming partial text is not persisted until the completed message is appended.

- A new ordinary session remains memory-only until it contains an assistant message or a caller invokes `ensureOnDisk()`.
- Before that gate, entries remain in memory; crossing it writes the full title slot, header, and accumulated entries.
- Explicit `newSession()` (including `/new`) calls `ensureOnDisk()` before returning, preserving an empty session boundary across terminals. The `/delete` successor (`drop`) is the exception: it stays lazy, because the fresh terminal breadcrumb already pins this terminal to it and a failed deletion leaves the predecessor as a legitimate resume target; a zero-turn quit must not leave an empty file.
- Afterwards, entries append incrementally.
- Saving an editor draft forces a discoverable header and stores `draft.txt` with a marker; if the draft disappears while only startup metadata remains, close removes that draft-only session. Explicit `ensureOnDisk()` sessions remain resumable.
- Concurrent completed appends supersede an in-flight atomic rewrite with an authoritative full-body rewrite so stale publication cannot clobber them.
- A queued indexed full rewrite stays non-current until confirmation. When a fenced rewrite lands after a successor supersedes it, the manager validates that durable body and records its byte size before retrying the newer transcript.
- With `secrets.maskSessionStore` on, every write above masks a copy of what it writes: each entry, the header, the title slot, the title the store keeps and the draft. The title indexed for file storage and the recaps journaled for every persistent backend in `history.db` are masked too. Secret values the agent holds become markers such as `[REDACTED:env:NAME]`, and the live entries keep the values. The manager reads the setting per session, at each write: the code that gives it to a session binds it to that session's settings (`setStoreMasking`), so the sessions of one process can differ. A manager that no session binds reads the settings that the process itself runs with, from every layer, the project config included. See [Secrets in stored sessions](./secrets.md#secrets-in-stored-sessions).

### Durability operations

- `flush()` drains async disk/storage queues and the open writer (no `fsync`); `flushSync()` drains synchronously supported work or rewrites a non-current file. It cannot confirm queued remote publication; those backends still require awaited `flush()`/drain.
- Atomic full rewrites use storage `writeTextAtomic` with a commit guard and expected byte-size precondition; file storage stages then renames over the target, including an EPERM-safe move-aside fallback.
- Local appends and publication share a cross-process publish lock. A changed byte size raises `SessionWriteConflictError`; lock contention raises `SessionLockError` without publishing the staged rewrite. This is not a content-hash comparison and cannot protect against non-cooperating external writers.
- `FileSessionStorage` holds a process-owned OS lease on each session a process writes, keyed by the session id rather than the file's path, so every process that reaches one journal (through a symlink, a hard link, or after a move) meets the same lease. The lease is `pi-utils` `tryAcquireFileLock` on `<session-owners>/<session-id>`, where `<session-owners>` is `~/.omp/run/session-owners` (XDG: `$XDG_STATE_HOME/omp/run/session-owners`), shared across profiles: on Windows a named mutex, which creates no file; on Linux an open-file-description (`F_OFD_SETLK`) lock and on macOS and other Unix a `flock`, both on a sidecar in that directory. On Linux a lease whose abstract-socket name an older omp build still binds also counts as held. Only write paths claim it, so the first process to write a session owns it; opening a session to inspect it (`omp share`, `--export`, `render`) never does. Managers in one process share the lease; it is released on close or once a switch to another session commits. A failed or refused switch, and a reload of the same session, normally keep it. Rollback releases all of the manager's claims on the outgoing session if the journal's header now names another session. A failed switch also releases those claims if the working directory cannot be restored and the session fails closed. Another process can then claim the session. The kernel drops the lease when its process exits. Processes with different home or state directories do not meet in this lease. A plain copy of a session file keeps its id, so a process writing the copy while the original's writer is live moves to a sibling; a collab guest's replica takes its own id (`parentSession` is the host's) so it never contends with the host.
- A process never writes a session whose lease another live process holds: its first write moves the session to a fresh sibling `<timestamp>_<new-session-id>.jsonl` in the same directory, publishes the whole in-memory transcript there once, and continues appending incrementally. The owner's file is left untouched. Like `fork`, the sibling gets a new session id with `parentSession` pointing at the old one and keeps the provider prompt-cache key, so resume-by-id, the title index, and the picker never see two files for one id. The artifacts directory is copied in the background without overwriting files the moved session has already written; its artifact manager waits for the copy before allocating ids or resolving spills, and `flush()`/`close()` await it. `local://` and `agent://` reads that bypass the artifact manager can miss pre-move files until the copy finishes.
- `moveTo()` refuses, before anything moves or any directory is created, to move a session another live process writes or to replace a destination file whose session (by its header id) another live process writes.
- Another program can check ownership without claiming: `isSessionLeaseHeld(sessionId)`, `omp session lease --json -- <id>...` (`{"held": [...], "unknown": [...]}`), and RPC `get_session_lease` observe the lease without taking it (an `F_OFD_GETLK` query plus a connect probe of the older abstract-socket name on Linux, `F_GETLK` on other Unix, a `\BaseNamedObjects` directory listing on Windows), so they never make a concurrent claim fork the session.
- Under `bun test`, the lease directory is `<os temp>/omp-test-session-owners-<uid>` instead of the real state directory. It is exported as `PI_TEST_SESSION_OWNERS_DIR` when `session-storage` loads, and an omp process a test spawns derives the same directory from the `PI_TEST_RUNTIME=1` marker that every child of a test inherits (`scripts/test-preload.ts`). A test that builds a child's environment from nothing, or removes that marker, must pass `PI_TEST_SESSION_OWNERS_DIR` itself.
- On the file and memory backends, a `SessionWriteConflictError` on durable bytes during a full rewrite means a writer without the lease (an older omp, an external tool) changed the file. The manager reads it back, keeps the entries it lacks as a side branch (the active leaf stays its own), and retries against the size it read, up to three times per rewrite. If that writer changes the file inside every retry, the session leaves the file to it and moves to a sibling (`reason: "contested"`) rather than re-serializing the transcript on every later write. A deleted file is recreated; a file that no longer reads as this session is left untouched and the session moves to a sibling. Indexed backends keep reporting the conflict, since there it can be the manager racing its own unconfirmed publish.
- `appendEntriesAtomically()` groups a synchronous callback's appends into one atomic publication. Failure rolls back staged entries and repairs retained concurrent work.
- Rewrites serve renames, entry rewrites, migrations/sanitization, move/fork, and recovery. Session-title changes normally update the fixed-width title slot and append a `title_change` audit entry instead of rewriting the body.

### Error behavior

- Ordinary append failures are latched and logged once with session-file context rather than thrown into the turn loop. Later appends may retry the complete in-memory journal; `flush()`/`flushSync()` and close surface unresolved failures.
- `onPersistenceNotice` reports a session moving to a sibling file as a `SessionPersistenceNotice` (`reason`, `from`, `to`); it latches nothing and never reaches `onPersistenceError`. Every notice raised so far is replayed to each new subscriber, like a latched failure. Interactive mode shows it as a warning, print mode on stderr, RPC as a `warning` notice frame, each with home-relative paths.
- Atomic batch and recovery paths attempt authoritative repair. If publication may have happened and repair cannot be proven durable, `SessionPersistenceIndeterminateError` fails closed with the original and recovery errors.
- Writer close propagates the first meaningful error. Final disposal seals the manager, making late appends/rewrites no-ops, then releases retained entries so a disposed manager cannot overwrite a revived transcript.

## Data Size Controls and Blob Externalization

Before persisting entries:

- Strings over 500,000 characters are truncated with `"[Session persistence truncated large content]"`, except signed/encrypted provider blocks, signature fields, validated Anthropic native web/tool-search history blocks, Anthropic server-compaction replay carriers, OpenAI remote-compaction items in `preserveData.openaiRemoteCompaction` (`compactionItem` and `replacementHistory` items of type `compaction` or `compaction_summary` with non-empty `encrypted_content`), and Cursor server records (`cursorHistory` payloads), which must remain byte-exact for replay. Ordinary compaction summaries remain capped.
- Transient `jsonlEvents` is removed.
- If an object has both string `content` and numeric `lineCount`, line count is recomputed after truncation.
- Image data URLs in `image_url` fields are always content-addressed in the blob store and replaced with `blob:sha256:<hash>`, regardless of length. Base64 payloads at least 1,024 characters are externalized in image `content` blocks, `images[]`, snapcompact `frames[]`, and image-generation results.
- Redundant OpenAI Responses `thinkingSignature` copies are omitted when the authoritative reasoning item already exists in `providerPayload`.
- Spilled MCP tool results omit duplicate `details.structuredContent` when the rendered structured output already lives in their truncation artifact.

These projections leave the live entries unchanged. On load, ordinary persisted image references are resolved back to inline payloads. Snapcompact frames stay lazy until context reconstruction selects them. Archives with frames truncated by older persistence code fall back to their retained text or undamaged frames.

## Storage Abstractions

`SessionStorage` owns filesystem-like operations used by `SessionManager`: synchronous directory/existence/write/stat/list operations; async read, sliced read, write, guarded atomic write, rename, unlink, artifact-aware deletion, title update, writer creation, and backend drain. Optional capabilities include synchronous reads, confirmed remote writes, assistant-turn scans, file locking, session ownership claims, and conditional artifact-aware deletion.

Implementations and adapters:

- `FileSessionStorage`: real local files
- `MemorySessionStorage`: map/chunk-backed in-memory storage for non-persistent sessions and tests
- `IndexedSessionStorage`: shared local index plus ordered remote publication used by Redis/SQL-backed storage
- `SqlSessionStorage`: a PostgreSQL, MySQL, or SQLite session table (`omp_session_files`, created on first use) keyed by the same path string a file session would have, with each session's content in a `<table>_parts` table (see [SQL session storage](#sql-session-storage))

`SessionStorageWriter` exposes `append`, optional `appendSync`, `flush`, optional `flushSync`, `isOpen`, `close`, and `getError`.

### Selecting the storage

The root command (interactive, print, RPC and ACP modes, and `omp join`) resolves one process-wide default storage at start-up (`resolveSessionStorage` in `session-storage-config.ts`, installed with `setDefaultSessionStorage`) before it opens any session; every `SessionManager` factory, `resolveResumableSession`, the session picker, recent-session listing, the session archive's listing and lookup by id, and the subagent transcript discovery behind `/export` and `/dump all` fall back to `defaultSessionStorage()` when no storage is passed, so a session written to SQL is found by `--resume`, `--continue`, the picker, and the archive, and exports with its subagents, without a second path. `--export` and `omp share` read a session without reaching that install, so each resolves and installs the same storage itself first. `omp gc`'s blob sweep resolves `session.storage` the same way at maintenance time so it can discover a SQL-only session's blob references; its archive and WAL sweeps are unrelated to the transcript backend and stay on-disk-tree-only. The other subcommands never install the configured storage and still use the JSONL tree: `omp render` and session-id shell completion read sessions there, `omp stats` counts usage only from transcripts there (so SQL-stored sessions are not counted), and `omp cleanse` and `omp compress` write their own sessions there.

- `session.storage: file` (default) — the JSONL tree above; nothing is read or logged.
- `session.storage: sql` — read the file `session.sql.dsnFile` names, trim it, open it with `Bun.SQL` (dialect from the URL scheme: `postgres://`, `mysql://`, `sqlite:`), and `await SqlSessionStorage.create({ client })`, which creates both tables (migrating an older session table) and warms the index. `OMP_SESSION_STORAGE` and `OMP_SESSION_SQL_DSN_FILE` take precedence over both settings.
- SQL-backed sessions run subagents inline on the main thread until a session-storage service for workers exists; `task.workerThreads` does not offload their runs, follow-up turns, or revivals. File-backed sessions keep worker placement.
- For PostgreSQL and MySQL, an omp-created SQL client holds at most two connections and returns idle connections after five seconds. The next session operation reconnects if needed. This pool policy is built in; callers using `SqlSessionStorage` directly keep control of their own client.
- Resume takes the same value as today, `--resume=<session path>`: under SQL that string is the row's `path` key, and it embeds the home-relative sessions root, so the resuming process needs the same storage variables and the same home directory.
- Refusals (exit 1, message on stderr, never a fallback to files): `sql` with no file named anywhere names both `OMP_SESSION_SQL_DSN_FILE` and `session.sql.dsnFile`; a missing or unreadable file — `<source> names <path>, which could not be read: <reason>`; a blank file — `<source> names <path>, which is empty`; an unreachable database — `<source> names <path>, but the session database could not be opened: <driver error> (<code>)`; any other storage value — `<source> is "<value>"; expected "file" or "sql"`. `<source>` is the variable or setting that supplied the value; the connection string itself is never printed.
- Tool artifacts and image blobs stay under the agent directory on local disk in either mode; only the transcript moves. `omp gc`'s archive and WAL sweeps keep working on that on-disk tree; the blob sweep also reads a SQL-only session's transcript straight from the table so it never deletes a blob that transcript still references.
- Joining a collab session (`/join`) needs file storage: the guest's replica of the host session is a local file, so under `sql` the join refuses with an error naming `session.storage` rather than resuming an empty session.
- The resume picker's F2 rename reads and writes the session through the configured storage. Under file storage it first takes the session's ownership lease and leaves a session another process owns alone. A SQL-backed session has no lease, so under `sql` the rename does not check whether another process has the session open.
- These features work only on the JSONL tree. Under `sql` each refuses with `<feature> is unavailable with session.storage: sql: <reason>` instead of acting on an empty tree:
   - `omp gc --compress` (or `gc.compress`) and the background `gc.autoCompress` run compress session files in place on disk. `omp gc` skips the compress and archive steps and runs the others; `gc.autoCompress` writes the refusal to `gc-auto-compress.log` and does not start.
   - `omp stats`, `/stats`, `/trace` and the `/usage` activity heatmap read session files. `/usage` still shows provider quotas.
   - `omp session lease` and RPC `get_session_lease` probe the file ownership lease, which a SQL-backed session never takes. `omp session pack`, `unpack`, and `moved` work only on session files on disk.
- `omp cleanse`, `omp compress` and session completion (`omp __complete sessions`) read the configured storage.
- `session://` listing, completion, local and cross-project transcript lookup, and Chat's past-conversation mentions read the configured session storage. A protocol caller that supplies its own storage uses that same store for both discovery and transcript content; SQL-only sessions need no local transcript directory.
- The debug menu's "Clear artifact cache" previews and removes tool output files older than 30 days by each file's own modification time, in both storages. It recognizes legacy `<id>.<tool>.log` files in spill roots and current `<id>.log` files in their `local/` directories, including staging files and replacement backups. A fresh output in an old session stays; an old output in a recently used session is removed. Transcripts, their sidecars, subagent outputs, `/btw` conversations and drafts stay, as do session and project directories even when empty. The clear does not follow a directory replaced by a symlink, and leaves a file replaced or modified since it was listed.
- Resume forks a session that `omp session moved` marked as moved away (`forkIfMovedAway`). Only a session file can carry that mark, so a SQL-stored session always resumes in place.

### SQL session storage

`SqlSessionStorage` (`sql-session-storage.ts`) keeps sessions in PostgreSQL, MySQL/MariaDB, or SQLite through `bun:sql`, in two tables:

- `<table>` (default `omp_session_files`): one row per session file with `path`, `content`, `mtime_ms`, the title fields, and `byte_len`, the session's size in UTF-8 bytes.
- `<table>_parts`: the session's content as parts keyed by (`path`, `start_offset`), where `start_offset` is the part's byte offset in the session.

A session's content is its row's `content` followed by its parts in `start_offset` order. `content` is non-empty only on rows written before parts existed, until the session's next full write.

- An append is one transaction: it adds the line's byte length to `byte_len`, which takes the session row's lock, and inserts the line as a part at the old length. Concurrent writers serialize on that lock, and an append writes only the appended bytes.
- A full write (rewrite, size-checked replace, create-if-missing, truncate) is one transaction that locks the row, compares `byte_len` with the expected size, empties `content`, and replaces the parts with parts of at most 1 MiB split on UTF-8 character boundaries. No stored value grows past 1 MiB or the longest appended line, so sessions stay clear of PostgreSQL's 1 GB field limit.
- Delete and rename remove or move the row and its parts in one transaction. Warming the index reads session rows only; a sliced read fetches only the bytes of the parts covering its head and tail windows, and a read from an offset (`readTextFrom`) only the session's size and the bytes of the parts covering `[offset, offset + maxBytes)`, each in one query whatever the part count.
- `moveTo()` refreshes the store before it checks the destination and refuses a destination that holds any session, a copy of the moving session included, because another process may have it open. It moves the session and every row under its artifacts directory with a rename that never replaces (`renameNoReplace`): one `UPDATE … SET path` whose primary key rejects a destination row that exists, or that another client inserts during the move. The transaction then rolls back, the rows already moved go back (a key written at an old path since is kept, and the move reports the failed rollback), and the move fails with `SessionMoveRefusedError` naming the taken key. Redis storage does the same check, rename, mtime and title update in one script.
- Deleting a session removes its row and, in the same transaction, every row whose path starts with its artifacts directory (`substr(path, 1, n)`, so `%` and `_` stay literal) together with exactly those rows' parts, including rows another client committed after this client last refreshed. PostgreSQL (a `DELETE … RETURNING` feeding the parts `DELETE`) and MySQL (a multi-table `DELETE`) do it in one statement, so a child another client commits during the delete is either removed whole or kept whole; SQLite's `BEGIN IMMEDIATE` keeps every other writer out meanwhile. Redis finds and deletes the keys and their metadata in one script.
- SQL storage has no cross-process session ownership: two omp processes can hold the same session open, and nothing stops the second one writing it during or after a move or delete, so its entry lands at the old key. A session lease with fenced writes is planned in a follow-on change.
- PostgreSQL and MySQL run a write again, up to five attempts, when the database aborts it as a deadlock victim; each attempt recomputes everything under its own locks. On MySQL a full write deletes a session's parts only after a non-locking look finds some, so creating sessions at once takes no gap locks.
- On SQLite every store in a process runs one call at a time per database file, across all the clients of that file (keyed by `client.options.filename`; in-memory databases, and wrappers that do not pass `options` through, queue per client), and opens every write with `BEGIN IMMEDIATE`. Clients of one file in one process therefore take turns and never wait on each other. When a client has no busy timeout, the store sets 5 s: a write then waits for another process's write lock, and if the lock is not released in time it fails at `BEGIN`, before changing anything. Keep your own transactions off a client the store uses: Bun runs each client on one connection, so the store's statements would join them.
- Table names are limited to 57 characters, so `<table>_parts` stays within the 63-character identifier limit.

With `createTable` on (the default), `create()` creates both tables when missing. On a session table from an older Oh My Pi it adds `byte_len`, backfills it from each row's `content` where it is null, and creates `<table>_parts`. Stop every older Oh My Pi process that writes the table before the first upgraded one starts: an older version appends to `content` without updating `byte_len`.

With `createTable: false`, `create()` runs no DDL and refuses to start, naming what is missing, until the session table has `byte_len` and `<table>_parts` exists; it also refuses while any row's `byte_len` is null. Apply the schema in your own migration, substituting your table name for `omp_session_files`. A new database creates the session table with `byte_len`; an existing session table adds the column and backfills it. Both then create the parts table.

PostgreSQL:

```sql
-- New database
CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL,
  title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT);
-- Existing session table
ALTER TABLE omp_session_files ADD COLUMN byte_len BIGINT;
UPDATE omp_session_files SET byte_len = octet_length(content) WHERE byte_len IS NULL;
-- Both
CREATE TABLE omp_session_files_parts (path TEXT NOT NULL, start_offset BIGINT NOT NULL, content TEXT NOT NULL,
  PRIMARY KEY (path, start_offset));
```

MySQL / MariaDB:

```sql
-- New database
CREATE TABLE omp_session_files (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL,
  mtime_ms BIGINT NOT NULL, title TEXT NULL, title_source VARCHAR(16) NULL, title_updated_at VARCHAR(64) NULL,
  byte_len BIGINT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- Existing session table
ALTER TABLE omp_session_files ADD COLUMN byte_len BIGINT NULL;
UPDATE omp_session_files SET byte_len = length(content) WHERE byte_len IS NULL;
-- Both
CREATE TABLE omp_session_files_parts (path VARCHAR(512) NOT NULL, start_offset BIGINT NOT NULL,
  content LONGTEXT NOT NULL, PRIMARY KEY (path, start_offset))
  ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

SQLite:

```sql
-- New database
CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL,
  title TEXT, title_source TEXT, title_updated_at TEXT, byte_len INTEGER);
-- Existing session table
ALTER TABLE omp_session_files ADD COLUMN byte_len INTEGER;
UPDATE omp_session_files SET byte_len = length(cast(content AS blob)) WHERE byte_len IS NULL;
-- Both
CREATE TABLE omp_session_files_parts (path TEXT NOT NULL, start_offset INTEGER NOT NULL, content TEXT NOT NULL,
  PRIMARY KEY (path, start_offset));
```

Before running an older Oh My Pi against the tables, roll back. Stop the newer processes first. The statements fold each session's parts into its row's `content`, then delete the parts of, and clear `byte_len` on, only those rows whose `content` now measures `byte_len`. A session whose fold failed keeps its parts and `byte_len`, so this version still reads it whole, even when the client carries on past an error.

A session cannot be folded when its content exceeds the older version's single-value limit: 1 GB on PostgreSQL, `max_allowed_packet` on MySQL (64 MiB by default on MySQL 8, 4 MiB on 5.7, at most 1 GB), and `SQLITE_MAX_LENGTH` on SQLite (1,000,000,000 bytes by default). On PostgreSQL, on SQLite, and on MySQL in strict mode (the default), one such session makes the whole fold statement fail, so nothing is folded until that session is removed or the limit is raised.

```sql
-- PostgreSQL
BEGIN;
UPDATE omp_session_files AS s SET content = s.content || p.content
FROM (SELECT path, string_agg(content, '' ORDER BY start_offset) AS content
      FROM omp_session_files_parts GROUP BY path) AS p
WHERE p.path = s.path;
DELETE FROM omp_session_files_parts
WHERE path IN (SELECT path FROM omp_session_files WHERE octet_length(content) = byte_len);
UPDATE omp_session_files SET byte_len = NULL WHERE octet_length(content) = byte_len;
COMMIT;

-- MySQL / MariaDB (GROUP_CONCAT truncates at group_concat_max_len, 1024 bytes by default)
SET SESSION group_concat_max_len = 18446744073709551615;
START TRANSACTION;
UPDATE omp_session_files AS s
JOIN (SELECT path, GROUP_CONCAT(content ORDER BY start_offset SEPARATOR '') AS content
      FROM omp_session_files_parts GROUP BY path) AS p ON p.path = s.path
SET s.content = CONCAT(s.content, p.content)
WHERE length(CONCAT(s.content, p.content)) = s.byte_len;
DELETE FROM omp_session_files_parts
WHERE path IN (SELECT path FROM omp_session_files WHERE length(content) = byte_len);
UPDATE omp_session_files SET byte_len = NULL WHERE length(content) = byte_len;
COMMIT;

-- SQLite 3.44 or later
BEGIN;
UPDATE omp_session_files SET content = content || (
  SELECT string_agg(content, '' ORDER BY start_offset) FROM omp_session_files_parts AS p
  WHERE p.path = omp_session_files.path)
WHERE path IN (SELECT path FROM omp_session_files_parts);
DELETE FROM omp_session_files_parts
WHERE path IN (SELECT path FROM omp_session_files WHERE length(cast(content AS blob)) = byte_len);
UPDATE omp_session_files SET byte_len = NULL WHERE length(cast(content AS blob)) = byte_len;
COMMIT;
```

### Manual storage maintenance

`omp gc` previews maintenance by default; `--apply` is required to sweep unreferenced blobs, archive eligible cold sessions, checkpoint database WALs, or prune stale state. Storage maintenance is separate from model-context compaction.

The sessions phase also removes transcript rewrite temps (`.<name>.jsonl.<snowflake>.tmp`, and the same pattern beside registered `--session` files) once they are past the 5-minute write grace. A live rewrite renames its temp into place within milliseconds, so an older one was left by a killed or crashed writer.

The stale-state phase is opt-in: it runs only with `--stale` or when `gc.stale` is enabled (default off), so an unqualified `omp gc --apply` never deletes reports or replicas. It removes `custom-session-files` markers and terminal breadcrumbs whose session file no longer exists once they are a day old (a lazy session's marker names a transcript that is written only on its first turn). A breadcrumb recorded as a fresh `/new` boundary is always kept: `--continue` honors it before its transcript exists, and it is rewritten when the session materializes or replaced by the terminal's next session. For the default agent dir — or a custom agent dir named `agent`, whose parent is treated as the config root — it also expires debug report bundles (`reports/*.tar.gz`) and collab guest replicas (`collab/*.jsonl` plus their artifact directories and custom-session marker) that are both outside the newest `gc.staleRetainNewest` (default 20) and older than `gc.staleRetainDays` (default 30). A replica that a terminal breadcrumb points at, or that a running guest holds open, is kept. Stale state is pruned before the blob sweep, so blobs referenced only by an expired replica are swept in the same run.

The compress phase is opt-in as well: `--compress` or `gc.compress` (default off). It stores every file of a session (the transcript and its artifact tree) with the filesystem's transparent compression once the transcript has been idle for `gc.compressAfterDays` (default 7, `--compress-after-days`); files written more recently are skipped. Session ownership leases are taken only for sessions with files left to compress: a session is skipped while a running process holds the lease of its transcript or of any transcript nested in its artifact tree (subagent sessions, recognized by their session header whatever their file name), and those leases are held while its files are rewritten. Unlike archiving, a session with an interrupted last turn qualifies, since it stays resumable. Paths, bytes, and mtimes are unchanged and no history or stats rows are deleted, so compressed sessions stay listed, resumable, and searchable. A regular file with a single link that spans more than one filesystem block qualifies; already-compressed formats (`.gz`, `.zst`, images) are skipped. The volume holding the sessions root decides the method:

- **APFS (macOS):** detected by matching the directory's device against `apfs` entries in the mount table. `ditto --hfsCompression` writes compressed copies, with the original mtime to the nanosecond, into a fresh `.omp-gc-compress-XXXXXX` scratch directory beside the originals that holds an owner marker. A copy replaces its original only when its size and SHA-256 match and it allocates less space; immediately before the rename, the original's inode, size, and mtime must still match their values at selection and it must still have a single link, and a transcript's check and rename run under the session publish lock that serializes appends. A scratch directory left by a killed run is removed by the next `--compress --apply` run, under the sessions root and the archive root; a directory with that name and no owner marker is removed only when empty. Stats sync and the dashboard watcher skip `.omp-gc-compress-*` directories, so they never ingest a scratch copy. The replaced file is a new inode, so the next stats sync re-reads each compressed transcript once from the start; it replaces the session's rows rather than duplicating them. Appending to a compressed file stores it uncompressed again, which a later run picks up.
- **NTFS (Windows):** detected with `GetVolumeInformationW`, which must report NTFS with per-file compression support. `compact /c` sets LZNT1 compression on each file in place, keeping its inode and timestamps; later appends are stored compressed too. WOF (`compact /exe`) is not used because a write inflates the whole file.

Other filesystems report the phase as unsupported.

The strip phase is opt-in too: `--strip` or `gc.strip` (default off). Providers return state only they can read back, which omp persists so a resumed turn replays natively: signed and encrypted reasoning, the verbatim wire response kept for prompt caching, request controls, uploaded-file references. Once a transcript has been idle for `gc.stripAfterDays` (default 30, `--strip-after-days`), past every provider's cache and response retention, the phase rewrites it without that state: incremental OpenAI Responses histories, Cursor and Gemini native histories, `requestControls`, `inputTransformations`, opaque `thinkingSignature`s, `itemId`s, `redactedThinking` blocks, tool-call `thoughtSignature`s and leftover streaming state, and image `providerFile` references. Each turn then reads like one recorded by another model, which every provider already replays (reasoning as plain text, or not at all). The latest replay turn keeps everything: its run of assistant responses joined by tool results, which a provider replays as one assistant message and validates as a unit, since a resumed tool loop must replay every one of those responses' reasoning unmodified. State with no copy elsewhere also stays: reasoning source markers (`reasoning_content`, including the one a chat-completions `reasoning_details` envelope carries, which the envelope is reduced to), text signatures (OpenAI message phase), Anthropic message controls and native compaction blocks, OpenAI snapshot histories, and compaction entries (an OpenAI remote compaction's stored summary is only a placeholder for its encrypted history). It covers each session's transcript and the subagent transcripts in its artifact tree, under the same ownership-lease rules as compression, and archived `.jsonl.gz` sessions, which are recompressed. Lines without replay data keep their bytes, the title slot included, and the transcript keeps its mtime, so session ordering is unchanged; the stats database reparses a rewritten transcript once. The phase runs before archiving and compression so both store the stripped transcripts.

To compress without running the command, enable `gc.autoCompress` (default off). Once an interactive session has painted its first frame, omp starts a detached `omp gc --compress --apply` at low CPU priority when the last background run is at least a day old and the sessions directory supports compression. Support is checked by compressing a throwaway probe file in the sessions directory, so a volume whose compressor stores files uncompressed (macOS 27's `ditto --hfsCompression`, #16244) is not copied and hashed every day; when the check fails, `gc-auto-compress.log` records why and the next check is a day later. Launches claim the run under an OS lock keyed on the log and recheck the interval while holding it, so simultaneous launches start one child. The child outlives the launching session, writes its summary to `gc-auto-compress.log` in the agent dir, and that file's mtime marks the last run; a spawn that fails removes the log so the next launch retries. The child takes `gc.lock` like any other gc run, so a run that finds gc already running exits with that error in the log and is retried a day later. A file that compresses but does not shrink stays a candidate and is copied again on later runs. Print, RPC, and ACP launches never start it.

Journal payload I/O is streamed during blob-reference scans, archive history/stats reconciliation, gzip creation, and rollback. Active `.jsonl`, recoverable `.jsonl.*.bak`, and archived `.jsonl.gz` records all participate in reference discovery, including references in malformed JSON text. Compressed scans drain and validate the complete stream before their results can authorize deletion. Archives retain the original JSONL bytes when decompressed (less any replay data the strip phase removed), and artifact trees keep their existing layout.

Streaming avoids materializing a whole journal; it does not make GC constant-memory. A single long record, reference sets, and history/stats identity collections still consume memory. Original files and temporary compressed output also coexist during archive publication.

## Session Discovery Utilities

Discovery helpers live in `session-listing.ts`; `SessionManager` exposes project-scoped wrappers:

- `getRecentSessions(sessionDir, limit?)` -> lightweight welcome metadata, default limit 4
- `findMostRecentSession(sessionDir)` -> newest by mtime
- `findMostRecentNonEmptySession(sessionDir)` -> newest resumable content, used by `continueRecent`
- `listSessions(sessionDir, storage)` / `SessionManager.list(...)` -> project scope with lifecycle status
- `listSessionsReadOnly(...)` -> same metadata without backup recovery
- `listAllSessions(storage)` / `SessionManager.listAll()` -> project buckets under the managed sessions root, not arbitrary custom directories
- `SessionManager.listForPicker(...)` / `listAllForPicker()` -> pinned-first lists with untitled, prompt-less zero-turn stubs removed; pinned stubs remain selectable
- `resolveResumableSession(...)` -> local lookup then optional global fallback

`getRecentSessions()` sorts file stats and first looks up titles in `history.db`'s `session_titles` index; unindexed files fall back to content scanning and backfill their title. `findMostRecentSession()` reads a 4 KiB prefix. Status-enabled full/non-empty scans read that prefix plus a bounded 32 KiB tail. Scans are stat-keyed and cached; large full lists use bounded parallel workers. Normal per-directory scans also recover the newest orphaned EPERM backup when its primary JSONL is missing.

`SessionManager.list()`/`listAll()` sort pinned sessions first; raw listing helpers sort newest first. Empty filtering is picker/continue-specific, not applied to id lookup or maintenance. Resume matching is case-insensitive and accepts session id prefixes, full filename prefixes, or the id suffix after the timestamp. Explicit `sessionDir` disables global fallback unless `allowGlobalFallback: true` is requested.

## Related but Distinct: Prompt History Storage

`HistoryStorage` (`history-storage.ts`) is a separate SQLite subsystem for prompt recall/search, not session replay.

- DB: `~/.omp/agent/history.db`
- Table: `history(id, prompt, created_at, cwd, session_id, use_count)`, with unique `prompt`
- FTS5 index: `history_fts`; new prompts are indexed by an insert trigger
- Normalizes line endings and surrounding/trailing whitespace, then deduplicates prompts across the database
- Resubmission updates the latest timestamp/cwd/session provenance and increments `use_count`
- `add()` writes synchronously before returning its resolved promise; failures are logged rather than thrown
- The same DB also contains independent `session_titles` and append-only `session_recaps` tables. A session journals its idle recaps in `session_recaps` whichever session storage keeps it (`FileSessionStorage`, `SqlSessionStorage` or `RedisSessionStorage`); only an in-memory session journals none. A session that `createAgentSession` roots in an `agentDir` other than the process one journals them in that directory's history.db (`SessionManager.getRecapJournalPath()`); its archive `recaps()` view and resumed recap line read them there, and deleting the session purges them there. The archive's session views list sessions under the process agent dir, so they read its journal. `session_titles` indexes file-backed sessions only. Idle recaps do not enter the session JSONL or model context.

Use session files for conversation graph/state replay; use `HistoryStorage` for prompt history UX.
